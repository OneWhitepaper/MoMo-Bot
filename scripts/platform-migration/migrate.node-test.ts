import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, symlinkSync, linkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./migrate.ts", import.meta.url));
const marker = ".momo-migration-root.json";
const sourceId = "11111111-1111-4111-8111-111111111111";
const targetId = "22222222-2222-4222-8222-222222222222";
const usageRow = JSON.stringify({
  at: "2026-11-02T12:00:00.000Z", botId: "fixture-bot", botName: "Fixture", threadId: "fixture-thread",
  instanceId: "fixture-engine", driverKind: "codex", model: "fixture-model", input: 100, output: 25,
  costUsd: 4, trigger: { kind: "owner", email: "fixture@example.test" },
}) + "\n";
const defaults = { version: 1, operationId: "33333333-3333-4333-8333-333333333333", sourceId, targetId, mode: "local", limits: { maxFiles: 24, maxFileBytes: 65_536, maxTotalBytes: 100_000 } };

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "momo-migration-")));
  t.after(() => rmSync(root, { recursive: true }));
  const source = join(root, "source"), target = join(root, "target"), mapping = join(root, "mapping.json");
  for (const [directory, id] of [[source, sourceId], [target, targetId]] as const) {
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, marker), JSON.stringify({ version: 1, id }), { mode: 0o600 });
  }
  const write = (path: string, value: string) => writeFileSync(path, value, { mode: 0o600 });
  const setMapping = (patch: object = {}) => write(mapping, JSON.stringify({ ...defaults, ...patch }));
  setMapping();
  const run = ({ from = source, to = target, report = join(root, "report.json"), flags = [] as string[], imports = [] as string[] } = {}) => {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", ...imports.flatMap(file => ["--import", file]), cli, "--source", from, "--target", to, "--mapping-file", mapping, "--report-file", report, ...flags], {
      cwd: root, env: { HOME: root, USERPROFILE: root, TMPDIR: root, OMB_DATA_DIR: root }, encoding: "utf8", timeout: 5000,
    });
    assert.ifError(result.error);
    return { ...result, report, body: existsSync(report) ? readFileSync(report, "utf8") : null };
  };
  return { root, source, target, mapping, setMapping, run, write };
}

test("plans preservation of exact settings, usage and alert bytes without copying secrets or granting access", t => {
  const f = fixture(t);
  const original = ' { "budgets": { "monthlyUsd": 0 }, "billing": { "currency": "CNY", "prices": { "vendor/model": { "inputPerMillion": 2, "outputPerMillion": 3, "cachedInputPerMillion": 0 } } }, "signIn": { "admins": ["fixture-admin@example.test"] }, "futureField": { "setting": true }, "openai": { "key": "synthetic-local-key" } }\n';
  f.write(join(f.source, "config.json"), original);
  f.write(join(f.source, "brand.json"), '{"name":"Private MoMo fixture","accent":"#ff5500"}');
  f.write(join(f.source, "sessions.json"), '{"synthetic":"old-session-marker"}');
  f.write(join(f.source, ".env"), 'OMB_LICENSE_KEY=synthetic-license-marker');
  mkdirSync(join(f.source, "usage"), { mode: 0o700 });
  f.write(join(f.source, "usage", "2026-11.jsonl"), usageRow);
  f.write(join(f.source, "usage", "alerts.json"), '{"month":"2026-11","monthlyUsd":12,"warn":true}');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(f.target), [marker]);
  assert.equal(readFileSync(join(f.source, "config.json"), "utf8"), original);
  assert.equal(lstatSync(result.report).mode & 0o777, 0o600);
  assert.doesNotMatch(result.body!, /fixture-admin|synthetic-local-key|old-session-marker|synthetic-license-marker|Private MoMo fixture|futureField/);
  const data = JSON.parse(result.body!);
  assert.match(data.sourceFingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(data.entries.map(({ path, action }: { path: string; action: string }) => [path, action]), [
    [".env", "omit"], ["brand.json", "preserve"], ["config.json", "preserve"], ["sessions.json", "omit"],
    ["usage/2026-11.jsonl", "preserve"], ["usage/alerts.json", "preserve"],
  ]);
  assert.equal(data.entries.find((entry: { path: string }) => entry.path === "sessions.json").digest, null);
  assert.deepEqual(data.conflicts, []);
  const repeat = f.run({ report: join(f.root, "repeat.json") });
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(repeat.body, result.body);
});

