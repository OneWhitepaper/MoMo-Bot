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
import { freePortBlock } from "../../server/testing/ports.ts";
import type { UsageRow } from "../../server/usage-ledger.ts";
import { SPEND_LIMIT_REFUSAL } from "../../shared/setting-fixes.ts";
import { EXCERPT_SUMMARY_HEADER, type WireMessage } from "../../shared/wire.ts";
import { runControlOmb, verificationServerEnvironment } from "../control-omb.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { processError, startNpmFixtureProcess } from "./npm-runtime-process.ts";

const ownerModel = "gpt-fake-default", helperModel = "momo-context-compaction-helper";
const ownerCost = 0.003, helperCost = 0.01, cap = 0.015, raisedCap = 0.04;
const summaryLead = "Summarize this conversation history in third person";
const modelSummary = "The conversation established the fixture report heading and the person wants its wording retained.";
const hash = (input: Buffer | string) => createHash("sha256").update(input).digest("hex");
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
async function readRows<T>(path: string): Promise<T[]> {
  const value = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return ""; });
  return value.trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

type Bot = { id: string; threadId: string };
type Budget = { month: string; spentUsd: number; monthlyUsd: number; exceeded: boolean };
type Call = { accepted: boolean; model?: string; stream?: boolean; toolsPresent?: boolean; roles?: string[]; promptSha256?: string; error?: ReturnType<typeof processError> };
type OwnerSpawn = { pid: number; operation: string };
type OwnerTurn = { method: "turn/start"; inputs: string[] };

function assertOrderedParts(text: string, parts: string[]) {
  let from = 0;
  for (const part of parts) {
    const position = text.indexOf(part, from);
    assert.ok(position >= 0, `Expected ${JSON.stringify(part)} in the next part of the replay`);
    from = position + part.length;
  }
}

async function until<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 22_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(75);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

function assertClosedPort(port: number) {
  return new Promise<void>((yes, no) => {
    const socket = connect(port, "127.0.0.1");
    socket.setTimeout(1_000);
    socket.once("error", (error: NodeJS.ErrnoException) => { socket.destroy(); if (error.code === "ECONNREFUSED") yes(); else no(error); });
    socket.once("connect", () => { socket.destroy(); no(new Error(`Fixture port ${port} still listens`)); });
    socket.once("timeout", () => { socket.destroy(); no(new Error(`Fixture port ${port} check timed out`)); });
  });
}

test("packaged automatic context compaction bills its helper and keeps excerpts when the cap closes after scheduling", { timeout: 120_000 }, async t => {
  const startedAt = new Date().toISOString();
  const candidate = process.env.MOMO_VERIFY_COMPACTION_CANDIDATE;
  const treeSha256 = process.env.MOMO_VERIFY_COMPACTION_EXPECTED_TREE_SHA256;
  const runtimeSha256 = process.env.MOMO_VERIFY_COMPACTION_EXPECTED_ENTRY_SHA256;
  assert.ok(candidate && isAbsolute(candidate) && resolve(candidate) === candidate, "An explicit absolute private npm candidate is required");
  assert.match(treeSha256 ?? "", /^[a-f0-9]{64}$/u);
  assert.match(runtimeSha256 ?? "", /^[a-f0-9]{64}$/u);
  const entry = join(candidate, "dist-server/index.js");
  const artifact = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
  assert.equal(artifact.treeSha256, treeSha256);
  assert.equal(artifact.files.find(file => file.path === "dist-server/index.js")?.sha256, runtimeSha256);

  const port = await freePortBlock([0, 1]), origin = `http://127.0.0.1:${port}`;
  const evidence = await realpath(await mkdtemp(join(tmpdir(), "momo-compaction-evidence-")));
  const data = await realpath(await mkdtemp(join(tmpdir(), "momo-compaction-fixture-")));
  const identity = await lstat(data, { bigint: true });
  const marker = randomUUID(), ownerPath = join(data, ".fixture-owner"), key = `fixture-${randomUUID()}`;
  const ownerCli = join(data, "codex.mjs"), pidPath = join(data, "codex-pids.jsonl"), promptPath = join(data, "codex-prompts.jsonl");
  const ownerSource = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(pidPath)}, JSON.stringify({ pid: process.pid, operation: args[0] ?? '' }) + '\\n', { mode: 0o600 });
