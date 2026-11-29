import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { verificationServerEnvironment } from "../control-omb.ts";
import { CAPTURE_MARKER } from "../../server/memory-capture.ts";
import type { CaptureReport } from "../../server/memory-upkeep.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import type { UsageRow } from "../../server/usage-ledger.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { processError, startNpmFixtureProcess } from "./npm-runtime-process.ts";

const ownerModel = "synthetic/capture-owner";
const helperModel = "momo-cross-capture-helper";
const unusedDefaultModel = "unused-helper-default";
const captureQuietMs = 1_000;
const topic = "synthetic-project";
const botName = "Cross-engine automatic capture";
const ownerCost = 0.003;
const helperCost = 0.01;
const hash = (input: Buffer | string) => createHash("sha256").update(input).digest("hex");
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
type Budget = { spentUsd: number; monthlyUsd: number; exceeded: boolean };
type OwnerSpawn = { pid: number; kind: "version" | "catalog" | "turn" };
type OwnerEvent = { setModel?: { provider: string; modelId: string }; prompt?: { message: string }; rpc?: string };

async function until<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 20_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(75);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

function closedPort(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    socket.setTimeout(1_000);
    socket.once("connect", () => { socket.destroy(); resolve(false); });
    socket.once("error", (error: NodeJS.ErrnoException) => { socket.destroy(); if (error.code === "ECONNREFUSED") resolve(true); else reject(error); });
    socket.once("timeout", () => { socket.destroy(); reject(new Error(`Fixture port ${port} check timed out`)); });
  });
}

