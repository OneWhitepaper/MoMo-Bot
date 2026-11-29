import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { WireMessage } from "../../shared/wire.ts";
import { RETRY_AFTER_MS, SETTLE_DELAY_MS, SKILL_REVIEW_MARKER } from "../../server/skill-review.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import type { UsageRow } from "../../server/usage-ledger.ts";
import { runControlOmb, verificationServerEnvironment } from "../control-omb.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { processError, startNpmFixtureProcess } from "./npm-runtime-process.ts";

const ownerModel = "synthetic/review-owner";
const helperModel = "momo-skill-review-helper";
const botName = "Synthetic skill reviewer";
const startingCap = 0.022, raisedCap = 0.04;
const helperCost = 0.01, ownerCost = 0.003;
const fixtureMonth = "2026-11", fixtureEpoch = Date.parse(`${fixtureMonth}-15T12:00:00Z`);
const initialSkill = "fixture-weekly-review", resumedSkill = "fixture-follow-up-review";
const hash = (input: Buffer | string) => createHash("sha256").update(input).digest("hex");
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const readRows = async <T,>(path: string): Promise<T[]> => (await readFile(path, "utf8")).trimEnd().split("\n").filter(Boolean).map(line => JSON.parse(line));

type Bot = { id: string; threadId: string };
type Counter = { botId: string; threadId: string; steps: number; at: number; failures?: number; failedAt?: number };
type Budget = { month: string; spentUsd: number; monthlyUsd: number; exceeded: boolean };
type OwnerSpawn = { pid: number; kind: "version" | "catalog" | "turn" };
type HelperCall = { skill?: string; turn?: number; model?: string; stream?: boolean; roles?: string[]; toolsPresent?: boolean; promptSha256?: string; accepted: boolean; error?: ReturnType<typeof processError> };

function skillMd(name: string) {
  return `---\nname: ${name}\ndescription: Checks a synthetic weekly status report.\n---\n\n# Fixture review\n\n## When to Use\n- Review the synthetic weekly report.\n\n## Procedure\n1. Read the fixture notes.\n2. Keep the report to five bullets.\n\n## Verification\n- Check the bullet count.\n`;
}

async function until<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 15_000;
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

