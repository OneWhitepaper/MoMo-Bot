import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../control-omb.ts";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { openSse } from "../../server/testing/sse.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = fileURLToPath(new URL("./migrate.ts", import.meta.url));
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });

function migratedCopy(directory: string, name: string, month: string) {
  const source = join(directory, `${name}-source`), target = join(directory, `${name}-target`);
  const sourceId = randomUUID(), targetId = randomUUID();
  for (const [path, id] of [[source, sourceId], [target, targetId]]) {
    mkdirSync(path, { mode: 0o700 });
    writeFileSync(join(path, ".momo-migration-root.json"), JSON.stringify({ version: 1, id }), { mode: 0o600 });
  }
  const config = { language: "en", budgets: { monthlyUsd: 1, warnAtPercent: 50 }, billing: { currency: "USD",
    prices: { "claudeAgent/fixture-model": { inputPerMillion: 2, outputPerMillion: 4 }, default: { inputPerMillion: 99, outputPerMillion: 99 } } },
  instances: { claude: { driver: "claudeAgent", displayName: "Migration fixture", config: { cli: join(root, "server/testing/fake-claude-cli.ts") } } } };
  const files = new Map([
    ["config.json", JSON.stringify(config)], ["brand.json", JSON.stringify({ name: `Migrated ${name}`, accent: "#7646d8" })],
    ["sessions.json", '{"synthetic":"old-session-is-not-a-platform-grant"}'], [".env", "OMB_LICENSE_KEY=synthetic-omitted-license\n"],
    [`usage/${month}.jsonl`, JSON.stringify({ at: `${month}-02T12:00:00.000Z`, botId: "old-bot", botName: "=Migrated history", threadId: "old-thread",
      instanceId: "claude", driverKind: "claudeAgent", model: "fixture-model", input: 100, output: 25, costUsd: 4,
      trigger: { kind: "owner", email: "migration@example.test" } }) + "\n"],
    ["usage/alerts.json", JSON.stringify({ month, monthlyUsd: 1, warn: true, cap: true })],
  ]);
  mkdirSync(join(source, "usage"), { mode: 0o700 });
  for (const [name, bytes] of files) writeFileSync(join(source, name), bytes, { mode: 0o600 });
  const mapping = join(directory, `${name}-mapping.json`), report = join(directory, `${name}-report.json`);
  writeFileSync(mapping, JSON.stringify({ version: 1, operationId: randomUUID(), sourceId, targetId, mode: "local",
    limits: { maxFiles: 32, maxFileBytes: 65_536, maxTotalBytes: 262_144 } }), { mode: 0o600 });
  const invoke = (flags: string[] = []) => {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", cli, "--source", source, "--target", target,
      "--mapping-file", mapping, "--report-file", report, ...flags], {
      cwd: root, env: { HOME: directory, USERPROFILE: directory, TMPDIR: directory }, encoding: "utf8", timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
  };
  invoke();
  const plan = readFileSync(report);
  assert.deepEqual(JSON.parse(plan.toString()).conflicts, []);
  invoke(["--apply", "--expected-plan-sha256", hash(plan)]);
  assert.equal(existsSync(join(target, "sessions.json")), false);
  assert.equal(existsSync(join(target, ".env")), false);
  return { source, target, files, planSha256: hash(plan) };
}