test("returns conflicts for broken settings, unsupported files, and a conflicting hosted alias", t => {
  const f = fixture(t);
  f.setMapping({ mode: "hostedWorkspace", runtimeAliases: {
    OMB_ADMIN_URL: "https://first.example.test", MOMO_PLATFORM_ORIGIN: "https://second.example.test", OMB_ADMIN_WORKSPACE: "alpha", OMB_PUBLIC_URL: "https://alpha.example.test",
  } });
  f.write(join(f.source, "config.json"), '{"budgets":{"monthlyUsd":-1}}');
  f.write(join(f.source, "brand.json"), '{"name":""}');
  f.write(join(f.source, "person@example.test"), 'synthetic-unclassified-value');
  const result = f.run();
  assert.equal(result.status, 2, result.stderr);
  assert.doesNotMatch(result.body!, /first\.example|second\.example|person@example|synthetic-unclassified-value/);
  const data = JSON.parse(result.body!);
  assert.deepEqual(data.conflicts, [
    { path: ".", code: "unclassified_entry" }, { path: "brand.json", code: "invalid_settings" },
    { path: "config.json", code: "invalid_settings" }, { path: "runtime", code: "invalid_runtime_aliases" },
  ]);
  assert.deepEqual(data.requiredActions, ["hosted_signin", "runtime_binding", "verified_identity_mapping"]);
  assert.deepEqual(readdirSync(f.target), [marker]);
});

test("blocks identity mismatch, populated or overlapping targets, and a reused report", t => {
  const f = fixture(t);
  f.setMapping({ targetId: "44444444-4444-4444-8444-444444444444" });
  assert.equal(f.run().status, 2);
  f.setMapping();
  assert.equal(f.run({ to: f.source }).status, 2);
  const fixtureData = join(f.target, "unrelated.json");
  f.write(fixtureData, '{}');
  assert.equal(f.run().status, 2);
  rmSync(fixtureData);
  const report = join(f.root, "existing.json");
  f.write(report, 'must stay the same');
  assert.equal(f.run({ report }).status, 2);
  assert.equal(readFileSync(report, "utf8"), 'must stay the same');
  assert.equal(f.run({ flags: ["--apply"] }).status, 2);
  assert.deepEqual(readdirSync(f.target), [marker]);
});

test("refuses symlink and hardlink sources and reports a file limit instead of truncating", t => {
  const f = fixture(t);
  const outside = join(f.root, "outside.json");
  f.write(outside, '{"name":"never-read-fixture"}');
  symlinkSync(outside, join(f.source, "brand.json"));
  linkSync(outside, join(f.source, "config.json"));
  mkdirSync(join(f.source, "usage"), { mode: 0o700 });
  f.write(join(f.source, "usage", "2026-11.jsonl"), 'x'.repeat(defaults.limits.maxFileBytes + 1));
  const result = f.run();
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(JSON.parse(result.body!).conflicts, [
    { path: "brand.json", code: "unsafe_entry" }, { path: "config.json", code: "unsafe_entry" }, { path: "usage/2026-11.jsonl", code: "limit_exceeded" },
  ]);
  assert.doesNotMatch(result.body!, /never-read-fixture/);
});

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const alertState = '{"month":"2026-11","monthlyUsd":12,"warn":true}';

function prepared(t: TestContext) {
  const f = fixture(t);
  const brand = '{"name":"Migration fixture"}';
  const config = ' { "budgets": { "monthlyUsd": 12 }, "futureSetting": true }\n';
  f.write(join(f.source, "brand.json"), brand);
  f.write(join(f.source, "config.json"), config);
  f.write(join(f.source, "sessions.json"), '{"session":"synthetic-omitted"}');
  mkdirSync(join(f.source, "usage"), { mode: 0o700 });
  f.write(join(f.source, "usage", "alerts.json"), alertState);
  const plan = f.run();
  assert.equal(plan.status, 0, plan.stderr);
  const expected = digest(plan.body!);
  const apply = ["--apply", "--expected-plan-sha256", expected];
  const rollback = ["--rollback", "--expected-plan-sha256", expected];
  const operation = join(f.target, ".momo-migration"), staging = join(operation, "staging"), database = join(operation, "state.sqlite");
  return { ...f, apply, rollback, brand, config, operation, staging, database };
}