test("packaged automatic skill review bills its separate helper and refuses it at the spend cap", { timeout: 120_000 }, async t => {
  const startedAt = new Date().toISOString();
  const candidate = process.env.MOMO_VERIFY_SKILL_REVIEW_CANDIDATE;
  const treeSha256 = process.env.MOMO_VERIFY_SKILL_REVIEW_EXPECTED_TREE_SHA256;
  const runtimeSha256 = process.env.MOMO_VERIFY_SKILL_REVIEW_EXPECTED_ENTRY_SHA256;
  assert.ok(candidate && isAbsolute(candidate) && resolve(candidate) === candidate, "An explicit absolute private npm candidate is required");
  assert.match(treeSha256 ?? "", /^[a-f0-9]{64}$/u);
  assert.match(runtimeSha256 ?? "", /^[a-f0-9]{64}$/u);
  const entry = join(candidate, "dist-server/index.js");
  const artifact = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
  assert.equal(artifact.treeSha256, treeSha256);
  assert.equal(artifact.files.find(file => file.path === "dist-server/index.js")?.sha256, runtimeSha256);

  const port = await freePortBlock([0, 1]), origin = `http://127.0.0.1:${port}`;
  const data = await realpath(await mkdtemp(join(tmpdir(), "momo-skill-review-fixture-")));
  const identity = await lstat(data, { bigint: true });
  const evidence = await realpath(await mkdtemp(join(tmpdir(), "momo-skill-review-evidence-")));
  const marker = randomUUID(), ownerPath = join(data, ".fixture-owner"), key = `fixture-${randomUUID()}`;
  const ownerCli = join(data, "pi", "pi.mjs"), ownerPidPath = join(data, "pi-pids.jsonl"), ownerDump = join(data, "pi-rpc.jsonl");
  const clock = join(data, "clock-offset"), preload = join(data, "clock.mjs");
  const ownerSource = `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const kind = args.includes('--version') ? 'version' : args.includes('--no-session') ? 'catalog' : 'turn';
appendFileSync(${JSON.stringify(ownerPidPath)}, JSON.stringify({ pid: process.pid, kind }) + '\\n', { mode: 0o600 });
await import('./fake-pi-cli.ts');
`;
  const clockSource = `import { readFileSync } from 'node:fs';
const NativeDate = globalThis.Date;
const now = () => {
  const offset = Number(readFileSync(${JSON.stringify(clock)}, 'utf8'));
  if (!Number.isSafeInteger(offset)) throw new Error('Invalid fixture clock offset');
  return NativeDate.now() + offset;
};
globalThis.Date = new Proxy(NativeDate, {
  construct(target, args, next) { return Reflect.construct(target, args.length ? args : [now()], next); },
  apply() { return new NativeDate(now()).toString(); },
  get(target, property, receiver) { return property === 'now' ? now : Reflect.get(target, property, receiver); },
});
`;
  const setClock = async (offset: number) => {
    const staged = `${clock}.next`;
    await writeFile(staged, String(fixtureEpoch - Date.now() + offset), { mode: 0o600, flag: "wx" });
    await rename(staged, clock);
  };
  const texts = Array.from({ length: 6 }, (_, i) => `Check the synthetic weekly report against its notes. Fixture ${marker}/${i + 1}.`);
  const calls: HelperCall[] = [], snapshots: Array<Record<string, unknown>> = [];
  const owned: Array<ReturnType<typeof startNpmFixtureProcess>> = [];
  const cleanupErrors: string[] = [], closedPorts: number[] = [];
  let plan: { skill: string; turn: number } | undefined;
  let providerPort: number | undefined, failure: unknown;
  let ownerSpawns: OwnerSpawn[] = [], completed: Record<string, unknown> = {}, dataRemoved = false;

  const provider = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/api/version") { res.writeHead(404).end(); return; }
    if (req.method === "GET" && req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: helperModel }] })); return; }
    try {
      assert.equal(req.method, "POST"); assert.equal(req.url, "/v1/chat/completions");
      let body = "";
      for await (const bytes of req) { body += bytes; if (body.length > 256_000) throw new Error("Oversized fixture request"); }
      const request = JSON.parse(body) as { model?: string; stream?: boolean; tools?: unknown; messages?: Array<{ role: string; content?: string }> };
      const prompt = request.messages?.[0]?.content ?? "", roles = request.messages?.map(message => message.role);
      const task = plan;
      const accepted = Boolean(task && prompt.startsWith(SKILL_REVIEW_MARKER) && prompt.includes(`Person: ${texts[task.turn - 1]}`)
        && prompt.includes("[tool] bash") && prompt.includes(`${botName}: after`) && !prompt.includes(`${marker}/refused`)
        && req.headers.authorization === `Bearer ${key}` && request.model === helperModel && request.stream === false
        && request.tools === undefined && roles?.length === 1 && roles[0] === "user");
      calls.push({ skill: task?.skill, turn: task?.turn, model: request.model, stream: request.stream, roles,
        toolsPresent: request.tools !== undefined, promptSha256: hash(prompt), accepted });
      if (!accepted || !task) { res.writeHead(400).end("Unexpected skill-review request"); return; }
      plan = undefined;
      const content = JSON.stringify({ changes: [{ action: "create", skill_md: skillMd(task.skill), gist: "Keep the synthetic report to five bullets." }] });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ model: helperModel,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 30, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 }, cost: helperCost } }));
    } catch (error) { calls.push({ accepted: false, error: processError(error) }); res.writeHead(400).end(); }
  });
  const api = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(4_000) });
  async function readJson<T>(path: string): Promise<T> {
    const response = await api(path); assert.equal(response.status, 200, path); return response.json();
  }
  const cli = (args: string[]) => runControlOmb([...args, "--url", origin], { env: {} });
  const callCount = (count: number) => { assert.equal(calls.length, count); assert.ok(calls.every(call => call.accepted)); assert.equal(plan, undefined); };
  async function stop(child: (typeof owned)[number]) {
    await child.finish(10_000); child.checkCapture();
    assert.ok(child.receipt.pid && child.receipt.exitObserved && child.receipt.closed && !child.receipt.timedOut && !child.receipt.forcedPipeClose);
    assert.ok(child.receipt.code === 0 || child.receipt.signal === "SIGTERM");
    assert.throws(() => process.kill(child.receipt.pid!, 0), { code: "ESRCH" });
  }

  try {
    await writeFile(ownerPath, marker, { mode: 0o600, flag: "wx" });
    await Promise.all([mkdir(join(data, "tmp")), mkdir(join(data, "pi"))]);
    await writeFile(ownerCli, ownerSource, { mode: 0o700, flag: "wx" });
    await writeFile(preload, clockSource, { mode: 0o600, flag: "wx" });
    await setClock(0);
    const fakeSources = await Promise.all(["fake-pi-cli.ts", "stream-script.ts"].map(async name => {
      const bytes = await readFile(new URL(`../../server/testing/${name}`, import.meta.url));
      await writeFile(join(data, "pi", name), bytes, { mode: 0o600, flag: "wx" });
      return { name, sha256: hash(bytes) };
    }));
    await new Promise<void>((yes, no) => provider.once("error", no).listen(0, "127.0.0.1", yes));
    const address = provider.address(); assert.ok(address && typeof address !== "string"); providerPort = address.port;
    await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", features: { smartSetupChoices: false, autoRecall: false, skillReview: true, skillReviewSteps: 3 },
      context: { autoCompact: false }, budgets: { monthlyUsd: startingCap },
      billing: { currency: "USD", prices: { [ownerModel]: { inputPerMillion: 0, outputPerMillion: 1_000 } } },
      helper: { instanceId: "one-off-helper", model: helperModel }, defaultModelSelection: { instanceId: "pi-owner", model: ownerModel },
      instances: { "pi-owner": { driver: "piAgent", displayName: "Synthetic Pi", config: { cli: ownerCli, fullAuto: false } },
        "one-off-helper": { driver: "openai-compat", displayName: "Synthetic review helper", config: { url: `http://127.0.0.1:${providerPort}/v1`, key, model: "unused-helper-default", tools: false } } } }), { mode: 0o600 });
    const env = { ...verificationServerEnvironment({}, data, port), MOMO_PUBLIC_ORIGIN: origin, VITEST: "true", OPENMAUSBOT_PROBE_LOCAL_INJECT: "0",
      OMB_ENTERPRISE_DIR: join(data, "absent-extensions"), FAKE_PI_MODE: "interleave", FAKE_PI_MODELS: ownerModel,
      FAKE_PI_DUMP: ownerDump, FAKE_PI_PERSIST_SESSION: "1" };
    async function start() {
      const child = startNpmFixtureProcess(process.execPath, ["--import", preload, entry], data, env); owned.push(child);
      await until(async () => {
        assert.ok(!child.receipt.exitObserved, child.tail(1_000));
        const response = await api("/api/health").catch(() => undefined); if (!response?.ok) return;
        const health = await response.json(); assert.equal(health.app, "openmausbot"); assert.equal(health.pid, child.receipt.pid); return true;
      }, "owned candidate listener");
      assert.equal((await readJson<{ mode: string }>("/api/capabilities")).mode, "selfHosted");
      return child;
    }
    const first = await start();
    const { instances } = await readJson<{ instances: Array<{ instanceId: string; capabilities: { agentsMcp: boolean; backgroundText: boolean } }> }>("/api/instances");
    const owner = instances.find(instance => instance.instanceId === "pi-owner");
    const helper = instances.find(instance => instance.instanceId === "one-off-helper");
    assert.equal(owner?.capabilities.agentsMcp, true); assert.equal(owner?.capabilities.backgroundText, false); assert.equal(helper?.capabilities.backgroundText, true);
    const created = await api("/api/bots", json({ name: botName })); assert.equal(created.status, 201);
    const { bot } = await created.json() as { bot: Bot };
    const botPath = `/api/bots/${bot.id}`, threadPath = `/api/threads/${bot.threadId}`;
    const patched = await api(botPath, json({ memoryUpkeep: false, helperModel: true }, "PATCH")); assert.equal(patched.status, 200);
    const flags = (await patched.json()).bot; assert.equal(flags.memoryUpkeep, false); assert.equal(flags.helperModel, true);
    assert.equal((await api(`${botPath}/tasks/${bot.threadId}`, json({ title: "Budget fixture review" }, "PATCH"))).status, 200);
    await cli(["set-model", "--bot", bot.id, "--instance", "pi-owner", "--model", ownerModel]);
    const rawRows = () => readRows<UsageRow>(join(data, "usage", `${fixtureMonth}.jsonl`));
    const rows = (n: number) => until(async () => {
      const value = await rawRows().catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return []; });
      assert.ok(value.length <= n, JSON.stringify(value));
      return value.length === n ? value : undefined;
    }, `${n} usage rows`);
    const budget = async (spentUsd: number, monthlyUsd: number, exceeded: boolean) => {
      const { budget: value } = await readJson<{ budget: Budget }>("/api/usage");
      assert.equal(value.month, fixtureMonth); assert.ok(Math.abs(value.spentUsd - spentUsd) < 1e-9); assert.equal(value.monthlyUsd, monthlyUsd); assert.equal(value.exceeded, exceeded);
      return value;
    };
    const counter = async (): Promise<Counter | undefined> => {
      const state = JSON.parse(await readFile(join(data, "skill-review.json"), "utf8")) as { counters: Counter[] };
      assert.equal(state.counters.length, 1);
      const value = state.counters[0]; assert.equal(value?.botId, bot.id); assert.equal(value?.threadId, bot.threadId); return value;
    };
    const counterAt = (steps: number, failures?: number) => until(async () => {
      const value = await counter().catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      return value?.steps === steps && value.failures === failures ? value : undefined;
    }, `review counter with ${steps} steps and ${failures ?? 0} failures`);
    const skills = async () => (await readJson<{ skills: Array<{ name: string; enabled: boolean }> }>(`${botPath}/skills`)).skills;
    const skillNames = async () => (await skills()).map(skill => skill.name).sort();
    const skillText = async (name: string) => (await readJson<{ text: string }>(`${botPath}/skills/${name}`)).text;
    const transcript = async () => (await readJson<{ messages: WireMessage[] }>(`${threadPath}/messages?limit=100`)).messages;
    const turn = async (i: number) => {
      const target = ["--bot", bot.id, "--task", bot.threadId];
      await cli(["send", ...target, "--text", texts[i - 1]!]);
      const settled = await cli(["wait", ...target, "--timeout", "15"]) as { status: string };
      assert.equal(settled.status, "settled");
      const messages = await transcript();
      const userIndex = messages.findIndex(message => message.role === "user" && message.text === texts[i - 1]);
      assert.ok(userIndex >= 0, `User message for fixture turn ${i} is missing`);
      const reply = messages.slice(userIndex + 1).find(message => message.role === "bot" && message.kind === "text" && message.text === "after");
      assert.ok(reply?.turnId, `Pi reply for fixture turn ${i} is missing`);
      assert.equal(messages.filter(message => message.turnId === reply.turnId && message.kind === "activity" && message.tool?.name === "bash").length, 2);
    };
    const skillSaved = async (name: string) => {
      await until(async () => {
        assert.ok(calls.every(call => call.accepted), JSON.stringify(calls));
        return (await skills()).some(skill => skill.name === name && skill.enabled) || undefined;
      }, `applied skill ${name}`);
      assert.equal((await skillText(name)).trim(), skillMd(name).trim());
      assert.ok((await transcript()).some(message => message.card?.autoApplied === true && message.card.answered === "allow" && message.card.skillRequest?.name === name));
    };

    await turn(1);
    const firstCounter = await counterAt(2);
    await delay(SETTLE_DELAY_MS + 500);
    assert.deepEqual(await counter(), firstCounter); callCount(0); assert.deepEqual(await skillNames(), []);
    assert.equal((await rows(1))[0]!.costUsd, ownerCost);
    snapshots.push({ stage: "first turn below the review threshold", counter: firstCounter, budget: await budget(0.003, startingCap, false), calls: calls.length });

    plan = { skill: initialSkill, turn: 2 };
    await turn(2); await skillSaved(initialSkill); callCount(1);
    const firstReview = await counterAt(0), initialText = await skillText(initialSkill), firstLedger = await rows(3);
    snapshots.push({ stage: "threshold admits review and applies one skill", counter: firstReview, budget: await budget(0.016, startingCap, false), calls: calls.length });

    await turn(3); await counterAt(2); callCount(1);
    await turn(4);
    const denied = await counterAt(4, 1);
    assert.ok(denied.failedAt && denied.failedAt >= denied.at);
    assert.match(first.output().toString("utf8"), /skill review: .*the review call failed \(this workspace has reached its monthly spend limit/);
    callCount(1); assert.deepEqual(await skillNames(), [initialSkill]); assert.equal(await skillText(initialSkill), initialText);
    const cappedLedger = await rows(5); assert.deepEqual(cappedLedger.slice(0, 3), firstLedger);
    snapshots.push({ stage: "turn reaches cap and eligible review fails before a helper call", counter: denied, budget: await budget(startingCap, startingCap, true), calls: calls.length });

    await stop(first);
    const restarted = await start();
    const refused = await api(`${botPath}/messages`, json({ text: `Must be refused. Fixture ${marker}/refused.` }));
    assert.equal(refused.status, 409); assert.equal((await refused.json()).code, "spend_cap");
    assert.deepEqual(await counter(), denied); assert.deepEqual(await rows(5), cappedLedger); callCount(1);
    assert.equal(await skillText(initialSkill), initialText);
    snapshots.push({ stage: "restart preserves cap, failed review, and ledger", counter: denied, budget: await budget(startingCap, startingCap, true), calls: calls.length, status: refused.status, code: "spend_cap" });

    assert.equal((await api("/api/config", json({ budgets: { monthlyUsd: raisedCap } }, "PUT"))).status, 200);
    await turn(5);
    const backoff = await counterAt(6, 1);
    assert.equal(backoff.failedAt, denied.failedAt);
    await delay(SETTLE_DELAY_MS + 500);
    assert.deepEqual(await counter(), backoff); callCount(1);
    assert.deepEqual(await skillNames(), [initialSkill]); assert.equal(await skillText(initialSkill), initialText);
    snapshots.push({ stage: "higher cap admits chat while review still backs off", counter: backoff, budget: await budget(0.025, raisedCap, false), calls: calls.length });

    await setClock(RETRY_AFTER_MS + 60_000);
    plan = { skill: resumedSkill, turn: 6 };
    await turn(6); await skillSaved(resumedSkill); callCount(2);
    const recovered = await counterAt(0);
    assert.equal(recovered.failedAt, undefined); assert.deepEqual(await skillNames(), [resumedSkill, initialSkill]);
    assert.equal(await skillText(initialSkill), initialText);
    const ledger = await rows(8); assert.deepEqual(ledger.slice(0, 5), cappedLedger);
    assert.deepEqual(ledger.map(row => row.trigger.kind), ["owner", "owner", "helper", "owner", "owner", "owner", "owner", "helper"]);
    for (const row of ledger) {
      assert.equal(row.botId, bot.id);
      if (row.trigger.kind === "helper") {
        assert.deepEqual(row.trigger, { kind: "helper", botId: bot.id, job: "skill-review" }); assert.match(row.threadId, /^skill-review-/);
        assert.deepEqual([row.instanceId, row.driverKind, row.model, row.costUsd, row.costSource, row.input, row.output, row.cachedInput],
          ["one-off-helper", "openai-compat", helperModel, helperCost, "reported", 30, 5, 2]);
      } else {
        assert.equal(row.threadId, bot.threadId);
        assert.deepEqual([row.instanceId, row.driverKind, row.model, row.costUsd, row.costSource, row.input, row.output],
          ["pi-owner", "piAgent", ownerModel, ownerCost, "estimated", 12, 3]);
      }
    }
    assert.notEqual(ledger[2]!.threadId, ledger[7]!.threadId);
    snapshots.push({ stage: "higher cap admits review once the retry delay passes", counter: recovered, budget: await budget(0.038, raisedCap, false), calls: calls.length });

    await stop(restarted);
    callCount(2); assert.deepEqual(await rawRows(), ledger);
    const prompts = (await readRows<{ prompt?: { message: string } }>(ownerDump)).flatMap(event => event.prompt ? [event.prompt.message] : []);
    assert.equal(prompts.length, texts.length);
    prompts.forEach((prompt, i) => { assert.ok(prompt.includes(texts[i]!)); assert.ok(!prompt.includes(`${marker}/refused`)); });
    const after = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" }); assert.deepEqual(after, artifact);
    completed = { candidate: { directory: candidate, treeSha256, runtimeSha256, afterTreeSha256: after.treeSha256, filesUnchanged: true },
      source: { testSha256: hash(await readFile(new URL(import.meta.url))), ownerWrapperSha256: hash(ownerSource), clockSha256: hash(clockSource), fakeSources },
      bot, ledger, ownerTurns: prompts.length, skillsApplied: [initialSkill, resumedSkill], providerLimitations: "Synthetic Pi CLI and loopback HTTP helper only" };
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
    ownerSpawns = await readRows<OwnerSpawn>(ownerPidPath);
    if (!failure) {
      assert.equal(ownerSpawns.filter(event => event.kind === "turn").length, texts.length);
      assert.ok(ownerSpawns.some(event => event.kind === "version") && ownerSpawns.some(event => event.kind === "catalog"));
    }
    for (const { pid } of ownerSpawns) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !failure) cleanupErrors.push(`Pi processes: ${processError(error).message}`); }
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
  const report = { ...completed, status: !failure && dataRemoved && !cleanupErrors.length ? "passed" : "failed", fixtureRoot: data,
    origin, calls, snapshots, ownerSpawns, closedPorts, dataRemoved, cleanupErrors, processes: owned.map(child => child.receipt),
    time: { startedAt, finishedAt: new Date().toISOString(), node: process.version }, failure: failure ? processError(failure) : null };
  await writeFile(join(evidence, "report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(JSON.stringify({ evidence, status: report.status, treeSha256, calls: calls.length, dataRemoved, cleanupErrors }));
  if (failure) throw failure;
  assert.equal(report.status, "passed");
});
