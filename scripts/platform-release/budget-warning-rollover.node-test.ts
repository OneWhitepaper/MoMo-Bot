import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runControlOmb, verificationServerEnvironment } from "../control-omb.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { openSse, type SseRecorder } from "../../server/testing/sse.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { processError, startNpmFixtureProcess } from "./npm-runtime-process.ts";

const model = "momo-warning-rollover-fixture-model";
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const monthBefore = "2026-09", monthAfter = "2026-10";
const clockBefore = "2026-09-30T12:00:00.000Z", clockAfter = "2026-10-01T00:00:01.000Z";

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

test("npm candidate warns once per UTC month across restarts and warns again after rollover", { timeout: 150_000 }, async t => {
  const hostStartedAt = new Date().toISOString();
  const input = process.env.MOMO_VERIFY_WARNING_CANDIDATE;
  const expectedTree = process.env.MOMO_VERIFY_WARNING_EXPECTED_TREE_SHA256;
  const expectedEntry = process.env.MOMO_VERIFY_WARNING_EXPECTED_ENTRY_SHA256;
  assert.ok(input && isAbsolute(input) && resolve(input) === input, "An explicit absolute private npm candidate is required");
  assert.match(expectedTree ?? "", /^[a-f0-9]{64}$/u);
  assert.match(expectedEntry ?? "", /^[a-f0-9]{64}$/u);
  const candidate = input, entry = join(candidate, "dist-server/index.js");
  const inventory = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
  assert.equal(inventory.treeSha256, expectedTree);
  assert.equal(inventory.files.find(file => file.path === "dist-server/index.js")?.sha256, expectedEntry);
  const data = await mkdtemp(join(tmpdir(), "momo-warning-fixture-"));
  const evidence = await mkdtemp(join(tmpdir(), "momo-warning-evidence-"));
  const owner = randomUUID(), ownerPath = join(data, ".momo-warning-owner");
  await writeFile(ownerPath, owner, { mode: 0o600, flag: "wx" });
  const identity = await lstat(data, { bigint: true });
  const clockFile = join(data, "clock-ms"), preload = join(data, "clock-preload.mjs");
  const clockSource = `import { readFileSync } from 'node:fs';
const original = globalThis.Date;
const file = process.env.MOMO_VERIFY_BUDGET_CLOCK_FILE;
if (!file) throw new Error('Missing fixture clock');
const read = () => { const anchor = JSON.parse(readFileSync(file, 'utf8')); if (!Number.isSafeInteger(anchor.fixture) || !Number.isSafeInteger(anchor.host)) throw new Error('Invalid fixture clock'); const value = anchor.fixture + original.now() - anchor.host; if (!Number.isFinite(new original(value).getTime())) throw new Error('Invalid fixture clock'); return value; };
const now = () => read();
globalThis.Date = new Proxy(original, {
  construct(target, args, next) { return Reflect.construct(target, args.length ? args : [read()], next); },
  apply() { return new original(read()).toString(); },
  get(target, key, receiver) { return key === 'now' ? now : Reflect.get(target, key, receiver); },
});
`;
  await writeFile(preload, clockSource, { mode: 0o600, flag: "wx" });
  async function setClock(value: string) {
    const pending = join(data, `clock-${randomUUID()}`);
    await writeFile(pending, JSON.stringify({ fixture: Date.parse(value), host: Date.now() }), { mode: 0o600, flag: "wx" });
    await rename(pending, clockFile);
  }
  await setClock(clockBefore);
  const key = `fixture-${randomUUID()}`, marker = randomUUID();
  const amounts = [0.6, 0.1, 0.05, 0.3, 0.3, 0.1, 0.05];
  const calls: number[] = [], unexpected: Array<Record<string, unknown>> = [], snapshots: unknown[] = [], streams: SseRecorder[] = [];
  const owned: Array<ReturnType<typeof startNpmFixtureProcess>> = [];
  let active: ReturnType<typeof startNpmFixtureProcess> | undefined;
  let result: Record<string, unknown> = {}, failure: unknown, providerPort: number | undefined, lastObservation: unknown;
  const cleanupErrors: string[] = [];
  const provider = createServer(async (req, res) => {
    try {
      if (req.url === "/v1/models" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] })); return;
      }
      if (req.url !== "/v1/chat/completions" || req.method !== "POST") { res.writeHead(404).end(); return; }
      let body = "";
      for await (const bytes of req) { body += bytes; if (body.length > 2_000_000) throw new Error("Oversized fixture request"); }
      const { messages, model: named, stream } = JSON.parse(body);
      const content = JSON.stringify(messages?.findLast((message: { role: string }) => message.role === "user")?.content) ?? "";
      const turn = amounts.map((_, index) => index + 1).find(id => content.includes(`${marker}/${id}`));
      if (req.headers.authorization !== `Bearer ${key}` || named !== model || !turn || calls.includes(turn)) {
        unexpected.push({ kind: "unexpected model request", turn, named, authorized: req.headers.authorization === `Bearer ${key}`, seen: [...calls],
          matchedMarkers: amounts.map((_, index) => index + 1).filter(id => content.includes(`${marker}/${id}`)), roles: messages?.map((message: { role: string }) => message.role), stream,
          syntheticPromptPrefix: content.slice(0, 500).replaceAll(marker, "<fixture-marker>") });
        res.writeHead(400).end(); return;
      }
      calls.push(turn);
      const delta = { choices: [{ index: 0, delta: { content: `Warning fixture receipt ${turn}.` }, finish_reason: "stop" }] };
      const usage = { choices: [], usage: { prompt_tokens: 1_000, completion_tokens: 100, cost: amounts[turn - 1] } };
      res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(delta)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`);
    } catch { unexpected.push({ kind: "invalid fixture request" }); res.writeHead(400).end(); }
  });
  const port = await freePortBlock([0, 1]), origin = `http://127.0.0.1:${port}`;
  const api = (path: string, init: RequestInit = {}) => fetch(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(3_000) });
  const readJson = async (path: string) => { const response = await api(path); assert.equal(response.status, 200); return response.json(); };
  const budget = async () => (await readJson("/api/usage")).budget;
  const spendNotices = async () => (await readJson("/api/notifications")).notifications.filter((notice: { kind: string }) => notice.kind === "spend");
  async function stop() {
    for (const stream of streams.splice(0)) stream.close();
    if (!active) return;
    await active.finish(10_000); active.checkCapture();
    assert.ok(active.receipt.exitObserved && active.receipt.closed && !active.receipt.timedOut && !active.receipt.forcedPipeClose, "Runtime shutdown was not fully observed");
    assert.ok(active.receipt.pid && (active.receipt.code === 0 || active.receipt.signal === "SIGTERM"));
    assert.throws(() => process.kill(active!.receipt.pid!, 0), { code: "ESRCH" });
    active = undefined;
  }
  try {
    await mkdir(join(data, "tmp"));
    await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", features: { smartSetupChoices: false, autoRecall: false },
      budgets: { monthlyUsd: 1, warnAtPercent: 50 },
      instances: { warning: { driver: "openai-compat", displayName: "Synthetic monthly warning provider", config: { url: "pending", key, model, tools: false } } } }), { mode: 0o600 });
    await new Promise<void>((yes, no) => provider.once("error", no).listen(0, "127.0.0.1", yes));
    const address = provider.address(); assert.ok(address && typeof address !== "string"); providerPort = address.port;
    const config = JSON.parse(await readFile(join(data, "config.json"), "utf8")); config.instances.warning.config.url = `http://127.0.0.1:${providerPort}/v1`;
    await writeFile(join(data, "config.json"), JSON.stringify(config), { mode: 0o600 });
    const env = { ...verificationServerEnvironment({}, data, port), MOMO_PUBLIC_ORIGIN: origin,
      OMB_ENTERPRISE_DIR: join(data, "absent-extensions"), MOMO_VERIFY_BUDGET_CLOCK_FILE: clockFile };
    async function start() {
      assert.equal(active, undefined);
      active = startNpmFixtureProcess(process.execPath, ["--import", preload, entry], data, env); owned.push(active);
      await until(async () => {
        assert.ok(!active!.receipt.exitObserved, active!.tail(1_000));
        const response = await api("/api/health").catch(() => undefined); if (!response?.ok) return;
        const health = await response.json(); assert.equal(health.app, "openmausbot"); assert.equal(health.pid, active!.receipt.pid); return true;
      }, "owned candidate listener");
      assert.equal((await readJson("/api/capabilities")).mode, "selfHosted");
      const stream = await openSse(`${origin}/api/events`); streams.push(stream); return stream;
    }
    let events = await start();
    const created = await api("/api/bots", json({ name: "Monthly warning fixture" })); assert.equal(created.status, 201);
    const { bot } = await created.json() as { bot: { id: string; threadId: string } };
    const patched = await api(`/api/bots/${bot.id}`, json({ memoryUpkeep: false }, "PATCH")); assert.equal(patched.status, 200);
    assert.equal((await patched.json()).bot.memoryUpkeep, false);
    assert.equal((await api(`/api/bots/${bot.id}/tasks/${bot.threadId}`, json({ title: "Monthly warning fixture" }, "PATCH"))).status, 200);
    await runControlOmb(["set-model", "--bot", bot.id, "--instance", "warning", "--model", model, "--url", origin]);
    const warningFrames = (stream: SseRecorder) => stream.frames.filter(frame => frame.kind === "notify" && frame.notification?.kind === "spend");
    const turn = async (id: number, month: string, expectedSpend: number, expectedNotices: number) => {
      assert.equal((await api(`/api/bots/${bot.id}/messages`, json({ text: `Return receipt ${marker}/${id}.` }))).status, 202);
      await until(async () => {
        assert.deepEqual(unexpected, []);
        const page = await readJson(`/api/threads/${bot.threadId}/messages?limit=30`);
        const state = await budget();
        const replyFound = page.messages.some((message: { role: string; kind: string; text: string }) => message.role === "bot" && message.kind === "text" && message.text === `Warning fixture receipt ${id}.`);
        lastObservation = { turn: id, replyFound, budget: state };
        if (!replyFound) return;
        if (state.month !== month || Math.abs(state.spentUsd - expectedSpend) > 1e-9) return;
        return state;
      }, `turn ${id} receipt and monthly budget`);
      const state = await budget(), notices = await spendNotices();
      assert.equal(state.monthlyUsd, 1); assert.equal(state.warnAtPercent, 50); assert.equal(state.exceeded, false); assert.equal(notices.length, expectedNotices);
      snapshots.push({ turn: id, budget: state, notices });
    };
    const initial = await budget(); assert.equal(initial.month, monthBefore); assert.equal(initial.spentUsd, 0); assert.equal(initial.warn, false);
    assert.equal((await spendNotices()).length, 0);
    await turn(1, monthBefore, 0.6, 1);
    const first = await events.until(frame => frame.kind === "notify" && frame.notification?.kind === "spend");
    assert.equal(first.notification.title, "Spend is at 60% of the monthly limit"); assert.ok(first.notification.body.includes(`$0.60 of $1.00 spent this month (${monthBefore})`));
    assert.equal(first.notification.botId, bot.id); assert.equal(first.notification.threadId, bot.threadId);
    const firstMarks = await readFile(join(data, "usage/alerts.json"));
    assert.deepEqual(JSON.parse(firstMarks.toString()), { month: monthBefore, monthlyUsd: 1, warn: true });
    await turn(2, monthBefore, 0.7, 1); assert.equal(warningFrames(events).length, 1);
    await stop(); events = await start();
    assert.deepEqual(await readFile(join(data, "usage/alerts.json")), firstMarks); assert.equal((await spendNotices()).length, 1);
    await turn(3, monthBefore, 0.75, 1); assert.deepEqual(await readFile(join(data, "usage/alerts.json")), firstMarks);
    assert.equal(warningFrames(events).length, 0);
    await setClock(clockAfter);
    const reset = await budget();
    assert.equal(reset.month, monthAfter); assert.equal(reset.spentUsd, 0); assert.equal(reset.percent, 0); assert.equal(reset.warn, false); assert.equal(reset.exceeded, false);
    snapshots.push({ rollover: { from: clockBefore, to: clockAfter }, budget: reset, notices: await spendNotices() });
    await turn(4, monthAfter, 0.3, 1); assert.equal(warningFrames(events).length, 0);
    await turn(5, monthAfter, 0.6, 2);
    const next = await events.until(frame => frame.kind === "notify" && frame.notification?.kind === "spend");
    assert.equal(next.notification.title, "Spend is at 60% of the monthly limit"); assert.ok(next.notification.body.includes(`$0.60 of $1.00 spent this month (${monthAfter})`));
    const nextMarks = await readFile(join(data, "usage/alerts.json"));
    assert.deepEqual(JSON.parse(nextMarks.toString()), { month: monthAfter, monthlyUsd: 1, warn: true });
    await turn(6, monthAfter, 0.7, 2); assert.equal(warningFrames(events).length, 1);
    await stop(); events = await start();
    assert.deepEqual(await readFile(join(data, "usage/alerts.json")), nextMarks);
    await turn(7, monthAfter, 0.75, 2); assert.equal(warningFrames(events).length, 0);
    const ledger: Record<string, unknown> = {};
    for (const [month, expectedCount] of [[monthBefore, 3], [monthAfter, 4]] as const) {
      const rows = (await readFile(join(data, "usage", `${month}.jsonl`), "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
      assert.equal(rows.length, expectedCount); assert.ok(rows.every(row => row.at.startsWith(month) && row.costSource === "reported" && row.driverKind === "openai-compat"));
      assert.ok(Math.abs(rows.reduce((sum, row) => sum + row.costUsd, 0) - 0.75) < 1e-9); ledger[month] = rows;
    }
    assert.deepEqual(calls, [1, 2, 3, 4, 5, 6, 7]);
    const finalNotifications = await spendNotices();
    await stop();
    const afterInventory = await inspectRuntimeArtifact({ directory: candidate, kind: "npm" });
    assert.equal(afterInventory.treeSha256, inventory.treeSha256);
    assert.deepEqual(afterInventory.files, inventory.files);
    result = { status: "passed", origin, providerPort, model, calls, initial, reset, finalNotifications,
      snapshots, ledger, firstMarks: JSON.parse(firstMarks.toString()), nextMarks: JSON.parse(nextMarks.toString()),
      clock: { implementation: "Node --import process-local Date proxy with a historical anchor and real elapsed time", before: clockBefore, after: clockAfter, preloadSha256: hash(clockSource), hostClockModified: false },
      candidate: { directory: candidate, treeSha256: inventory.treeSha256, afterTreeSha256: afterInventory.treeSha256, runtimeSha256: expectedEntry, filesUnchanged: true },
      fixtureSettings: { memoryUpkeep: false },
      limitations: ["Synthetic loopback model and process-local test clock only", "Memory upkeep disabled on the synthetic bot to scope the seven calls", "No wall-clock month wait or system time change", "No payment, authentication, hosted mode, desktop or H5 qualification", "No warning-write fault injection"] };
    await writeFile(join(evidence, "candidate-inventory.json"), JSON.stringify(inventory, null, 2) + "\n", { mode: 0o600 });
    await writeFile(join(evidence, "clock-preload.mjs"), clockSource, { mode: 0o600 });
  } catch (error) {
    failure = error;
    const rows = await readFile(join(data, "usage", `${monthBefore}.jsonl`), "utf8").then(text => text.trimEnd().split("\n").map(line => JSON.parse(line))).catch(() => []);
    result = { lastObservation, failedMonthRows: rows };
  }
  for (const stream of streams.splice(0)) stream.close();
  provider.closeAllConnections();
  if (provider.listening) await new Promise<void>(yes => provider.close(error => { if (error) cleanupErrors.push(`Provider close: ${processError(error).message}`); yes(); }));
  for (const [index, child] of owned.entries()) {
    try { await child.finish(10_000); child.checkCapture(); assert.ok(child.receipt.exitObserved && child.receipt.closed && !child.receipt.timedOut && !child.receipt.forcedPipeClose); if (child.receipt.pid) assert.throws(() => process.kill(child.receipt.pid!, 0), { code: "ESRCH" }); }
    catch (error) { cleanupErrors.push(`Process ${index}: ${processError(error).message}`); }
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
  result = { ...result, status: !failure && dataRemoved && !cleanupErrors.length ? "passed" : "failed", evidence, fixtureRoot: data, dataRemoved, cleanupErrors, ports, calls, snapshots, unexpected,
    processes: owned.map(child => child.receipt), hostClock: { startedAt: hostStartedAt, finishedAt: new Date().toISOString() }, node: process.version, failure: failure ? processError(failure) : null };
  await writeFile(join(evidence, "report.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
  t.diagnostic(JSON.stringify({ evidence, status: result.status, tree: inventory.treeSha256, calls, dataRemoved, cleanupErrors }));
  if (failure) throw failure;
  assert.equal(result.status, "passed");
});