test("installs only the exact approved files and restores the empty marked target on explicit rollback", t => {
  const f = prepared(t);
  const targetMarker = readFileSync(join(f.target, marker), "utf8");
  const installed = f.run({ flags: f.apply });
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /^verified [a-f0-9]{64}\n$/);
  assert.equal(readFileSync(join(f.target, "brand.json"), "utf8"), f.brand);
  assert.equal(readFileSync(join(f.target, "config.json"), "utf8"), f.config);
  assert.equal(readFileSync(join(f.target, "usage", "alerts.json"), "utf8"), alertState);
  assert.equal(lstatSync(join(f.target, "config.json")).mode & 0o777, 0o600);
  assert.equal(existsSync(join(f.target, "sessions.json")), false);
  const retry = f.run({ flags: f.apply });
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(retry.stdout, installed.stdout);
  rmSync(f.source, { recursive: true });
  const restored = f.run({ flags: f.rollback });
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /^rolled_back [a-f0-9]{64}\n$/);
  assert.equal(readFileSync(join(f.target, marker), "utf8"), targetMarker);
  for (const entry of ["brand.json", "config.json", "usage"]) assert.equal(existsSync(join(f.target, entry)), false);
  assert.equal(f.run({ flags: f.rollback }).stdout, restored.stdout);
});

test("refuses a different report digest or changed source before creating any operation state", t => {
  const f = prepared(t);
  assert.equal(f.run({ flags: ["--apply", "--expected-plan-sha256", "0".repeat(64)] }).status, 2);
  assert.deepEqual(readdirSync(f.target), [marker]);
  f.write(join(f.source, "brand.json"), '{"name":"Edited after approval"}');
  assert.equal(f.run({ flags: f.apply }).status, 2);
  assert.deepEqual(readdirSync(f.target), [marker]);
});

function crashAfter(f: Pick<ReturnType<typeof fixture>, "root" | "write">, functionName: string, path: string, prefix = false): string {
  const preload = join(f.root, `exit-after-${functionName}.mjs`);
  f.write(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const matching = ${JSON.stringify(path)};
const key = ${JSON.stringify(functionName)};
const original = fs[key];
fs[key] = (...args) => {
  const result = original(...args);
  const path = key === "linkSync" || key === "renameSync" ? args[1] : args[0];
  if (${prefix} ? String(path).startsWith(matching) : path === matching) process.exit(87);
  return result;
};
syncBuiltinESMExports();
`);
  return preload;
}

test("recovers an interrupted file install and an interrupted rollback", t => {
  const f = prepared(t);
  const first = join(f.target, "brand.json");
  const stopped = f.run({ flags: f.apply, imports: [crashAfter(f, "linkSync", first)] });
  assert.equal(stopped.status, 87, stopped.stderr);
  assert.equal(readFileSync(first, "utf8"), f.brand);
  assert.equal(existsSync(join(f.target, "config.json")), false);
  const resumed = f.run({ flags: f.apply });
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(lstatSync(first).nlink, 1);
  assert.equal(readFileSync(join(f.target, "usage", "alerts.json"), "utf8"), alertState);
  assert.equal(f.run({ flags: f.rollback, imports: [crashAfter(f, "unlinkSync", join(f.target, "config.json"))] }).status, 87);
  assert.equal(existsSync(join(f.target, "config.json")), false);
  const restored = f.run({ flags: f.rollback });
  assert.equal(restored.status, 0, restored.stderr);
  for (const entry of ["brand.json", "config.json", "usage"]) assert.equal(existsSync(join(f.target, entry)), false);
});

function tracedFilesystem(f: Pick<ReturnType<typeof fixture>, "root" | "write"> & { staging: string }) {
  const preload = join(f.root, "trace-filesystem.mjs"), log = join(f.root, "filesystem.log");
  f.write(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const log = ${JSON.stringify(log)};
const staging = ${JSON.stringify(f.staging + "/")};
const opened = new Map();
const open = fs.openSync, close = fs.closeSync, sync = fs.fsyncSync, link = fs.linkSync;
fs.openSync = (path, ...args) => {
  const fd = open(path, ...args);
  opened.set(fd, path);
  if (typeof path === "string" && path.startsWith(staging) && (args[0] & fs.constants.O_CREAT)) {
    fs.appendFileSync(log, "create:" + path + "\\n");
  }
  return fd;
};
fs.closeSync = fd => {
  opened.delete(fd);
  close(fd);
};
fs.fsyncSync = fd => {
  sync(fd);
  const path = opened.get(fd);
  if (typeof path === "string") fs.appendFileSync(log, "sync:" + path + "\\n");
};
fs.linkSync = (from, to) => {
  link(from, to);
  fs.appendFileSync(log, "link:" + to + "\\n");
};
syncBuiltinESMExports();
`);
  return { preload, trace: () => readFileSync(log, "utf8").trim().split("\n") };
}

