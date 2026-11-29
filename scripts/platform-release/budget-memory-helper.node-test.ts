import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { verificationServerEnvironment } from "../control-omb.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { CAPTURE_MARKER } from "../../server/memory-capture.ts";
import { ORGANIZE_MARKER } from "../../server/memory-organize.ts";
import { TIDY_MARKER } from "../../server/memory-tidy.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { processError, startNpmFixtureProcess } from "./npm-runtime-process.ts";

const model = "momo-budget-memory-fixture-model";
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
type Kind = "organize" | "tidy" | "capture" | "owner-1" | "owner-2";
type Expected = { kind: Kind; answer: string; cost: number };
type Budget = { spentUsd: number; monthlyUsd: number; exceeded: boolean };
type CaptureReport = { at: number; added: number; organized?: number; note?: string };
type TidyReport = { at: number; expired: number; duplicates: number; contradictionsChecked: boolean; note?: string };
type UsageRow = { at: string; threadId: string; botId: string; driverKind: string; model: string; input: number; output: number; cachedInput: number; costUsd: number; costSource: string; trigger: { kind: string; botId?: string } };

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

test("packaged memory helpers stop between calls at the cap, including autonomous capture, and resume after a raise", { timeout: 180_000 }, async t => {
  const hostStartedAt = new Date().toISOString();
  const input = process.env.MOMO_VERIFY_MEMORY_CANDIDATE;
  const expectedTree = process.env.MOMO_VERIFY_MEMORY_EXPECTED_TREE_SHA256;
  const expectedEntry = process.env.MOMO_VERIFY_MEMORY_EXPECTED_ENTRY_SHA256;
  assert.ok(input && isAbsolute(input) && resolve(input) === input, "An explicit absolute private npm candidate is required");
  assert.match(expectedTree ?? "", /^[a-f0-9]{64}$/u);
  assert.match(expectedEntry ?? "", /^[a-f0-9]{64}$/u);
  const candidate = input, entry = join(candidate, "dist-server/index.js");
  const inventory = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
  assert.equal(inventory.treeSha256, expectedTree);
  assert.equal(inventory.files.find(file => file.path === "dist-server/index.js")?.sha256, expectedEntry);
  const data = await mkdtemp(join(tmpdir(), "momo-memory-budget-fixture-"));
  const evidence = await mkdtemp(join(tmpdir(), "momo-memory-budget-evidence-"));
  const owner = randomUUID(), ownerPath = join(data, ".momo-memory-budget-owner");
  await writeFile(ownerPath, owner, { mode: 0o600, flag: "wx" });
  const identity = await lstat(data, { bigint: true });
  const key = `fixture-${randomUUID()}`, marker = randomUUID();
  const fact = `The synthetic project codename is Cedar-${marker}`;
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
      const request = JSON.parse(body) as { model?: string; stream?: boolean; messages?: Array<{ role: string; content?: string }> };
      const prompt = request.messages?.findLast(message => message.role === "user")?.content ?? "";
      const kind = prompt.startsWith(ORGANIZE_MARKER) ? "organize" : prompt.startsWith(TIDY_MARKER) ? "tidy" : prompt.startsWith(CAPTURE_MARKER) ? "capture"
        : prompt.includes(`${marker}/1`) ? "owner-1" : prompt.includes(`${marker}/2`) ? "owner-2" : "unknown";
      const next = expected[0];
      const accepted = req.headers.authorization === `Bearer ${key}` && request.model === model && kind === next?.kind &&
        request.stream === (kind === "owner-1" || kind === "owner-2");
      const record = { ordinal: calls.length + 1, at: new Date().toISOString(), kind, stream: request.stream, model: request.model, accepted,
        roles: request.messages?.map(message => message.role), promptSha256: hash(prompt), prompt };
      calls.push(record);
      if (!accepted || !next) { unexpected.push(record); res.writeHead(400).end("Unexpected synthetic model request"); return; }
      expected.shift();
      const usage = { ...tokens, cost: next.cost };
      if (request.stream) {
        const chunk = { model, choices: [{ index: 0, delta: { content: next.answer }, finish_reason: "stop" }] };
        res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`);
      } else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model, choices: [{ index: 0, message: { role: "assistant", content: next.answer }, finish_reason: "stop" }], usage }));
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
    await new Promise<void>((yes, no) => provider.once("error", no).listen(0, "127.0.0.1", yes));
    const address = provider.address(); assert.ok(address && typeof address !== "string"); providerPort = address.port;
    await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", features: { smartSetupChoices: false, autoRecall: false, skillReview: false },
      memory: { captureQuietMs: 1_000, tidyHour: 23 }, budgets: { monthlyUsd: 0.01 },
      instances: { memory: { driver: "openai-compat", displayName: "Synthetic memory budget provider", config: { url: `http://127.0.0.1:${providerPort}/v1`, key, model, tools: false } } } }), { mode: 0o600 });
    const env = { ...verificationServerEnvironment({}, data, port), MOMO_PUBLIC_ORIGIN: origin, OMB_ENTERPRISE_DIR: join(data, "absent-extensions") };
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
    const created = await api("/api/bots", json({ name: "Memory budget fixture" })); assert.equal(created.status, 201);
    const { bot } = await created.json() as { bot: { id: string; threadId: string } };
    assert.equal((await api(`/api/bots/${bot.id}`, json({ modelSelection: { instanceId: "memory", model } }, "PATCH"))).status, 200);
    assert.equal((await api(`/api/bots/${bot.id}/tasks/${bot.threadId}`, json({ title: "Synthetic budget memory" }, "PATCH"))).status, 200);
    const path = `/api/bots/${bot.id}/memory`;
    const file = async (): Promise<string> => (await readJson(`${path}/file?path=MEMORY.md`)).text;
    const upkeep = async (): Promise<{ enabled: boolean; modelSteps: boolean; lastCapture?: CaptureReport }> => readJson(`${path}/upkeep`);
    const write = async (text: string) => { assert.equal((await api(`${path}/file`, json({ path: "MEMORY.md", text }, "PUT"))).status, 200); };
    const tidy = async (): Promise<TidyReport> => {
      const response = await api(`${path}/tidy`, { method: "POST" }); assert.equal(response.status, 200);
      const report = (await response.json()).report as TidyReport;
      assert.deepEqual(unexpected, []); assert.deepEqual(expected, []);
      return report;
    };
    const rows = async (): Promise<UsageRow[]> => (await readFile(join(data, "usage", `${new Date().toISOString().slice(0, 7)}.jsonl`), "utf8")).trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));
    const expectSpend = async (spent: number, limit: number, exceeded: boolean) => {
      const state = await budget();
      assert.ok(Math.abs(state.spentUsd - spent) < 1e-9); assert.equal(state.monthlyUsd, limit); assert.equal(state.exceeded, exceeded); return state;
    };
    const raise = async (monthlyUsd: number) => { assert.equal((await api("/api/config", json({ budgets: { monthlyUsd } }, "PUT"))).status, 200); };
    const noNewCalls = async (count: number) => {
      assert.equal(calls.length, count); await delay(1_250); assert.equal(calls.length, count); assert.deepEqual(unexpected, []);
    };
    const notes = Array.from({ length: 5 }, (_, i) => `- 2026-01-01 · Synthetic project note ${i}\n`).join("");
    await write(notes + "- 2026-01-01 · Expired synthetic appointment · until 2026-01-02\n");
    assert.deepEqual(await upkeep(), { enabled: true, modelSteps: true });
    expected.push({ kind: "organize", answer: '{"moves":[]}', cost: 0.01 });
    const firstTidy = await tidy();
    assert.equal(firstTidy.expired, 1); assert.equal(firstTidy.contradictionsChecked, false);
    assert.match(firstTidy.note ?? "", /spend limit/i);
    assert.doesNotMatch(firstTidy.note ?? "", /timed? out|did not answer/i);
    assert.ok(!(await file()).includes("Expired synthetic appointment"));
    snapshots.push({ stage: "organize reaches cap; next inner contradiction call refused", report: firstTidy, budget: await expectSpend(0.01, 0.01, true), calls: calls.length });
    await noNewCalls(1);
    await write(notes + "- 2026-01-01 · Synthetic project note 0\n- 2026-01-01 · Another expired synthetic appointment · until 2026-01-02\n");
    const deterministic = await tidy();
    assert.equal(deterministic.expired, 1); assert.equal(deterministic.duplicates, 1); assert.equal(deterministic.contradictionsChecked, false);
    assert.match(deterministic.note ?? "", /spend limit/i); assert.doesNotMatch(deterministic.note ?? "", /timed? out|did not answer/i);
    assert.ok(!(await file()).includes("Another expired synthetic appointment"));
    snapshots.push({ stage: "deterministic cleanup at cap", report: deterministic, budget: await budget(), calls: calls.length });
    await noNewCalls(1);
    await stop(); await start();
    const restarted = await tidy(); assert.equal(restarted.contradictionsChecked, false); await noNewCalls(1);
    assert.match(restarted.note ?? "", /spend limit/i); assert.doesNotMatch(restarted.note ?? "", /timed? out|did not answer/i);
    snapshots.push({ stage: "inner helper remains refused after restart", report: restarted, budget: await expectSpend(0.01, 0.01, true), calls: calls.length });
    await raise(0.02);
    expected.push({ kind: "tidy", answer: '{"pairs":[]}', cost: 0.01 });
    const admittedTidy = await tidy(); assert.equal(admittedTidy.contradictionsChecked, true);
    snapshots.push({ stage: "raise admits contradiction helper", report: admittedTidy, budget: await expectSpend(0.02, 0.02, true), calls: calls.length });
    const turn = async (id: 1 | 2, text: string) => {
      expected.push({ kind: id === 1 ? "owner-1" : "owner-2", answer: `Synthetic owner receipt ${id}.`, cost: 0.01 });
      const response = await api(`/api/bots/${bot.id}/messages`, json({ text: `${text} ${marker}/${id}` })); assert.equal(response.status, 202);
      await until(async () => {
        assert.deepEqual(unexpected, []);
        const page = await readJson(`/api/threads/${bot.threadId}/messages?limit=30`);
        return page.messages.some((message: { role: string; kind: string; text?: string }) => message.role === "bot" && message.kind === "text" && message.text === `Synthetic owner receipt ${id}.`) || undefined;
      }, `owner turn ${id} reply`);
    };
    await raise(0.03);
    const firstCaptureStarted = Date.now();
    await turn(1, "The synthetic project review runs on Tuesdays.");
    const refusedCapture = await until(async () => {
      const state = await upkeep(); lastObservation = { stage: "automatic capture refused", state, calls: calls.length };
      return state.lastCapture && state.lastCapture.at >= firstCaptureStarted ? state.lastCapture : undefined;
    }, "autonomous capture report after owner turn reaches cap");
    assert.equal(refusedCapture.added, 0); assert.match(refusedCapture.note ?? "", /spend limit/i);
    assert.doesNotMatch(refusedCapture.note ?? "", /timed? out|did not answer/i); await noNewCalls(3);
    snapshots.push({ stage: "automatic capture refused at cap without a provider request", report: refusedCapture, budget: await expectSpend(0.03, 0.03, true), calls: calls.length });
    await raise(0.05);
    const nextCaptureStarted = Date.now();
    expected.push({ kind: "owner-2", answer: "Synthetic owner receipt 2.", cost: 0.01 },
      { kind: "capture", answer: JSON.stringify([{ text: fact, kind: "fact", evidence: fact, confidence: 0.99 }]), cost: 0.01 });
    assert.equal((await api(`/api/bots/${bot.id}/messages`, json({ text: `${fact}. ${marker}/2` }))).status, 202);
    const admittedCapture = await until(async () => {
      assert.deepEqual(unexpected, []);
      const state = await upkeep(); lastObservation = { stage: "automatic capture admitted", state, calls: calls.length };
      return state.lastCapture && state.lastCapture.at >= nextCaptureStarted && state.lastCapture.added === 1 ? state.lastCapture : undefined;
    }, "autonomous capture to write its synthetic fact");
    assert.equal(admittedCapture.organized, 0); assert.match(admittedCapture.note ?? "", /spend limit/i);
    assert.doesNotMatch(admittedCapture.note ?? "", /timed? out|did not answer/i);
    assert.ok((await file()).includes(fact)); await noNewCalls(5);
    snapshots.push({ stage: "raise admits automatic capture; capture reaches cap and next organization call is refused", report: admittedCapture,
      budget: await expectSpend(0.05, 0.05, true), calls: calls.length });
    assert.deepEqual(expected, []);
    const ledger = await rows(); assert.equal(ledger.length, 5);
    assert.ok(ledger.every(row => row.botId === bot.id && row.driverKind === "openai-compat" && row.model === model && row.costSource === "reported" &&
      row.input === 30 && row.output === 5 && row.cachedInput === 2 && row.costUsd === 0.01));
    const memoryRows = ledger.filter(row => row.threadId.startsWith("memory-")); assert.equal(memoryRows.length, 3);
    assert.ok(memoryRows.every(row => row.trigger.kind === "bot" && row.trigger.botId === bot.id));
    assert.equal(new Set(ledger.map(row => `${row.at}|${row.threadId}`)).size, 5);
    assert.deepEqual(calls.map(call => call.kind), ["organize", "tidy", "owner-1", "owner-2", "capture"]);
    assert.equal((await api("/api/config", json({ language: "zh" }, "PUT"))).status, 200);
    const localizedTidy = await tidy(); assert.equal(localizedTidy.contradictionsChecked, false);
    assert.match(localizedTidy.note ?? "", /用量上限/); assert.doesNotMatch(localizedTidy.note ?? "", /超时|time|answer/i);
    snapshots.push({ stage: "Chinese budget status after live language change", report: localizedTidy, budget: await expectSpend(0.05, 0.05, true), calls: calls.length });
    assert.equal((await rows()).length, 5); await noNewCalls(5);
    await stop();
    const after = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
    assert.equal(after.treeSha256, inventory.treeSha256); assert.deepEqual(after.files, inventory.files);
    result = { status: "passed", origin, providerPort, model, snapshots, ledger, bot, automaticCaptureQuietMs: 1_000,
      candidate: { directory: candidate, treeSha256: inventory.treeSha256, afterTreeSha256: after.treeSha256, runtimeSha256: expectedEntry, filesUnchanged: true },
      limitations: ["Loopback synthetic provider only", "Tidy initiated through its public API; capture runs on the normal automatic quiet timer", "No nightly routine or all helper-job qualification", "No host clock changes", "No Electron, keychain, payment, hosted authentication, H5 or production qualification"] };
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
    calls, probes, snapshots, unexpected, processes: owned.map(child => child.receipt), hostClock: { startedAt: hostStartedAt, finishedAt: new Date().toISOString() },
    node: process.version, failure: failure ? processError(failure) : null };
  await writeFile(join(evidence, "report.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(JSON.stringify({ evidence, status: result.status, tree: inventory.treeSha256, calls: calls.map(call => call.kind), dataRemoved, cleanupErrors }));
  if (failure) throw failure;
  assert.equal(result.status, "passed");
});