test("packaged Pi chats trigger separately billed automatic capture, which stops at the cap and resumes after a raise", { timeout: 150_000 }, async t => {
  const startedAt = new Date().toISOString();
  const candidate = process.env.MOMO_VERIFY_CROSS_HELPER_CANDIDATE;
  const expectedTree = process.env.MOMO_VERIFY_CROSS_HELPER_EXPECTED_TREE_SHA256;
  const expectedEntry = process.env.MOMO_VERIFY_CROSS_HELPER_EXPECTED_ENTRY_SHA256;
  assert.ok(candidate && isAbsolute(candidate) && resolve(candidate) === candidate);
  assert.match(expectedTree ?? "", /^[a-f0-9]{64}$/u);
  assert.match(expectedEntry ?? "", /^[a-f0-9]{64}$/u);
  const entry = join(candidate, "dist-server/index.js");
  const inventory = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
  assert.equal(inventory.treeSha256, expectedTree);
  assert.equal(inventory.files.find(file => file.path === "dist-server/index.js")?.sha256, expectedEntry);

  const port = await freePortBlock([0, 1]), origin = `http://127.0.0.1:${port}`;
  const data = await realpath(await mkdtemp(join(tmpdir(), "momo-cross-capture-fixture-")));
  const evidence = await realpath(await mkdtemp(join(tmpdir(), "momo-cross-capture-evidence-")));
  const identity = await lstat(data, { bigint: true });
  const marker = randomUUID(), ownerPath = join(data, ".fixture-owner"), key = `fixture-${randomUUID()}`;
  const ownerCli = join(data, "pi", "pi.mjs"), ownerDump = join(data, "pi-rpc.jsonl"), ownerPidPath = join(data, "pi-pids.jsonl");
  const ownerSource = `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const kind = args.includes("--version") ? "version" : args.includes("--no-session") ? "catalog" : "turn";
appendFileSync(${JSON.stringify(ownerPidPath)}, JSON.stringify({ pid: process.pid, kind }) + "\\n", { mode: 0o600 });
await import("./fake-pi-cli.ts");
`;
  const turns = ["Tuesday", "Wednesday", "Thursday"].map((day, i) => {
    const fact = `The synthetic ${day} review uses its own test notebook`;
    return { fact, text: `${fact}. Fixture ${marker}/${i + 1}.`, reply: "Hello from pi", marker: `${marker}/${i + 1}` };
  });
  const calls: Array<Record<string, unknown>> = [], snapshots: Array<Record<string, unknown>> = [];
  const owned: Array<ReturnType<typeof startNpmFixtureProcess>> = [];
  const cleanupErrors: string[] = [];
  let expected: (typeof turns)[number] | undefined;
  let active: (typeof owned)[number] | undefined, providerPort: number | undefined, failure: unknown, lastObservation: unknown;
  let result: Record<string, unknown> = {};
  const provider = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/api/version") { res.writeHead(404).end(); return; }
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: helperModel }] })); return;
    }
    try {
      assert.equal(req.method, "POST"); assert.equal(req.url, "/v1/chat/completions");
      let body = "";
      for await (const bytes of req) { body += bytes; if (body.length > 2_000_000) throw new Error("Oversized fixture request"); }
      const request = JSON.parse(body) as { model?: string; stream?: boolean; tools?: unknown; messages?: Array<{ role: string; content?: string }> };
      const prompt = request.messages?.[0]?.content ?? "";
      const selectedTurn = expected;
      const promptKind = prompt.startsWith(CAPTURE_MARKER) ? "capture" : "unexpected";
      const hasTurn = selectedTurn && prompt.includes(`Person: ${selectedTurn.text}\n${botName}: ${selectedTurn.reply}`);
      const accepted = Boolean(selectedTurn && hasTurn && promptKind === "capture" && req.headers.authorization === `Bearer ${key}` &&
        request.model === helperModel && request.stream === false && request.tools === undefined && request.messages?.length === 1 && request.messages[0].role === "user");
      calls.push({ at: new Date().toISOString(), model: request.model, kind: promptKind, stream: request.stream,
        toolsPresent: request.tools !== undefined, roles: request.messages?.map(message => message.role), promptSha256: hash(prompt),
        capturedTurn: hasTurn ? selectedTurn.marker : undefined, accepted });
      if (!accepted || !selectedTurn) { res.writeHead(400).end("Unexpected fixture request"); return; }
      expected = undefined;
      const content = JSON.stringify([{ text: selectedTurn.fact, evidence: selectedTurn.fact, kind: "fact", topic, topicAliases: ["review", "notebook"], confidence: 0.99 }]);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model: helperModel,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 }, cost: helperCost } }));
    } catch (error) { calls.push({ accepted: false, path: req.url, error: processError(error) }); res.writeHead(400).end(); }
  });
  const api = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(4_000) });
  const readJson = async (path: string) => { const response = await api(path); assert.equal(response.status, 200, path); return response.json(); };
  const sameCalls = (count: number) => {
    assert.equal(calls.length, count); assert.ok(calls.every(call => call.accepted === true)); assert.equal(expected, undefined);
  };
  async function stop(child: (typeof owned)[number]) {
    await child.finish(10_000); child.checkCapture();
    assert.ok(child.receipt.pid && child.receipt.exitObserved && child.receipt.closed && !child.receipt.timedOut && !child.receipt.forcedPipeClose);
    assert.ok(child.receipt.code === 0 || child.receipt.signal === "SIGTERM");
    assert.throws(() => process.kill(child.receipt.pid!, 0), { code: "ESRCH" });
  }
  const readRows = async <T,>(path: string): Promise<T[]> => (await readFile(path, "utf8")).trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));
  let ownerSpawns: OwnerSpawn[] = [];
  let ownerReceipts: Array<{ turn: string; provider: string; modelId: string }> = [];
  let dataRemoved = false;
  const ports: Array<{ port: number; closed: boolean }> = [];

  try {
    await writeFile(ownerPath, marker, { mode: 0o600, flag: "wx" });
    await Promise.all([mkdir(join(data, "tmp")), mkdir(join(data, "pi"))]);
    await writeFile(ownerCli, ownerSource, { mode: 0o700, flag: "wx" });
    const fakeSources = await Promise.all(["fake-pi-cli.ts", "stream-script.ts"].map(async name => {
      const bytes = await readFile(new URL(`../../server/testing/${name}`, import.meta.url));
      await writeFile(join(data, "pi", name), bytes, { mode: 0o600, flag: "wx" });
      return { name, sha256: hash(bytes) };
    }));
    await new Promise<void>((resolve, reject) => provider.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = provider.address(); assert.ok(address && typeof address !== "string"); providerPort = address.port;
    await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", features: { smartSetupChoices: false, autoRecall: false, skillReview: false },
      memory: { captureQuietMs, tidyHour: 23 }, budgets: { monthlyUsd: 0.016 },
      billing: { currency: "USD", prices: { [ownerModel]: { inputPerMillion: 0, outputPerMillion: 1_000 } } },
      helper: { instanceId: "one-off-helper", model: helperModel }, defaultModelSelection: { instanceId: "pi-owner", model: ownerModel },
      instances: { "pi-owner": { driver: "piAgent", displayName: "Synthetic Pi", config: { cli: ownerCli, fullAuto: false } },
        "one-off-helper": { driver: "openai-compat", displayName: "Synthetic capture helper", config: { url: `http://127.0.0.1:${providerPort}/v1`, key, model: unusedDefaultModel, tools: false } } } }), { mode: 0o600 });
    const env = { ...verificationServerEnvironment({}, data, port), MOMO_PUBLIC_ORIGIN: origin, VITEST: "true", OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      OMB_ENTERPRISE_DIR: join(data, "absent-extensions"), FAKE_PI_MODELS: ownerModel, FAKE_PI_DUMP: ownerDump,
      FAKE_PI_PERSIST_SESSION: "1" };
    async function start() {
      const child = startNpmFixtureProcess(process.execPath, [entry], data, env); owned.push(child); active = child;
      await until(async () => {
        assert.ok(!child.receipt.exitObserved, child.tail(1_000));
        const response = await api("/api/health").catch(() => undefined); if (!response?.ok) return;
        const health = await response.json(); assert.equal(health.app, "openmausbot"); assert.equal(health.pid, child.receipt.pid); return true;
      }, "owned candidate listener");
      assert.equal((await readJson("/api/capabilities")).mode, "selfHosted");
    }
    await start();
    const instances = (await readJson("/api/instances")).instances as Array<{ instanceId: string; driverKind: string; capabilities: { backgroundText: boolean }; snapshot: { state: string } }>;
    const ownerInstance = instances.find(instance => instance.instanceId === "pi-owner");
    const helperInstance = instances.find(instance => instance.instanceId === "one-off-helper");
    assert.equal(ownerInstance?.driverKind, "piAgent"); assert.equal(ownerInstance.capabilities.backgroundText, false); assert.equal(ownerInstance.snapshot.state, "available");
    assert.equal(helperInstance?.driverKind, "openai-compat"); assert.equal(helperInstance.capabilities.backgroundText, true); assert.equal(helperInstance.snapshot.state, "available");
    const created = await api("/api/bots", json({ name: botName })); assert.equal(created.status, 201);
    const { bot } = await created.json() as { bot: { id: string; threadId: string } };
    assert.equal((await api(`/api/bots/${bot.id}`, json({ modelSelection: { instanceId: "pi-owner", model: ownerModel }, helperModel: true }, "PATCH"))).status, 200);
    assert.equal((await api(`/api/bots/${bot.id}/tasks/${bot.threadId}`, json({ title: "Synthetic review" }, "PATCH"))).status, 200);
    const memory = `/api/bots/${bot.id}/memory`, send = `/api/bots/${bot.id}/messages`;
    const topicFile = async (): Promise<string> => (await readJson(`${memory}/file?path=memory/${topic}.md`)).text;
    const upkeep = async (): Promise<{ enabled: boolean; modelSteps: boolean; lastCapture?: CaptureReport }> => readJson(`${memory}/upkeep`);
    const rows = () => readRows<UsageRow>(join(data, "usage", `${startedAt.slice(0, 7)}.jsonl`));
    const budget = async (spentUsd: number, monthlyUsd: number, exceeded: boolean): Promise<Budget> => {
      const value = (await readJson("/api/usage")).budget as Budget;
      assert.ok(Math.abs(value.spentUsd - spentUsd) < 1e-9); assert.equal(value.monthlyUsd, monthlyUsd); assert.equal(value.exceeded, exceeded); return value;
    };
    const captureAfter = async (turn: (typeof turns)[number], withHelper: boolean) => {
      const previous = (await upkeep()).lastCapture?.at ?? 0;
      if (withHelper) expected = turn;
      assert.equal((await api(send, json({ text: turn.text }))).status, 202);
      const reply = await until(async () => {
        const messages = (await readJson(`/api/threads/${bot.threadId}/messages?limit=40`)).messages as Array<{ id: string; parentId?: string; role: string; kind: string; text?: string; turnId?: string }>;
        const request = messages.find(message => message.role === "user" && message.kind === "text" && message.text === turn.text);
        return request && messages.find(message => message.parentId === request.id && message.role === "bot" && message.kind === "text" && message.text === turn.reply);
      }, `Pi reply to ${turn.marker}`);
      const capture = await until(async () => {
        assert.ok(calls.every(call => call.accepted === true), JSON.stringify(calls));
        const state = await upkeep(); lastObservation = { turn: turn.marker, reply, state, calls: calls.length };
        return state.lastCapture && state.lastCapture.at > previous ? state.lastCapture : undefined;
      }, `automatic capture report for ${turn.marker}`);
      return { capture, reply };
    };
    const verifyOwnerRow = (row: UsageRow) => {
      assert.equal(row.botId, bot.id); assert.equal(row.threadId, bot.threadId); assert.equal(row.instanceId, "pi-owner");
      assert.equal(row.driverKind, "piAgent"); assert.equal(row.model, ownerModel); assert.equal(row.input, 12); assert.equal(row.output, 3);
      assert.equal(row.costUsd, ownerCost); assert.equal(row.costSource, "estimated"); assert.equal(row.trigger.kind, "owner");
    };
    const verifyHelperRow = (row: UsageRow) => {
      assert.equal(row.botId, bot.id); assert.match(row.threadId, /^memory-/); assert.equal(row.instanceId, "one-off-helper");
      assert.equal(row.driverKind, "openai-compat"); assert.equal(row.model, helperModel); assert.equal(row.input, 30); assert.equal(row.output, 5);
      assert.equal(row.cachedInput, 2); assert.equal(row.costUsd, helperCost); assert.equal(row.costSource, "reported");
      assert.deepEqual(row.trigger, { kind: "helper", botId: bot.id, job: "memory" });
    };

    assert.deepEqual(await upkeep(), { enabled: true, modelSteps: true });
    const first = await captureAfter(turns[0]!, true);
    assert.equal(first.capture.topics, 1); assert.equal(first.capture.note, undefined); sameCalls(1);
    const firstMemory = await topicFile(); assert.ok(firstMemory.includes(turns[0]!.fact));
    const firstRows = await until(async () => { const ledger = await rows(); return ledger.length === 2 ? ledger : undefined; }, "first Pi and capture rows");
    lastObservation = { ...first, ledger: firstRows };
    verifyOwnerRow(firstRows[0]!); verifyHelperRow(firstRows[1]!);
    snapshots.push({ stage: "automatic capture via the separate helper", ...first, memory: firstMemory,
      budget: await budget(0.013, 0.016, false), calls: calls.length, ledgerRows: firstRows.length });

    const denied = await captureAfter(turns[1]!, false);
    assert.equal(denied.capture.added, 0); assert.equal(denied.capture.topics, 0); assert.match(denied.capture.note ?? "", /spend limit/i);
    assert.equal(await topicFile(), firstMemory); sameCalls(1);
    const deniedRows = await rows(); assert.equal(deniedRows.length, 3); assert.deepEqual(deniedRows.slice(0, 2), firstRows); verifyOwnerRow(deniedRows[2]!);
    snapshots.push({ stage: "Pi turn reaches cap; automatic capture refused", ...denied, memory: firstMemory,
      budget: await budget(0.016, 0.016, true), calls: calls.length, ledgerRows: deniedRows.length });

    await stop(active!); await start();
    const restartedBudget = await budget(0.016, 0.016, true);
    const refused = await api(send, json({ text: `Disallowed synthetic turn ${marker}/refused.` }));
    assert.equal(refused.status, 409); const refusal = await refused.json(); assert.equal(refusal.code, "spend_cap");
    assert.deepEqual(await rows(), deniedRows); assert.equal(await topicFile(), firstMemory); sameCalls(1);
    snapshots.push({ stage: "restart retains the refusal and previous ledger", status: refused.status, code: refusal.code,
      budget: restartedBudget, calls: calls.length, ledgerRows: deniedRows.length });

    assert.equal((await api("/api/config", json({ budgets: { monthlyUsd: 0.03 } }, "PUT"))).status, 200);
    const resumed = await captureAfter(turns[2]!, true);
    assert.equal(resumed.capture.topics, 1); assert.equal(resumed.capture.note, undefined); sameCalls(2);
    const finalMemory = await topicFile(); assert.ok(finalMemory.includes(turns[0]!.fact) && finalMemory.includes(turns[2]!.fact));
    assert.ok(!finalMemory.includes(turns[1]!.fact));
    const ledger = await until(async () => { const value = await rows(); return value.length === 5 ? value : undefined; }, "resumed Pi and helper rows");
    assert.deepEqual(ledger.slice(0, 3), deniedRows); verifyOwnerRow(ledger[3]!); verifyHelperRow(ledger[4]!);
    assert.notEqual(ledger[1]!.threadId, ledger[4]!.threadId);
    snapshots.push({ stage: "raised cap permits a new Pi turn and automatic capture", ...resumed, memory: finalMemory,
      budget: await budget(0.029, 0.03, false), calls: calls.length, ledgerRows: ledger.length });

    const rpc = await readRows<OwnerEvent>(ownerDump);
    const prompts = rpc.flatMap(event => event.prompt ? [event.prompt.message] : []);
    const modelSelections = rpc.flatMap(event => event.setModel ? [event.setModel] : []);
    assert.equal(prompts.length, turns.length); assert.equal(modelSelections.length, turns.length);
    ownerReceipts = prompts.map((prompt, i) => {
      const model = modelSelections[i]!, turn = turns[i]!;
      assert.ok(prompt.includes(turn.text)); assert.ok(!prompt.startsWith(CAPTURE_MARKER)); assert.ok(!prompt.includes(`${marker}/refused`));
      assert.equal(`${model.provider}/${model.modelId}`, ownerModel);
      return { turn: turn.marker, ...model };
    });
    await stop(active!);
    sameCalls(2); assert.deepEqual(await rows(), ledger);
    const after = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
    assert.deepEqual(after, inventory);
    result = { bot, ownerModel, helperModel, unusedDefaultModel, syntheticTurns: turns, ledger, captureQuietMs,
      candidate: { directory: candidate, treeSha256: inventory.treeSha256, afterTreeSha256: after.treeSha256, runtimeSha256: expectedEntry, filesUnchanged: true },
      ownerCli: { wrapperSha256: hash(ownerSource), fakeSources },
      limitations: ["Packaged self-hosted runtime with isolated temporary data; Pi and helper model outputs are synthetic", "Automatic memory capture only; no compaction, skill review, other run modes, external providers or production"] };
    await writeFile(join(evidence, "candidate-inventory.json"), JSON.stringify(inventory, null, 2) + "\n", { mode: 0o600 });
  } catch (error) { failure = error; }

  provider.closeAllConnections();
  if (provider.listening) await new Promise<void>(resolve => provider.close(error => { if (error) cleanupErrors.push(processError(error).message); resolve(); }));
  for (const child of owned) {
    try { await stop(child); }
    catch (error) { cleanupErrors.push(`Runtime ${child.receipt.pid}: ${processError(error).message}`); }
    await writeFile(join(evidence, `runtime-${child.receipt.pid}.log`), child.output(), { mode: 0o600 });
  }
  try {
    ownerSpawns = await readRows<OwnerSpawn>(ownerPidPath);
    if (!failure) {
      assert.equal(ownerSpawns.filter(event => event.kind === "turn").length, turns.length);
      assert.ok(ownerSpawns.some(event => event.kind === "version") && ownerSpawns.some(event => event.kind === "catalog"));
    }
    for (const { pid } of ownerSpawns) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !failure) cleanupErrors.push(`Pi processes: ${processError(error).message}`); }
  for (const ownedPort of [port, port + 1, ...(providerPort ? [providerPort] : [])]) {
    try { const closed = await closedPort(ownedPort); ports.push({ port: ownedPort, closed }); if (!closed) cleanupErrors.push(`Port ${ownedPort} still listens`); }
    catch (error) { cleanupErrors.push(processError(error).message); }
  }
  if (!cleanupErrors.length) {
    try {
      const root = await lstat(data, { bigint: true }); assert.ok(root.isDirectory() && root.dev === identity.dev && root.ino === identity.ino);
      const file = await open(ownerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try { const stat = await file.stat(); assert.ok(stat.isFile() && stat.nlink === 1); assert.equal(await file.readFile("utf8"), marker); } finally { await file.close(); }
      await rm(data, { recursive: true }); await assert.rejects(lstat(data), { code: "ENOENT" }); dataRemoved = true;
    } catch (error) { cleanupErrors.push(`Data cleanup: ${processError(error).message}`); }
  }
  const report = { ...result, status: !failure && dataRemoved && !cleanupErrors.length ? "passed" : "failed", fixtureRoot: data, evidence, dataRemoved, cleanupErrors,
    origin, calls, snapshots, lastObservation, ownerSpawns, ownerReceipts, ports, processes: owned.map(child => child.receipt),
    time: { startedAt, finishedAt: new Date().toISOString(), node: process.version }, failure: failure ? processError(failure) : null };
  await writeFile(join(evidence, "report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(JSON.stringify({ evidence, status: report.status, candidate: inventory.treeSha256, calls: calls.length, dataRemoved, cleanupErrors }));
  if (failure) throw failure;
  assert.equal(report.status, "passed");
});