test("flushes the target parent when resuming after creating the operation directory", t => {
  const f = fixture(t);
  const plan = f.run();
  assert.equal(plan.status, 0, plan.stderr);
  const flags = ["--apply", "--expected-plan-sha256", digest(plan.body!)];
  const operation = join(f.target, ".momo-migration");
  const stopped = f.run({ flags, imports: [crashAfter(f, "mkdirSync", operation)] });
  assert.equal(stopped.status, 87, stopped.stderr);
  const { preload, trace } = tracedFilesystem({ ...f, staging: join(operation, "staging") });
  const resumed = f.run({ flags, imports: [preload] });
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  const events = trace();
  const receipt = events.findIndex(event => event.startsWith(`link:${join(operation, "receipt-")}`));
  assert.ok(receipt > 0 && events.slice(0, receipt).includes(`sync:${f.target}`));
});

test("flushes the staging parent when resuming after unlinking the staged file", t => {
  const f = prepared(t);
  const staged = join(f.staging, "file-0");
  const stopped = f.run({ flags: f.apply, imports: [crashAfter(f, "unlinkSync", staged)] });
  assert.equal(stopped.status, 87, stopped.stderr);
  assert.equal(existsSync(staged), false);
  const { preload, trace } = tracedFilesystem(f);
  const resumed = f.run({ flags: f.apply, imports: [preload] });
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  const events = trace();
  const nextFile = events.indexOf(`create:${join(f.staging, "file-1")}`);
  assert.ok(nextFile > 0 && events.slice(0, nextFile).includes(`sync:${f.staging}`));
});

test("flushes both rename parents before use of a recovered usage directory", t => {
  const f = prepared(t);
  const usage = join(f.target, "usage");
  const stopped = f.run({ flags: f.apply, imports: [crashAfter(f, "renameSync", usage)] });
  assert.equal(stopped.status, 87, stopped.stderr);
  assert.equal(existsSync(usage), true);
  assert.equal(existsSync(join(f.staging, "usage-dir")), false);
  const { preload, trace } = tracedFilesystem(f);
  const resumed = f.run({ flags: f.apply, imports: [preload] });
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  const events = trace();
  const firstFile = events.indexOf(`link:${join(f.target, "brand.json")}`);
  assert.ok(firstFile > 0);
  assert.ok(events.slice(0, firstFile).includes(`sync:${f.target}`));
  assert.ok(events.slice(0, firstFile).includes(`sync:${f.staging}`));
});

test("flushes the staging parent when resuming rollback after unlinking the staged file", t => {
  const f = prepared(t);
  assert.equal(f.run({ flags: f.apply, imports: [crashAfter(f, "linkSync", join(f.target, "brand.json"))] }).status, 87);
  const stopped = f.run({ flags: f.rollback, imports: [crashAfter(f, "unlinkSync", join(f.staging, "file-0"))] });
  assert.equal(stopped.status, 87, stopped.stderr);
  const { preload, trace } = tracedFilesystem(f);
  const resumed = f.run({ flags: f.rollback, imports: [preload] });
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  const events = trace();
  const receipt = events.findIndex(event => event.startsWith(`link:${join(f.operation, "receipt-")}`));
  assert.ok(receipt > 0 && events.slice(0, receipt).includes(`sync:${f.staging}`));
});