async function runtime(directory: string, evidence: string, name: string) {
  const port = await freePortBlock([0, 1]);
  const origin = `http://127.0.0.1:${port}`;
  const logPath = join(evidence, `${name}.log`);
  const expectedReply = `Migration fixture reply ${randomUUID()}`, replyFile = join(directory, "fake-reply.txt");
  writeFileSync(replyFile, expectedReply, { mode: 0o600 });
  mkdirSync(join(directory, "tmp"), { mode: 0o700 });
  const staticDir = join(directory, "fixture-static"); mkdirSync(staticDir, { mode: 0o700 });
  writeFileSync(join(staticDir, "index.html"), readFileSync(join(root, "index.html")), { mode: 0o600 });
  let child: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  const exits: Array<{ pid: number | null; closeObserved: boolean; code: number | null; signal: NodeJS.Signals | null }> = [];
  async function stop() {
    if (!child) return;
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    await Promise.race([closed, delay(2_000, undefined, { ref: false }).then(() => { throw new Error(`Runtime close was not observed: ${logPath}`); })]);
    assert.equal(exits.at(-1)?.closeObserved, true);
    child = undefined;
  }
  async function start() {
    assert.equal(child, undefined);
    const env = { ...verificationServerEnvironment({ FAKE_CLAUDE_REPLY_FILE: replyFile }, directory, port), OMB_STATIC_DIR: staticDir };
    const log = openSync(logPath, "a", 0o600);
    try { child = spawn(process.execPath, verificationServerArgs(env), { cwd: root, env, stdio: ["ignore", log, log] }); }
    finally { closeSync(log); }
    const observed = { pid: child.pid ?? null, closeObserved: false, code: null as number | null, signal: null as NodeJS.Signals | null };
    exits.push(observed);
    closed = new Promise(resolve => child!.once("close", (code, signal) => { Object.assign(observed, { closeObserved: true, code, signal }); resolve(); }));
    let startupError: Error | undefined;
    child.once("error", error => { startupError = error; });
    const until = Date.now() + 30_000;
    for (;;) {
      if (startupError || child.exitCode !== null || child.signalCode !== null) throw startupError ?? new Error(`Migration runtime exited: ${logPath}`);
      let health: { app?: string; pid?: number } | undefined;
      try {
        const response = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(500) });
        if (response.ok) health = await response.json();
      } catch {}
      if (health) {
        assert.equal(health.app, "openmausbot", "Reserved fixture address belongs to another service");
        assert.equal(health.pid, child.pid, "Fixture address does not belong to the spawned runtime");
        return;
      }
      if (Date.now() >= until) throw new Error(`Migration runtime did not start: ${logPath}`);
      await delay(100);
    }
  }
  return { start, stop, origin, logPath, expectedReply, exits: () => exits.map(value => ({ ...value })), pid: () => child?.pid,
    api: (path: string, init: RequestInit = {}) => fetch(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(10_000) }),
    control: (argv: string[]) => runControlOmb([...argv, "--url", origin]) };
}

