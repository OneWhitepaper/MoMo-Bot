import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { verificationServerEnvironment } from "../control-omb.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { ORGANIZE_MARKER } from "../../server/memory-organize.ts";
import { TIDY_MARKER } from "../../server/memory-tidy.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { processError, startNpmFixtureProcess } from "./npm-runtime-process.ts";

const model = "momo-cross-helper-fixture-model";
const ownerModel = "synthetic/owner-only";
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
type Kind = "organize" | "tidy";
type Expected = { kind: Kind; answer: string; cost: number };
type Budget = { spentUsd: number; monthlyUsd: number; exceeded: boolean };
type TidyReport = { at: number; expired: number; duplicates: number; contradictionsChecked: boolean; note?: string };
type UsageRow = { at: string; threadId: string; botId: string; instanceId: string; driverKind: string; model: string; input: number; output: number; cachedInput: number; costUsd: number; costSource: string; trigger: { kind: string; botId?: string; job?: string } };

async function until<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 25_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(75);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function listening(port: number): Promise<boolean> {
  return new Promise((yes, no) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(1_000);
    socket.once("connect", () => { socket.destroy(); yes(true); });
    socket.once("error", error => { socket.destroy(); if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") yes(false); else no(error); });
    socket.once("timeout", () => { socket.destroy(); no(new Error("Fixture port check timed out")); });
  });
}

test("packaged config.helper routes Pi memory work to a separate one-off engine and enforces persistent budgets", { timeout: 180_000 }, async t => {
  const hostStartedAt = new Date().toISOString();
  const input = process.env.MOMO_VERIFY_CROSS_HELPER_CANDIDATE;
  const expectedTree = process.env.MOMO_VERIFY_CROSS_HELPER_EXPECTED_TREE_SHA256;
  const expectedEntry = process.env.MOMO_VERIFY_CROSS_HELPER_EXPECTED_ENTRY_SHA256;
  assert.ok(input && isAbsolute(input) && resolve(input) === input, "An explicit absolute private npm candidate is required");
  assert.match(expectedTree ?? "", /^[a-f0-9]{64}$/u);
  assert.match(expectedEntry ?? "", /^[a-f0-9]{64}$/u);
  const candidate = input, entry = join(candidate, "dist-server/index.js");
  const inventory = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
  assert.equal(inventory.treeSha256, expectedTree);
  assert.equal(inventory.files.find(file => file.path === "dist-server/index.js")?.sha256, expectedEntry);
  const data = await mkdtemp(join(tmpdir(), "momo-cross-helper-budget-fixture-"));
  const evidence = await mkdtemp(join(tmpdir(), "momo-cross-helper-budget-evidence-"));
  const owner = randomUUID(), ownerPath = join(data, ".momo-cross-helper-budget-owner");
  await writeFile(ownerPath, owner, { mode: 0o600, flag: "wx" });
  const identity = await lstat(data, { bigint: true });
  const key = `fixture-${randomUUID()}`;
  const ownerCli = join(data, "synthetic-pi.mjs"), ownerDump = join(data, "owner-cli.jsonl");
  let ownerEvents: Array<{ pid: number; kind: string; argv?: string[]; request?: { type: string } }> = [];
  const ownerSource = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
const record = (event) => appendFileSync(${JSON.stringify(ownerDump)}, JSON.stringify({ pid: process.pid, ...event }) + "\\n");
record({ kind: "spawn", argv });
if (argv.length === 1 && argv[0] === "--version") {
  process.stdout.write("pi 0.84.2 (synthetic catalog fixture)\\n");
} else if (JSON.stringify(argv) === JSON.stringify(["--mode", "rpc", "--no-session"])) {
  createInterface({ input: process.stdin }).on("line", line => {
    const request = JSON.parse(line); record({ kind: "rpc", request });
    if (request.type === "negotiate_protocol") return;
    if (request.type !== "get_available_models") { record({ kind: "unexpected", request }); process.exit(2); }
    process.stdout.write(JSON.stringify({ type: "response", id: request.id, command: request.type, success: true, data: { models: [{ provider: "synthetic", id: "owner-only", name: "Synthetic owner only" }] } }) + "\\n", () => process.exit(0));
  });
} else { record({ kind: "unexpected", argv }); process.exit(2); }
`;
  const tokens = { prompt_tokens: 30, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } };
  const calls: Array<Record<string, unknown>> = [], probes: Array<Record<string, unknown>> = [], unexpected: Array<Record<string, unknown>> = [], snapshots: Array<Record<string, unknown>> = [];
  const expected: Expected[] = [];
  const owned: Array<ReturnType<typeof startNpmFixtureProcess>> = [];
  let active: ReturnType<typeof startNpmFixtureProcess> | undefined;
  let result: Record<string, unknown> = {}, failure: unknown, providerPort: number | undefined, lastObservation: unknown;
  const cleanupErrors: string[] = [];
  const provider = createServer(async (req, res) => {
    try {
      if (req.url === "/api/version" && req.method === "GET") {
        probes.push({ path: req.url, method: req.method, status: 404 }); res.writeHead(404).end(); return;
      }
      if (req.url === "/v1/models" && req.method === "GET") {
        probes.push({ path: req.url, method: req.method, status: 200 });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] })); return;
      }
      if (req.url !== "/v1/chat/completions" || req.method !== "POST") { unexpected.push({ kind: "unexpected path", path: req.url }); res.writeHead(404).end(); return; }
      let body = "";
      for await (const bytes of req) { body += bytes; if (body.length > 2_000_000) throw new Error("Oversized fixture request"); }
      const request = JSON.parse(body) as { model?: string; stream?: boolean; tools?: unknown; messages?: Array<{ role: string; content?: string }> };
      const prompt = request.messages?.findLast(message => message.role === "user")?.content ?? "";
      const kind = prompt.startsWith(ORGANIZE_MARKER) ? "organize" : prompt.startsWith(TIDY_MARKER) ? "tidy" : "unknown";
      const next = expected[0];
      const accepted = req.headers.authorization === `Bearer ${key}` && request.model === model && kind === next?.kind &&
        request.stream === false && request.tools === undefined && request.messages?.length === 1 && request.messages[0].role === "user";
      const record = { ordinal: calls.length + 1, at: new Date().toISOString(), kind, stream: request.stream, model: request.model, accepted,
        roles: request.messages?.map(message => message.role), toolsPresent: request.tools !== undefined, promptSha256: hash(prompt), prompt };
      calls.push(record);
      if (!accepted || !next) { unexpected.push(record); res.writeHead(400).end("Unexpected synthetic model request"); return; }
      expected.shift();
      const usage = { ...tokens, cost: next.cost };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model, choices: [{ index: 0, message: { role: "assistant", content: next.answer }, finish_reason: "stop" }], usage }));
    } catch (error) { unexpected.push({ kind: "invalid fixture request", error: processError(error) }); res.writeHead(400).end(); }
  });
  const port = await freePortBlock([0, 1]), origin = `http://127.0.0.1:${port}`;
  const api = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(5_000) });
  const readJson = async (path: string) => { const response = await api(path); assert.equal(response.status, 200); return response.json(); };
  const budget = async (): Promise<Budget> => (await readJson("/api/usage")).budget;
  async function stop() {
    if (!active) return;
    await active.finish(10_000); active.checkCapture();
    assert.ok(active.receipt.exitObserved && active.receipt.closed && !active.receipt.timedOut && !active.receipt.forcedPipeClose, "Runtime shutdown was not fully observed");
    assert.ok(active.receipt.pid && (active.receipt.code === 0 || active.receipt.signal === "SIGTERM"));
    assert.throws(() => process.kill(active!.receipt.pid!, 0), { code: "ESRCH" });
    active = undefined;
  }
  try {
    await mkdir(join(data, "tmp"));
    await writeFile(ownerCli, ownerSource, { mode: 0o700, flag: "wx" });
    await chmod(ownerCli, 0o700);
    await writeFile(join(evidence, "synthetic-pi.mjs"), ownerSource, { mode: 0o600, flag: "wx" });
    await new Promise<void>((yes, no) => provider.once("error", no).listen(0, "127.0.0.1", yes));
    const address = provider.address(); assert.ok(address && typeof address !== "string"); providerPort = address.port;
    await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", features: { smartSetupChoices: false, autoRecall: false, skillReview: false },
      memory: { captureQuietMs: 60_000, tidyHour: 23 }, budgets: { monthlyUsd: 0.01 },
      helper: { instanceId: "one-off-helper", model }, defaultModelSelection: { instanceId: "pi-owner", model: ownerModel },
      instances: { "pi-owner": { driver: "piAgent", displayName: "Synthetic owner engine", config: { cli: ownerCli, fullAuto: false } },
        "one-off-helper": { driver: "openai-compat", displayName: "Synthetic one-off helper", config: { url: `http://127.0.0.1:${providerPort}/v1`, key, model: "unused-default-model", tools: false } } } }), { mode: 0o600 });
    const env = { ...verificationServerEnvironment({}, data, port), MOMO_PUBLIC_ORIGIN: origin, VITEST: "true", OPENMAUSBOT_PROBE_LOCAL_INJECT: "0", OMB_ENTERPRISE_DIR: join(data, "absent-extensions") };
    async function start() {
      assert.equal(active, undefined);
      active = startNpmFixtureProcess(process.execPath, [entry], data, env); owned.push(active);
      await until(async () => {
        assert.ok(!active!.receipt.exitObserved, active!.tail(1_000));
        const response = await api("/api/health").catch(() => undefined); if (!response?.ok) return;
        const health = await response.json(); assert.equal(health.app, "openmausbot"); assert.equal(health.pid, active!.receipt.pid); return true;
      }, "owned candidate listener");
      assert.equal((await readJson("/api/capabilities")).mode, "selfHosted");
    }
    await start();
    const instances = (await readJson("/api/instances")).instances as Array<{ instanceId: string; driverKind: string; models: unknown; capabilities: { backgroundText: boolean }; snapshot: { state: string; authenticated: boolean } }>;
    const ownerInstance = instances.find(instance => instance.instanceId === "pi-owner");
    const helperInstance = instances.find(instance => instance.instanceId === "one-off-helper");
    assert.equal(ownerInstance?.driverKind, "piAgent"); assert.equal(helperInstance?.driverKind, "openai-compat");
    assert.equal(ownerInstance.capabilities.backgroundText, false); assert.equal(helperInstance.capabilities.backgroundText, true);
    assert.equal(ownerInstance.snapshot.state, "available"); assert.equal(ownerInstance.snapshot.authenticated, true);
    assert.equal(helperInstance.snapshot.state, "available"); assert.equal(helperInstance.snapshot.authenticated, true);
    const created = await api("/api/bots", json({ name: "Cross-engine helper budget fixture" })); assert.equal(created.status, 201);
    const { bot } = await created.json() as { bot: { id: string; threadId: string } };
    const patch = async (body: unknown) => { assert.equal((await api(`/api/bots/${bot.id}`, json(body, "PATCH"))).status, 200); };
    await patch({ modelSelection: { instanceId: "pi-owner", model: ownerModel }, helperModel: false });
    const path = `/api/bots/${bot.id}/memory`;
    const file = async (): Promise<string> => (await readJson(`${path}/file?path=MEMORY.md`)).text;
    const upkeep = async (): Promise<{ enabled: boolean; modelSteps: boolean }> => readJson(`${path}/upkeep`);
    const write = async (text: string) => { assert.equal((await api(`${path}/file`, json({ path: "MEMORY.md", text }, "PUT"))).status, 200); };
    const tidy = async (): Promise<TidyReport> => {
      const response = await api(`${path}/tidy`, { method: "POST" }); assert.equal(response.status, 200);
      const report = (await response.json()).report as TidyReport;
      assert.deepEqual(unexpected, []); assert.deepEqual(expected, []);
      lastObservation = { report, calls: calls.length }; return report;
    };
    const rows = async (): Promise<UsageRow[]> => (await readFile(join(data, "usage", `${new Date().toISOString().slice(0, 7)}.jsonl`), "utf8")).trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));
    const expectSpend = async (spent: number, limit: number, exceeded: boolean) => {
      const state = await budget();
      assert.ok(Math.abs(state.spentUsd - spent) < 1e-9); assert.equal(state.monthlyUsd, limit); assert.equal(state.exceeded, exceeded); return state;
    };
    const raise = async (monthlyUsd: number) => { assert.equal((await api("/api/config", json({ budgets: { monthlyUsd } }, "PUT"))).status, 200); };
    const noNewCalls = async (count: number) => {
      assert.equal(calls.length, count); await delay(300); assert.equal(calls.length, count); assert.deepEqual(unexpected, []);
    };
    const notes = Array.from({ length: 5 }, (_, i) => `- 2026-01-01 · Synthetic project note ${i}\n`).join("");
    await write(notes);
    assert.equal((await upkeep()).modelSteps, false);
    const disabled = await tidy(); assert.equal(disabled.contradictionsChecked, false);
    assert.match(disabled.note ?? "", /engine cannot make.*background model call/);
    await noNewCalls(0);
    snapshots.push({ stage: "helper disabled: owner has no background text or memory call", report: disabled, upkeep: await upkeep(), calls: calls.length });
    await patch({ helperModel: true });
    assert.equal((await upkeep()).modelSteps, true);
    expected.push({ kind: "organize", answer: '{"moves":[]}', cost: 0.01 });
    const firstTidy = await tidy();
    assert.equal(firstTidy.contradictionsChecked, false); assert.match(firstTidy.note ?? "", /spend limit/i);
    assert.doesNotMatch(firstTidy.note ?? "", /timed? out|did not answer/i);
    snapshots.push({ stage: "separate helper organization reaches cap; next contradiction request refused", report: firstTidy, budget: await expectSpend(0.01, 0.01, true), calls: calls.length });
    await noNewCalls(1);
    await write(notes + "- 2026-01-01 · Synthetic project note 0\n- 2026-01-01 · Expired synthetic appointment · until 2026-01-02\n");
    const deterministic = await tidy();
    assert.equal(deterministic.expired, 1); assert.equal(deterministic.duplicates, 1); assert.equal(deterministic.contradictionsChecked, false);
    assert.match(deterministic.note ?? "", /spend limit/i);
    assert.ok(!(await file()).includes("Expired synthetic appointment"));
    snapshots.push({ stage: "deterministic cleanup at helper cap", report: deterministic, budget: await budget(), calls: calls.length });
    await noNewCalls(1);
    await stop(); await start();
    const restarted = await tidy(); assert.equal(restarted.contradictionsChecked, false);
    assert.match(restarted.note ?? "", /spend limit/i); await noNewCalls(1);
    snapshots.push({ stage: "helper remains refused after runtime restart", report: restarted, budget: await expectSpend(0.01, 0.01, true), calls: calls.length });
    await raise(0.02);
    expected.push({ kind: "tidy", answer: '{"pairs":[]}', cost: 0.01 });
    const admitted = await tidy(); assert.equal(admitted.contradictionsChecked, true);
    snapshots.push({ stage: "limit increase restores separate helper", report: admitted, budget: await expectSpend(0.02, 0.02, true), calls: calls.length });
    const refusedAgain = await tidy(); assert.equal(refusedAgain.contradictionsChecked, false);
    assert.match(refusedAgain.note ?? "", /spend limit/i); await noNewCalls(2);
    snapshots.push({ stage: "restored helper reaches new cap and next request remains blocked", report: refusedAgain, budget: await expectSpend(0.02, 0.02, true), calls: calls.length });
    const ledger = await rows(); assert.equal(ledger.length, 2);
    assert.ok(ledger.every(row => row.botId === bot.id && row.instanceId === "one-off-helper" && row.driverKind === "openai-compat" && row.model === model && row.costSource === "reported" &&
      row.input === 30 && row.output === 5 && row.cachedInput === 2 && row.costUsd === 0.01 && row.threadId.startsWith("memory-")));
    assert.ok(ledger.every(row => row.trigger.kind === "helper" && row.trigger.botId === bot.id && row.trigger.job === "memory"));
    assert.equal(new Set(ledger.map(row => `${row.at}|${row.threadId}`)).size, 2);
    assert.deepEqual(calls.map(call => call.kind), ["organize", "tidy"]);
    assert.ok(calls.every(call => call.accepted === true && call.toolsPresent === false && call.stream === false));
    await stop();
    assert.match(Buffer.concat(owned.map(child => child.output())).toString("utf8"), /small writing jobs for bots whose engine has no one-off text call are written by "one-off-helper"/);
    const after = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
    assert.equal(after.treeSha256, inventory.treeSha256); assert.deepEqual(after.files, inventory.files);
    result = { status: "passed", origin, providerPort, model, ownerModel, snapshots, ledger, bot, ownerInstance, helperInstance,
      helperConfig: { instanceId: "one-off-helper", model }, unusedHelperDefaultModel: "unused-default-model",
      candidate: { directory: candidate, treeSha256: inventory.treeSha256, afterTreeSha256: after.treeSha256, runtimeSha256: expectedEntry, filesUnchanged: true },
      ownerCli: { sha256: hash(ownerSource), supportedOperations: ["--version", "negotiate_protocol", "get_available_models"] },
      limitations: ["Loopback synthetic helper and a catalog-only synthetic Pi CLI; no owner conversation turn", "Real candidate PiDriver and config.helper routing; helper switch distinguishes absent owner background methods", "VITEST=true and OPENMAUSBOT_PROBE_LOCAL_INJECT=0 prevent automatic probes of the user's local model services", "Memory tidy only; automatic capture, skill review, compaction and other jobs require separate evidence", "No Electron, keychain, payment, hosted authentication, H5 or production qualification"] };
    await writeFile(join(evidence, "candidate-inventory.json"), JSON.stringify(inventory, null, 2) + "\n", { mode: 0o600 });
  } catch (error) { failure = error; result = { lastObservation }; }
  provider.closeAllConnections();
  if (provider.listening) await new Promise<void>(yes => provider.close(error => { if (error) cleanupErrors.push(`Provider close: ${processError(error).message}`); yes(); }));
  for (const [index, child] of owned.entries()) {
    try {
      await child.finish(10_000); child.checkCapture();
      assert.ok(child.receipt.exitObserved && child.receipt.closed && !child.receipt.timedOut && !child.receipt.forcedPipeClose);
      if (child.receipt.pid) assert.throws(() => process.kill(child.receipt.pid!, 0), { code: "ESRCH" });
    } catch (error) { cleanupErrors.push(`Process ${index}: ${processError(error).message}`); }
    await writeFile(join(evidence, `runtime-${index}-${child.receipt.pid}.log`), child.output(), { mode: 0o600 });
  }
  try {
    ownerEvents = (await readFile(ownerDump, "utf8")).trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.ok(ownerEvents.some(event => event.kind === "rpc" && event.request?.type === "get_available_models"));
    assert.ok(ownerEvents.some(event => event.kind === "spawn" && event.argv?.includes("--version")));
    assert.ok(ownerEvents.every(event => event.kind !== "unexpected"));
    for (const pid of new Set(ownerEvents.map(event => event.pid))) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    await writeFile(join(evidence, "owner-cli.jsonl"), ownerEvents.map(event => JSON.stringify(event)).join("\n") + "\n", { mode: 0o600 });
  } catch (error) { cleanupErrors.push(`Owner CLI evidence and cleanup: ${processError(error).message}`); }
  const ports = [];
  for (const checked of [port, port + 1, ...(providerPort ? [providerPort] : [])]) {
    try { const live = await listening(checked); ports.push({ port: checked, listening: live }); if (live) cleanupErrors.push(`Owned listener ${checked} remains`); }
    catch (error) { cleanupErrors.push(`Port ${checked}: ${processError(error).message}`); }
  }
  let dataRemoved = false;
  if (!cleanupErrors.length) {
    try {
      const root = await lstat(data, { bigint: true }); assert.ok(root.isDirectory() && root.dev === identity.dev && root.ino === identity.ino);
      const markerFile = await open(ownerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try { const stat = await markerFile.stat(); assert.ok(stat.isFile() && stat.nlink === 1); assert.equal(await markerFile.readFile("utf8"), owner); } finally { await markerFile.close(); }
      await rm(data, { recursive: true }); await assert.rejects(lstat(data), { code: "ENOENT" }); dataRemoved = true;
    } catch (error) { cleanupErrors.push(`Data cleanup: ${processError(error).message}`); }
  }
  result = { ...result, status: !failure && dataRemoved && !cleanupErrors.length ? "passed" : "failed", evidence, fixtureRoot: data, dataRemoved, cleanupErrors, ports,
    calls, probes, snapshots, unexpected, ownerEvents, processes: owned.map(child => child.receipt), hostClock: { startedAt: hostStartedAt, finishedAt: new Date().toISOString() },
    node: process.version, failure: failure ? processError(failure) : null };
  await writeFile(join(evidence, "report.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(JSON.stringify({ evidence, status: result.status, tree: inventory.treeSha256, calls: calls.map(call => call.kind), dataRemoved, cleanupErrors }));
  if (failure) throw failure;
  assert.equal(result.status, "passed");
});