test("flushes the target parent when resuming rollback after removing the usage directory", t => {
  const f = prepared(t);
  assert.equal(f.run({ flags: f.apply }).status, 0);
  const usage = join(f.target, "usage");
  const stopped = f.run({ flags: f.rollback, imports: [crashAfter(f, "rmdirSync", usage)] });
  assert.equal(stopped.status, 87, stopped.stderr);
  assert.equal(existsSync(usage), false);
  const { preload, trace } = tracedFilesystem(f);
  const resumed = f.run({ flags: f.rollback, imports: [preload] });
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  const events = trace();
  const receipt = events.findIndex(event => event.startsWith(`link:${join(f.operation, "receipt-")}`));
  assert.ok(receipt > 0 && events.slice(0, receipt).includes(`sync:${f.target}`));
});

function editJournal(f: ReturnType<typeof prepared>, statements: string): void {
  const db = new DatabaseSync(f.database);
  try { db.exec(statements); } finally { db.close(); }
}

test("requires every approved file and checkpoint to replay verified", t => {
  const f = prepared(t);
  assert.equal(f.run({ flags: f.apply }).status, 0);
  const installed = join(f.target, "brand.json");
  rmSync(installed);
  editJournal(f, "DELETE FROM steps WHERE path='brand.json'");
  const result = f.run({ flags: f.apply });
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stdout, /^recovery_required /);
  assert.equal(existsSync(installed), false);
});

test("refuses to replay rolled_back while a reviewed file still has staged data", t => {
  const f = prepared(t);
  assert.equal(f.run({ flags: f.apply }).status, 0);
  assert.equal(f.run({ flags: f.rollback }).status, 0);
  const staged = join(f.staging, "file-0");
  f.write(staged, f.brand);
  editJournal(f, "UPDATE steps SET stage='staging', identity=NULL WHERE path='brand.json'");
  const result = f.run({ flags: f.rollback });
  assert.equal(result.status, 2, result.stdout);
  assert.match(result.stdout, /^recovery_required /);
  assert.equal(readFileSync(staged, "utf8"), f.brand);
});

function unrelatedDatabase(f: ReturnType<typeof prepared>, path: string): Buffer {
  f.write(path, "");
  const db = new DatabaseSync(path);
  try { db.exec("CREATE TABLE independent (note TEXT); INSERT INTO independent VALUES ('synthetic unrelated fixture');"); }
  finally { db.close(); }
  return readFileSync(path);
}

for (const name of ["state.sqlite", "lock.sqlite"]) {
  test(`refuses to adopt an unrelated ${name} without modifying its bytes`, t => {
    const f = prepared(t);
    mkdirSync(f.operation, { mode: 0o700 });
    const file = join(f.operation, name), before = unrelatedDatabase(f, file);
    const result = f.run({ flags: f.apply });
    assert.deepEqual(readFileSync(file), before);
    assert.equal(result.status, 2, result.stdout);
    assert.deepEqual(readdirSync(f.target).sort(), [".momo-migration", marker].sort());
  });
}