let pending = '';
process.stdin.on('data', chunk => {
  pending += chunk;
  for (let end; (end = pending.indexOf('\\n')) >= 0;) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    if (!line.trim()) continue;
    const packet = JSON.parse(line);
    if (packet.method !== 'turn/start') continue;
    const inputs = packet.params?.input?.map(part => part.type === 'text' ? part.text : '') ?? [];
    appendFileSync(${JSON.stringify(promptPath)}, JSON.stringify({ method: packet.method, inputs }) + '\\n', { mode: 0o600 });
  }
});
await import('./fake-codex-app-server.ts');
`;
  const turns = ["Original fixture heading is Spring", "Correct the fixture heading to Harvest", "Keep the full heading word for word", "Carry on with the corrected heading", "Inspect the retained context"].map((text, i) => `${text}. Fixture ${marker}/${i + 1}.`);
  const calls: Call[] = [], stages: Array<Record<string, unknown>> = [];
  const owned: Array<ReturnType<typeof startNpmFixtureProcess>> = [];
  const closedPorts: number[] = [], cleanupErrors: string[] = [];
  let providerPort: number | undefined, failure: unknown, expectedHelper = false, dataRemoved = false;
  let ownerSpawns: OwnerSpawn[] = [], outcome: Record<string, unknown> = {}, lastObservation: unknown;
  const provider = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/api/version") { res.writeHead(404).end(); return; }
    if (req.method === "GET" && req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: helperModel }] })); return; }
    try {
      assert.equal(req.method, "POST"); assert.equal(req.url, "/v1/chat/completions");
      let body = "";
      for await (const bytes of req) { body += bytes; if (body.length > 256_000) throw new Error("Oversized fixture request"); }
      const request = JSON.parse(body) as { model?: string; stream?: boolean; tools?: unknown; messages?: Array<{ role: string; content?: string }> };
      const prompt = request.messages?.[0]?.content ?? "", roles = request.messages?.map(message => message.role);
      const accepted = expectedHelper && prompt.startsWith(summaryLead) && prompt.includes(turns[0]!)
        && turns.slice(1).every(text => !prompt.includes(text)) && request.model === helperModel && request.stream === false
        && roles?.length === 1 && roles[0] === "user" && request.tools === undefined && req.headers.authorization === `Bearer ${key}`;
      calls.push({ accepted, model: request.model, stream: request.stream, toolsPresent: request.tools !== undefined, roles, promptSha256: hash(prompt) });
      if (!accepted) { res.writeHead(400).end("Unexpected fixture request"); return; }
      expectedHelper = false;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model: helperModel,
        choices: [{ index: 0, message: { role: "assistant", content: modelSummary }, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 }, cost: helperCost } }));
    } catch (error) { calls.push({ accepted: false, error: processError(error) }); res.writeHead(400).end(); }
  });
  const api = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(4_000) });
  async function readJson<T>(path: string): Promise<T> {
    const response = await api(path); assert.equal(response.status, 200, path); return response.json();
  }
  const cli = (args: string[]) => runControlOmb([...args, "--url", origin], { env: {} });
  const readOwnerTurns = () => readRows<OwnerTurn>(promptPath);
  const requireCalls = (count: number) => { assert.equal(calls.length, count, JSON.stringify(calls)); assert.ok(calls.every(call => call.accepted)); assert.equal(expectedHelper, false); };
  async function stop(child: (typeof owned)[number]) {
    await child.finish(10_000); child.checkCapture();
    assert.ok(child.receipt.pid && child.receipt.exitObserved && child.receipt.closed && !child.receipt.timedOut && !child.receipt.forcedPipeClose);
    assert.ok(child.receipt.code === 0 || child.receipt.signal === "SIGTERM");
    assert.throws(() => process.kill(child.receipt.pid!, 0), { code: "ESRCH" });
  }

  try {
    await writeFile(ownerPath, marker, { mode: 0o600, flag: "wx" });
    await mkdir(join(data, "tmp"));
    await writeFile(ownerCli, ownerSource, { mode: 0o700, flag: "wx" });
    const fake = await readFile(new URL("../../server/testing/fake-codex-app-server.ts", import.meta.url));
    await writeFile(join(data, "fake-codex-app-server.ts"), fake, { mode: 0o600, flag: "wx" });
    await new Promise<void>((yes, no) => provider.once("error", no).listen(0, "127.0.0.1", yes));
    const address = provider.address(); assert.ok(address && typeof address !== "string"); providerPort = address.port;
    await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", features: { smartSetupChoices: false, autoRecall: false, skillReview: false },
      context: { autoCompact: true, compactAt: 1 }, budgets: { monthlyUsd: cap },
      billing: { currency: "USD", prices: { [ownerModel]: { inputPerMillion: 0, outputPerMillion: 1_000 } } },
      helper: { instanceId: "one-off-helper", model: helperModel }, defaultModelSelection: { instanceId: "codex-owner", model: ownerModel },
      instances: { "codex-owner": { driver: "codex", displayName: "Synthetic Codex", config: { cli: ownerCli } },
        "one-off-helper": { driver: "openai-compat", displayName: "Synthetic summary helper", config: { url: `http://127.0.0.1:${providerPort}/v1`, key, model: "unused-helper-default", tools: false } } } }), { mode: 0o600 });
    const env = { ...verificationServerEnvironment({}, data, port), MOMO_PUBLIC_ORIGIN: origin, VITEST: "true", OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      OMB_ENTERPRISE_DIR: join(data, "absent-extensions"), OMB_WARM_SUMMARY_TIME_SCALE: "0.04", FAKE_CODEX_VERSION: "codex-cli 0.160.1" };
    async function start() {
      const child = startNpmFixtureProcess(process.execPath, [entry], data, env); owned.push(child);
      await until(async () => {
        assert.ok(!child.receipt.exitObserved, child.tail(1_000));
        const response = await api("/api/health").catch(() => undefined); if (!response?.ok) return;
        const health = await response.json(); assert.equal(health.app, "openmausbot"); assert.equal(health.pid, child.receipt.pid); return true;
      }, "owned candidate listener");
      assert.equal((await readJson<{ mode: string }>("/api/capabilities")).mode, "selfHosted");
      return child;
    }
    const first = await start();
    const { instances } = await readJson<{ instances: Array<{ instanceId: string; driverKind: string; capabilities: { backgroundText: boolean } }> }>("/api/instances");
    const owner = instances.find(instance => instance.instanceId === "codex-owner");
    const helper = instances.find(instance => instance.instanceId === "one-off-helper");
    assert.equal(owner?.driverKind, "codex");
    assert.equal(helper?.driverKind, "openai-compat"); assert.equal(helper?.capabilities.backgroundText, true);
    const makeBot = async (name: string): Promise<Bot> => {
      const created = await api("/api/bots", json({ name })); assert.equal(created.status, 201);
      const { bot: { id, threadId } } = await created.json() as { bot: Bot };
      const patched = await api(`/api/bots/${id}`, json({ memoryUpkeep: false, helperModel: true }, "PATCH")); assert.equal(patched.status, 200);
      const flags = (await patched.json()).bot; assert.equal(flags.memoryUpkeep, false); assert.equal(flags.helperModel, true);
      assert.equal((await api(`/api/bots/${id}/tasks/${threadId}`, json({ title: name }, "PATCH"))).status, 200);
      await cli(["set-model", "--bot", id, "--instance", "codex-owner", "--model", ownerModel]);
      return { id, threadId };
    };
    const primary = await makeBot("Synthetic compacted thread"), side = await makeBot("Synthetic second thread");
    const month = startedAt.slice(0, 7), ledgerPath = join(data, "usage", `${month}.jsonl`);
    const budget = async (spentUsd: number, monthlyUsd: number, exceeded: boolean) => {
      const { budget: value } = await readJson<{ budget: Budget }>("/api/usage");
      assert.equal(value.month, month); assert.ok(Math.abs(value.spentUsd - spentUsd) < 1e-9, JSON.stringify(value)); assert.equal(value.monthlyUsd, monthlyUsd); assert.equal(value.exceeded, exceeded);
      return value;
    };
    const ledgerOf = (n: number) => until(async () => {
      const value = await readRows<UsageRow>(ledgerPath); assert.ok(value.length <= n, JSON.stringify(value)); return value.length === n ? value : undefined;
    }, `${n} usage rows`);
    const transcript = async (bot: Bot) => (await readJson<{ messages: WireMessage[] }>(`/api/threads/${bot.threadId}/messages?limit=40`)).messages;
    const foldRecords = async (bot: Bot) => (await transcript(bot)).filter(message => message.kind === "compaction" && message.compaction);
    const turn = async (bot: Bot, text: string) => {
      const target = ["--bot", bot.id, "--task", bot.threadId];
      await cli(["send", ...target, "--text", text]);
      const settled = await cli(["wait", ...target, "--timeout", "15"]) as { status: string };
      assert.equal(settled.status, "settled");
      const messages = await transcript(bot), sent = messages.find(message => message.role === "user" && message.text === text);
      assert.ok(sent, text);
      assert.ok(messages.slice(messages.findIndex(message => message.id === sent.id) + 1).some(message => message.role === "bot" && message.text === "done from fake codex"), text);
      return sent;
    };
    const logContains = (child: (typeof owned)[number], text: string) => child.output().toString("utf8").includes(text);
    const refuse = async (path: string, body: unknown, code?: "spend_cap") => {
      const response = await api(path, json(body)); const bodyRead = await response.json() as { error: string; code?: string };
      assert.equal(response.status, 409, JSON.stringify(bodyRead));
      assert.ok(bodyRead.error?.startsWith(SPEND_LIMIT_REFUSAL), JSON.stringify(bodyRead));
      if (code) assert.equal(bodyRead.code, code, JSON.stringify(bodyRead));
      return { status: response.status, ...bodyRead };
    };

    const firstMessage = await turn(primary, turns[0]!);
    const nextMessage = await turn(primary, turns[1]!);
    await turn(primary, turns[2]!);
    assert.deepEqual(await foldRecords(primary), []); requireCalls(0);
    const beforeCap = await ledgerOf(3);
    assert.deepEqual(beforeCap.map(row => row.costUsd), [ownerCost, ownerCost, ownerCost]);
    stages.push({ stage: "three exchanges qualify for idle compaction below the cap", budget: await budget(0.009, cap, false), calls: calls.length });
    assert.equal((await api("/api/config", json({ budgets: { monthlyUsd: 0.009 } }, "PUT"))).status, 200);
    const closedCap = await budget(0.009, 0.009, true);
    assert.deepEqual(await foldRecords(primary), []); requireCalls(0);
    stages.push({ stage: "cap closes before the pending timer fires", budget: closedCap, calls: calls.length });
    const excerpt = await until(async () => {
      requireCalls(0);
      const messages = await foldRecords(primary); lastObservation = { stage: "pending idle compaction", records: messages, tail: first.tail(1_500) };
      return logContains(first, `warm summary ${primary.threadId}: summarized`) ? messages[0] : undefined;
    }, "a due idle fold without a helper charge");
    assert.ok(excerpt.compaction); assert.equal(excerpt.compaction.by, "harness"); assert.ok(excerpt.compaction.summary.startsWith(EXCERPT_SUMMARY_HEADER));
    assert.equal(excerpt.compaction.tokensBefore, 7);
    assert.equal(excerpt.compaction.firstKeptId, nextMessage.id); assert.ok(excerpt.compaction.summary.includes(turns[0]!));
    assert.ok(!excerpt.compaction.summary.includes(turns[1]!) && !excerpt.compaction.summary.includes(turns[2]!));
    requireCalls(0); assert.deepEqual(await ledgerOf(3), beforeCap);
    const manual = await refuse(`/api/bots/${primary.id}/compact`, { threadId: primary.threadId });
    const chat = await refuse(`/api/bots/${primary.id}/messages`, { threadId: primary.threadId, text: `Refuse fixture ${marker}/blocked.` }, "spend_cap");
    assert.deepEqual((await foldRecords(primary)).map(record => record.id), [excerpt.id]); assert.equal((await readOwnerTurns()).length, 3);
    stages.push({ stage: "previously scheduled fold keeps excerpts at the cap without provider usage", budget: await budget(0.009, 0.009, true), calls: calls.length,
      fold: excerpt.compaction, manual, chat });

    await stop(first);
    const second = await start();
    assert.deepEqual((await foldRecords(primary))[0], excerpt); assert.deepEqual(await ledgerOf(3), beforeCap);
    const restartManual = await refuse(`/api/bots/${primary.id}/compact`, { threadId: primary.threadId });
    stages.push({ stage: "restart preserves the cap, the fold and the original ledger", budget: await budget(0.009, 0.009, true), manual: restartManual, calls: calls.length });
    assert.equal((await api("/api/config", json({ budgets: { monthlyUsd: raisedCap } }, "PUT"))).status, 200);
    await turn(primary, turns[4]!);
    const replay = (await readOwnerTurns())[3]?.inputs.join("\n") ?? "";
    assertOrderedParts(replay, ["Earlier conversation summary", EXCERPT_SUMMARY_HEADER, turns[0]!, turns[1]!, turns[2]!, turns[4]!]);
    assert.ok(!replay.includes(`${marker}/blocked`));
    const primaryReadback = await transcript(primary);
    assert.ok(primaryReadback.some(message => message.id === firstMessage.id && message.text === turns[0]));
    stages.push({ stage: "restart keeps excerpts and a raised limit lets the next turn replay them", budget: await budget(0.012, raisedCap, false), calls: calls.length,
      replaySha256: hash(replay), excerptId: excerpt.id, retainedTranscript: true });

    for (const text of turns.slice(0, 3)) await turn(side, text);
    assert.deepEqual(await foldRecords(side), []); requireCalls(0);
    expectedHelper = true;
    await turn(side, turns[3]!);
    const records = await foldRecords(side); assert.equal(records.length, 1);
    const modelFold = records[0]!.compaction; assert.ok(modelFold && modelFold.by === "harness");
    assert.ok(modelFold.summary.startsWith(`Model-written historical summary (may be incomplete):\n${modelSummary}`));
    assert.equal(modelFold.tokensBefore, 7);
    assert.ok(!modelFold.summary.includes(turns[3]!)); requireCalls(1);
    const ownerTurns = await readOwnerTurns(); assert.equal(ownerTurns.length, 8);
    const nextPrompt = ownerTurns[7]!.inputs.join("\n");
    assertOrderedParts(nextPrompt, [modelSummary, turns[1]!, turns[2]!, turns[3]!]);
    const ledger = await ledgerOf(9); assert.deepEqual(ledger.slice(0, 3), beforeCap);
    assert.deepEqual(ledger.map(row => row.trigger.kind), ["owner", "owner", "owner", "owner", "owner", "owner", "owner", "helper", "owner"]);
    for (const row of ledger) {
      if (row.trigger.kind === "helper") {
        assert.equal(row.botId, side.id); assert.match(row.threadId, /^compaction-/);
        assert.deepEqual(row.trigger, { kind: "helper", botId: side.id, job: "compaction" });
        assert.deepEqual([row.instanceId, row.driverKind, row.model, row.costUsd, row.costSource, row.input, row.output, row.cachedInput],
          ["one-off-helper", "openai-compat", helperModel, helperCost, "reported", 30, 5, 2]);
      } else {
        const bot = row.botId === primary.id ? primary : side;
        assert.equal(row.botId, bot.id); assert.equal(row.threadId, bot.threadId);
        assert.deepEqual([row.instanceId, row.driverKind, row.model, row.costUsd, row.costSource, row.input, row.output],
          ["codex-owner", "codex", ownerModel, ownerCost, "estimated", 7, 3]);
      }
    }
    stages.push({ stage: "automatic turn-time compaction calls the helper below cap and replays the resulting summary", budget: await budget(0.034, raisedCap, false),
      calls: calls.length, fold: modelFold, replaySha256: hash(nextPrompt) });
    await stop(second); requireCalls(1); assert.deepEqual(await readRows(ledgerPath), ledger);
    const after = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" }); assert.deepEqual(after, artifact);
    outcome = { candidate: { directory: candidate, treeSha256, runtimeSha256, afterTreeSha256: after.treeSha256, filesUnchanged: true },
      source: { testSha256: hash(await readFile(new URL(import.meta.url))), ownerWrapperSha256: hash(ownerSource), fakeSha256: hash(fake) },
      primary, side, ledger, ownerTurns: ownerTurns.length };
  } catch (error) { failure = error; }

  for (const child of owned) {
    try { await stop(child); }
    catch (error) { cleanupErrors.push(`Runtime ${child.receipt.pid}: ${processError(error).message}`); }
    try { await writeFile(join(evidence, `runtime-${child.receipt.pid}.log`), child.output(), { mode: 0o600 }); }
    catch (error) { failure ??= error; }
  }
  provider.closeAllConnections();
  if (provider.listening) await new Promise<void>(yes => provider.close(error => { if (error) cleanupErrors.push(processError(error).message); yes(); }));
  try {
    ownerSpawns = await readRows<OwnerSpawn>(pidPath);
    if (!failure) { assert.ok(ownerSpawns.some(event => event.operation === "app-server")); assert.ok(!ownerSpawns.some(event => event.operation === "exec")); }
    for (const { pid } of ownerSpawns) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } catch (error) { cleanupErrors.push(`Codex processes: ${processError(error).message}`); }
  for (const ownedPort of [port, port + 1, ...(providerPort ? [providerPort] : [])]) {
    try { await assertClosedPort(ownedPort); closedPorts.push(ownedPort); }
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
  const report = { ...outcome, status: !failure && dataRemoved && !cleanupErrors.length ? "passed" : "failed", fixtureRoot: data, origin, calls, stages,
    ownerSpawns, closedPorts, dataRemoved, cleanupErrors, lastObservation, processes: owned.map(child => child.receipt),
    time: { startedAt, finishedAt: new Date().toISOString(), node: process.version }, failure: failure ? processError(failure) : null };
  await writeFile(join(evidence, "report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(JSON.stringify({ evidence, status: report.status, treeSha256, calls: calls.length, dataRemoved, cleanupErrors }));
  if (failure) throw failure;
  assert.equal(report.status, "passed");
});