test("migrated standalone runtimes preserve separate brands, budget/history/alerts and local use across restart", { timeout: 160_000 }, async t => {
  const directory = realpathSync(mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "momo-migrated-runtime-")));
  const evidence = realpathSync(mkdtempSync(join(tmpdir(), "momo-migration-runtime-evidence-")));
  chmodSync(directory, 0o700); chmodSync(evidence, 0o700);
  process.stdout.write(`Migration runtime evidence: ${evidence}\n`);
  const runtimes: Array<Awaited<ReturnType<typeof runtime>>> = [];
  const processes: number[] = [];
  let assertions: Record<string, unknown> | undefined;
  t.after(async () => {
    const stops = await Promise.allSettled(runtimes.map(server => server.stop()));
    const failures = stops.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    const exits = runtimes.flatMap(server => server.exits());
    if (failures.length === 0 && exits.every(exit => exit.closeObserved)) await removeTempDir(directory);
    const homesRemoved = !existsSync(directory);
    writeFileSync(join(evidence, "cleanup.json"), JSON.stringify({ processes, exits, homesRemoved, stopFailures: failures.length }), { mode: 0o600 });
    const cleanupConfirmed = failures.length === 0 && homesRemoved && exits.every(exit => exit.closeObserved);
    writeFileSync(join(evidence, "report.json"), JSON.stringify({ ...assertions, status: assertions && cleanupConfirmed ? "passed" : "failed", cleanupConfirmed }, null, 2), { mode: 0o600 });
    if (failures.length) throw new AggregateError(failures, `Runtime teardown failed; see ${evidence}`);
    assert.ok(exits.every(exit => exit.closeObserved));
    assert.equal(homesRemoved, true, "Fixture home removal was not confirmed");
  });
  const month = new Date().toISOString().slice(0, 7);
  const a = migratedCopy(directory, "alpha", month), b = migratedCopy(directory, "beta", month);
  const first = await runtime(a.target, evidence, "alpha"); runtimes.push(first);
  await first.start(); processes.push(first.pid()!);
  const second = await runtime(b.target, evidence, "beta"); runtimes.push(second);
  await second.start(); processes.push(second.pid()!);
  const publicHost = { headers: { "x-forwarded-host": "migration.example.test", "x-forwarded-proto": "https" } };
  for (const [server, name] of [[first, "alpha"], [second, "beta"]] as const) {
    const brand = await (await server.api("/api/brand", publicHost)).json();
    assert.equal(brand.source, "file"); assert.equal(brand.brand.name, `Migrated ${name}`);
    assert.match(await (await server.api("/pair", publicHost)).text(), new RegExp(`<title>Migrated ${name}</title>`));
    const usage = await (await server.api("/api/usage?groupBy=model")).json();
    assert.equal(usage.total.costUsd, 4);
    assert.equal(usage.total.billableUsd, 0.0003);
    assert.equal(usage.budget.monthlyUsd, 1); assert.equal(usage.budget.exceeded, true);
    assert.equal((await server.api("/api/health/hosted")).status, 503);
  }
  const csv = await (await first.api("/api/usage.csv")).text();
  assert.match(csv.split("\n")[0]!, /billable_usd/);
  assert.ok(csv.includes("'=Migrated history"));
  const alertFile = join(a.target, "usage/alerts.json"), alertBytes = readFileSync(alertFile);
  const created = await first.control(["new-bot", "--name", "Migration local chat"]) as { bot: { id: string } };
  const stream = await openSse(`${first.origin}/api/events`);
  try {
    const denied = await first.api(`/api/bots/${created.bot.id}/messages`, json({ text: "Capped after migration" }));
    assert.equal(denied.status, 409); assert.equal((await denied.json()).code, "spend_cap");
    await delay(200);
    assert.equal(stream.frames.filter(frame => frame.kind === "notify" && frame.notification?.kind === "spend").length, 0);
    assert.deepEqual(readFileSync(alertFile), alertBytes);
  } finally { stream.close(); }
  await first.stop(); await first.start(); processes.push(first.pid()!);
  const restartedStream = await openSse(`${first.origin}/api/events`);
  try {
    const repeated = await first.api(`/api/bots/${created.bot.id}/messages`, json({ text: "Still capped after restart" }));
    assert.equal(repeated.status, 409); assert.equal((await repeated.json()).code, "spend_cap");
    await delay(200);
    assert.equal(restartedStream.frames.filter(frame => frame.kind === "notify" && frame.notification?.kind === "spend").length, 0);
    assert.deepEqual(readFileSync(alertFile), alertBytes);
  } finally { restartedStream.close(); }
  assert.equal((await first.api("/api/config", { ...json({ budgets: { monthlyUsd: 5 } }), method: "PUT" })).status, 200);
  assert.equal((await first.api(`/api/bots/${created.bot.id}/messages`, json({ text: "Local fake-engine chat after migration" }))).status, 202);
  const settled = await first.control(["wait", "--bot", created.bot.id, "--timeout", "30"]) as {
    status: string; state: string; job: { counts?: { failed?: number; cancelled?: number }; nodes?: Array<{ status: string }> };
    messages: Array<{ role?: string; kind?: string; text?: string }>;
  };
  assert.equal(settled.status, "settled");
  assert.equal(settled.state, "completed");
  assert.equal(settled.job.counts?.failed ?? 0, 0);
  assert.equal(settled.job.counts?.cancelled ?? 0, 0);
  assert.ok(!settled.job.nodes?.some(node => ["failed", "cancelled"].includes(node.status)));
  assert.equal(settled.messages.findLast(message => message.role === "bot" && message.kind === "text")?.text, first.expectedReply);
  for (const copy of [a, b]) for (const [name, bytes] of copy.files) assert.equal(readFileSync(join(copy.source, name), "utf8"), bytes);
  assertions = { month, plans: [a.planSha256, b.planSha256], processes,
    separateBrands: true, preservedRuntimeCost: 4, sellingEstimate: 0.0003, budgetRefusedBeforeAndAfterRestart: true,
    alertsUnchanged: true, oldIdentityFilesOmitted: true, localChatAfterCapRaise: true,
    limitations: "Standalone copies only. No hosted grant, Cloud identity, desktop OS storage, Fleet import or production migration is qualified." };
});