test("resumes an operation interrupted just after exclusive ownership marker creation", t => {
  const f = prepared(t);
  const preload = join(f.root, "interrupt-owner-creation.mjs");
  f.write(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";
const directory = ${JSON.stringify(f.operation)};
const open = fs.openSync;
fs.openSync = (path, flags, ...args) => {
  const fd = open(path, flags, ...args);
  if (typeof path === "string" && dirname(path) === directory && basename(path).includes("owner") && (flags & fs.constants.O_EXCL)) process.exit(90);
  return fd;
};
syncBuiltinESMExports();
`);
  const stopped = f.run({ flags: f.apply, imports: [preload] });
  assert.equal(stopped.status, 90, stopped.stderr);
  assert.equal(existsSync(f.database), false);
  const result = f.run({ flags: f.apply });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^verified /);
});

test("a migration lock is held across processes and leaves no SQLite journal after interruption", t => {
  const f = prepared(t);
  const lock = join(f.operation, "lock.sqlite");
  const preload = join(f.root, "hold-migration-lock.mjs");
  f.write(preload, `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  const result = exec.call(this, sql);
  if (!sql.includes("BEGIN IMMEDIATE")) return result;
  const lock = ${JSON.stringify(lock)};
  try {
    const probe = spawnSync(process.execPath, ["--input-type=module", "-e", [
      'import { DatabaseSync } from "node:sqlite";',
      'const db = new DatabaseSync(process.argv[1], { timeout: 0 });',
      'try { db.exec("PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE;"); }',
      'catch (err) { console.error(err.message); process.exitCode = 7; }',
    ].join("\\n"), lock], { encoding: "utf8", timeout: 3000 });
    assert.ifError(probe.error);
    assert.equal(probe.status, 7, probe.stderr);
    assert.match(probe.stderr, /database is locked/);
    assert.deepEqual(readdirSync(dirname(lock)), ["lock.sqlite"]);
    assert.equal(statSync(lock).size, 0);
  } catch (error) {
    console.error(error);
    process.exit(92);
  }
  process.exit(91);
};
`);
  const stopped = f.run({ flags: f.apply, imports: [preload] });
  assert.equal(stopped.status, 91, stopped.stderr);
  assert.deepEqual(readdirSync(f.operation), ["lock.sqlite"]);
  const resumed = f.run({ flags: f.apply });
  assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
  assert.equal(lstatSync(lock).size, 0);
});

test("resumes the positively owned journal after interruption during bootstrap", t => {
  const f = prepared(t);
  const preload = join(f.root, "interrupt-empty-database-open.mjs");
  f.write(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const filename = ${JSON.stringify(f.database)};
const open = fs.openSync;
fs.openSync = (path, flags, ...args) => {
  const fd = open(path, flags, ...args);
  if (path === filename && (flags & fs.constants.O_EXCL)) process.exit(89);
  return fd;
};
syncBuiltinESMExports();
`);
  const stopped = f.run({ flags: f.apply, imports: [preload] });
  assert.equal(stopped.status, 89, stopped.stderr);
  assert.equal(lstatSync(f.database).size, 0);
  const result = f.run({ flags: f.apply });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^verified /);
});

test("refuses a replaced state database after a previous operation succeeded", t => {
  const f = prepared(t);
  assert.equal(f.run({ flags: f.apply }).status, 0);
  renameSync(f.database, join(f.root, "previous.sqlite"));
  const before = unrelatedDatabase(f, f.database);
  const result = f.run({ flags: f.apply });
  assert.deepEqual(readFileSync(f.database), before);
  assert.equal(result.status, 2, result.stdout);
});

test("leaves an unexpected lock sidecar untouched", t => {
  const f = prepared(t);
  mkdirSync(f.operation, { mode: 0o700 });
  const lock = join(f.operation, "lock.sqlite"), sidecar = `${lock}-journal`;
  f.write(lock, "");
  f.write(sidecar, "synthetic unowned sidecar");
  const result = f.run({ flags: f.apply });
  assert.equal(result.status, 2, result.stdout);
  assert.equal(readFileSync(sidecar, "utf8"), "synthetic unowned sidecar");
  assert.equal(existsSync(f.database), false);
});

test("preserves all remaining files when rollback finds an external edit", t => {
  const f = prepared(t);
  const installed = f.run({ flags: f.apply });
  assert.equal(installed.status, 0, installed.stderr);
  const local = join(f.target, "brand.json");
  const changed = '{"name":"Edited after migration"}';
  f.write(local, changed);
  const refused = f.run({ flags: f.rollback });
  assert.equal(refused.status, 2);
  assert.match(refused.stdout, /^recovery_required /);
  assert.doesNotMatch(refused.stdout + refused.stderr, /Edited after migration/);
  assert.equal(readFileSync(local, "utf8"), changed);
  assert.equal(readFileSync(join(f.target, "config.json"), "utf8"), f.config);
  assert.equal(readFileSync(join(f.target, "usage", "alerts.json"), "utf8"), alertState);
});

function crashDuringArtifactWrite(f: ReturnType<typeof prepared>, name: string): string {
  const preload = join(f.root, `short-${name}.mjs`);
  f.write(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const final = ${JSON.stringify(join(f.target, ".momo-migration", name))};
const scratch = ${JSON.stringify(join(f.target, ".momo-migration", ".publish-" + name))};
const opened = new Set();
const originalOpen = fs.openSync;
const originalWrite = fs.writeFileSync;
fs.openSync = (path, ...args) => {
  const fd = originalOpen(path, ...args);
  if (typeof path === "string" && (path.startsWith(final) || path.startsWith(scratch)) && (args[0] & fs.constants.O_WRONLY)) opened.add(fd);
  return fd;
};
fs.writeFileSync = (fd, bytes, ...args) => {
  if (!opened.has(fd)) return originalWrite(fd, bytes, ...args);
  originalWrite(fd, Buffer.from(bytes).subarray(0, 8));
  process.exit(88);
};
syncBuiltinESMExports();
`);
  return preload;
}

for (const name of ["target-marker.json", "receipt-"]) {
  test(`resumes after an interrupted ${name === "receipt-" ? "receipt" : "marker backup"} write`, t => {
    const f = prepared(t);
    const stopped = f.run({ flags: f.apply, imports: [crashDuringArtifactWrite(f, name)] });
    assert.equal(stopped.status, 88, stopped.stderr);
    const resumed = f.run({ flags: f.apply });
    assert.equal(resumed.status, 0, resumed.stderr || resumed.stdout);
    assert.match(resumed.stdout, /^verified [a-f0-9]{64}\n$/);
    assert.equal(readFileSync(join(f.target, "config.json"), "utf8"), f.config);
    const receipt = join(f.target, ".momo-migration", `receipt-${resumed.stdout.trim().slice("verified ".length)}.json`);
    assert.equal(JSON.parse(readFileSync(receipt, "utf8")).phase, "verified");
    assert.equal(f.run({ flags: f.rollback }).status, 0);
  });
}

for (const interruption of ["short write", "hard link"]) {
  test(`supersedes an interrupted receipt ${interruption} without discarding published history`, t => {
    const f = prepared(t);
    const preload = interruption === "short write" ? crashDuringArtifactWrite(f, "receipt-") : crashAfter(f, "linkSync", join(f.operation, "receipt-"), true);
    const stopped = f.run({ flags: f.apply, imports: [preload] });
    assert.equal(stopped.status, interruption === "short write" ? 88 : 87, stopped.stderr);
    const staged = readdirSync(f.operation).find(name => name.startsWith(".publish-receipt-"));
    assert.ok(staged);
    const previousReceipt = join(f.operation, staged.slice(".publish-".length));
    const history = interruption === "hard link" ? readFileSync(previousReceipt, "utf8") : null;
    assert.equal(existsSync(previousReceipt), history !== null);
    const result = f.run({ flags: f.rollback });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /^rolled_back /);
    assert.equal(readdirSync(f.operation).some(name => name.startsWith(".publish-")), false);
    if (history !== null) {
      assert.equal(JSON.parse(history).phase, "verified");
      assert.equal(readFileSync(previousReceipt, "utf8"), history);
      assert.equal(lstatSync(previousReceipt).nlink, 1);
    } else {
      assert.equal(existsSync(previousReceipt), false);
    }
    const db = new DatabaseSync(f.database, { readOnly: true });
    try { assert.deepEqual(db.prepare("SELECT name FROM publishing").all(), []); } finally { db.close(); }
  });
}

test("leaves pre-existing unowned staging files in place", t => {
  const f = prepared(t);
  const operation = join(f.target, ".momo-migration"), staging = join(operation, "staging");
  mkdirSync(operation, { mode: 0o700 });
  mkdirSync(staging, { mode: 0o700 });
  const unrelated = join(staging, "file-0");
  f.write(unrelated, "Keep this unrelated file");
  const refused = f.run({ flags: f.apply });
  assert.equal(refused.status, 2);
  assert.equal(readFileSync(unrelated, "utf8"), "Keep this unrelated file");
  assert.equal(existsSync(join(f.target, "brand.json")), false);
});

test("requires Fleet registry import even when the source has a valid v2 registry", t => {
  const f = fixture(t);
  f.write(join(f.source, "fleet.json"), JSON.stringify({
    version: 2, revision: 1, hostId: "55555555-5555-4555-8555-555555555555", generation: "66666666-6666-4666-8666-666666666666",
    recoveryRequiredJobId: null, domain: "example.test", nextPort: 8830, nextUid: 50003, operator: "momo_fixture", workspaces: {}, tombstones: [],
  }));
  const result = f.run();
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(JSON.parse(result.body!).conflicts, [{ path: "fleet.json", code: "fleet_import_required" }]);
  assert.deepEqual(readdirSync(f.target), [marker]);
});
