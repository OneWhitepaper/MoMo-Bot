import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { startNpmFixtureProcess } from "./npm-runtime-process.ts";

const exec = promisify(execFile);
const fixtureModule = new URL("./npm-runtime-fixture.ts", import.meta.url).href;
const outputLimit = 4 * 1024 ** 2;

type Report = {
  status: string;
  failure: { message: string; code: string | null };
  cleanupConfirmed: boolean;
  cleanupFailures: string[];
  evidenceFailures: string[];
  fixtureRoot: string;
  exits: Array<{
    pid: number | null;
    code: number | null;
    exitObserved: boolean;
    closed: boolean;
    spawnError: { code: string | null } | null;
    outputOverflow: boolean;
    outputBytes: number;
    retainedBytes: number;
    forcedPipeClose: boolean;
  }>;
};

async function exists(path: string) {
  try { await access(path, constants.F_OK); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function until<T>(read: () => Promise<T | undefined>, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    assert.ok(Date.now() < deadline, "Owned test subprocess did not reach its expected boundary");
    await delay(20);
  }
}

async function setup(t: TestContext, npmSource: string, missingNode = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "momo-npm-process-test-")));
  await chmod(root, 0o700);
  const ended = join(root, "holder-ended"), release = join(root, "release-holder"), holder = join(root, "holder-ready");
  t.after(async () => {
    if (await exists(holder)) {
      await writeFile(release, "release");
      await until(async () => await exists(ended) ? true : undefined, 6_000);
    }
    await rm(root, { recursive: true, force: true });
  });
  const stage = join(root, "stage"), bin = join(root, "bin");
  await mkdir(join(stage, "dist"), { recursive: true });
  await mkdir(join(stage, "dist-server"));
  await mkdir(bin);
  const executable = join(bin, "node");
  if (!missingNode) await symlink(process.execPath, executable);
  for (const name of ["cli.js", "LICENSE", "NOTICE", "dist/index.html", "dist-server/index.js", "dist-server/openmausbot.js"]) {
    await writeFile(join(stage, name), "synthetic local package bytes\n");
  }
  await writeFile(join(stage, "package.json"), JSON.stringify({ name: "momobot", type: "module", private: true, version: "1.2.3", license: "Apache-2.0", bin: { momobot: "cli.js" } }));
  await writeFile(join(bin, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(join(bin, "npm"), npmSource);
  const runner = join(root, "runner.mjs");
  await writeFile(runner, `import { qualifyNpmRuntime } from ${JSON.stringify(fixtureModule)};\nprocess.execPath = ${JSON.stringify(executable)};
try { await qualifyNpmRuntime(${JSON.stringify(stage)}); } catch (error) { console.error(error); process.exitCode = 17; }\n`);
  const run = async () => {
    const env = { HOME: root, USERPROFILE: root, TMPDIR: root, PATH: "/usr/bin:/bin" };
    const result = await exec(process.execPath, ["--experimental-strip-types", runner], { cwd: root, env, timeout: 12_000, maxBuffer: 64 * 1024 }).then(
      () => assert.fail("Faulted fixture reported success"), error => error as Error & { code: number; stdout: string; stderr: string },
    );
    assert.equal(result.code, 17, result.stderr);
    const outside = result.stdout.match(/^Npm runtime evidence: (.+)$/mu)?.[1];
    assert.ok(outside && outside.startsWith(`${root}/momo-npm-evidence-`));
    const reportPath = join(outside, "report.json");
    assert.ok(await exists(reportPath), "Failed npm subprocess must retain report.json");
    assert.equal((await stat(reportPath)).mode & 0o777, 0o600);
    const report: Report = JSON.parse(await readFile(reportPath, "utf8"));
    assert.equal(report.status, "failed");
    assert.equal(report.exits.length, 1);
    assert.ok(report.fixtureRoot.startsWith(`${root}/momo-npm-runtime-`));
    return { evidence: outside, report, exit: report.exits[0]! };
  };
  return { root, run, release, holder, ended };
}

test("a missing executable leaves an ENOENT receipt and removes only the owned fixture root", async t => {
  const fixture = await setup(t, "throw new Error('This npm must not start');", true);
  const { report, exit } = await fixture.run();
  assert.equal(exit.pid, null);
  assert.equal(exit.exitObserved, false);
  assert.equal(exit.closed, true);
  assert.equal(exit.spawnError?.code, "ENOENT");
  assert.equal(report.failure.code, "ENOENT");
  assert.match(report.failure.message, /spawn/iu);
  assert.equal(report.cleanupConfirmed, true);
  assert.equal(await exists(report.fixtureRoot), false);
});

test("combined child output is capped, recorded, and cannot suppress report or cleanup", async t => {
  const fixture = await setup(t, `process.stdout.write(Buffer.alloc(3 * 1024 ** 2, 97), () => {
  process.stderr.write(Buffer.alloc(3 * 1024 ** 2, 98));
});`);
  const { evidence, report, exit } = await fixture.run();
  assert.equal(exit.outputOverflow, true);
  assert.ok(exit.outputBytes > outputLimit);
  assert.equal(exit.retainedBytes, outputLimit);
  assert.equal(exit.exitObserved, true);
  assert.match(report.failure.message, /output.*limit/iu);
  const logs = (await readdir(evidence)).filter(name => /^process-\d+-\d+\.log$/u.test(name));
  assert.equal(logs.length, 1);
  assert.equal((await stat(join(evidence, logs[0]!))).size, outputLimit);
  assert.equal(report.cleanupConfirmed, true);
  assert.equal(await exists(report.fixtureRoot), false);
});

test("a direct exit is preserved when a descendant still holds an inherited pipe", async t => {
  const holderSource = `import { existsSync, writeFileSync } from "node:fs";
const [ready, ended, release] = process.argv.slice(1);
writeFileSync(ready, JSON.stringify({ pid: process.pid, parent: process.ppid }));
const interval = setInterval(() => { if (existsSync(release)) finish(); }, 20);
const watchdog = setTimeout(finish, 5_000);
function finish() { writeFileSync(ended, String(process.pid)); clearInterval(interval); clearTimeout(watchdog); }`;
  const npmSource = `import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
const root = process.env.HOME.replace(/\\/momo-npm-runtime-[^/]+\\/home$/, "");
const [ready, ended, release] = ["holder-ready", "holder-ended", "release-holder"].map(name => join(root, name));
const holder = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(holderSource)}, ready, ended, release], { stdio: ["ignore", "inherit", "inherit"] });
holder.unref();
const until = Date.now() + 2_000;
while (!existsSync(ready)) {
  if (Date.now() > until) throw new Error("Holder did not start");
  await new Promise(resolve => setTimeout(resolve, 20));
}
process.stdout.write("[]\\n");`;
  const fixture = await setup(t, npmSource);
  const { report, exit } = await fixture.run();
  const holder = JSON.parse(await readFile(fixture.holder, "utf8")) as { pid: number; parent: number };
  assert.equal(holder.parent, exit.pid);
  assert.equal(exit.code, 0);
  assert.equal(exit.exitObserved, true);
  assert.equal(exit.closed, false);
  assert.equal(exit.forcedPipeClose, true);
  assert.match(report.failure.message, /output pipes did not close/iu);
  assert.equal(report.cleanupConfirmed, false);
  assert.ok(report.cleanupFailures.some(failure => /pipe|descendant/iu.test(failure)));
  assert.equal(await exists(report.fixtureRoot), true);
  assert.equal(await exists(fixture.ended), false);
  assert.doesNotThrow(() => process.kill(holder.pid, 0));
  await writeFile(fixture.release, "release");
  assert.equal(await until(async () => await exists(fixture.ended) ? readFile(fixture.ended, "utf8") : undefined), String(holder.pid));
});

test("a log write failure does not replace the command failure or prevent cleanup", async t => {
  const fixture = await setup(t, `import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
mkdirSync(join(dirname(process.argv.at(-1)), 'process-0-' + process.pid + '.log'));
process.stderr.write("synthetic pack failure");
process.exitCode = 19;`);
  const { report, exit } = await fixture.run();
  assert.equal(exit.code, 19);
  assert.equal(exit.exitObserved, true);
  assert.equal(exit.closed, true);
  assert.match(report.failure.message, /^synthetic pack failure/u);
  assert.equal(report.failure.code, "ERR_ASSERTION");
  assert.equal(report.evidenceFailures.length, 1);
  assert.match(report.evidenceFailures[0]!, /EEXIST|EISDIR/u);
  assert.equal(report.cleanupConfirmed, true);
  assert.equal(await exists(report.fixtureRoot), false);
});

test("a changed ownership marker stops removal and still leaves the original failure report", async t => {
  const fixture = await setup(t, `import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
writeFileSync(join(dirname(process.env.HOME), '.fixture-owner'), '0'.repeat(36));
process.stderr.write("synthetic marker failure");
process.exitCode = 18;`);
  const { report, exit } = await fixture.run();
  assert.equal(exit.code, 18);
  assert.equal(exit.closed, true);
  assert.match(report.failure.message, /^synthetic marker failure/u);
  assert.equal(report.cleanupConfirmed, false);
  assert.equal(report.cleanupFailures.length, 1);
  assert.match(report.cleanupFailures[0]!, /owner marker does not match/u);
  assert.equal(await readFile(join(report.fixtureRoot, ".fixture-owner"), "utf8"), "0".repeat(36));
});

test("a direct child that ignores SIGTERM is reaped after bounded SIGKILL escalation", async t => {
  const fixture = await setup(t, "");
  const subprocess = startNpmFixtureProcess(process.execPath, ["-e", `process.on("SIGTERM", () => {});
process.stdout.write("ready");
setInterval(() => {}, 1_000);
setTimeout(() => process.exit(81), 5_000);`], fixture.root, { HOME: fixture.root, TMPDIR: fixture.root });
  t.after(() => subprocess.finish(200));
  await until(async () => subprocess.tail(5) === "ready" ? true : undefined);
  await subprocess.finish(200);
  assert.deepEqual(subprocess.receipt.signalsSent, ["SIGTERM", "SIGKILL"]);
  assert.equal(subprocess.receipt.timedOut, true);
  assert.equal(subprocess.receipt.signal, "SIGKILL");
  assert.equal(subprocess.receipt.exitObserved, true);
  assert.equal(subprocess.receipt.closed, true);
  assert.equal(subprocess.receipt.forcedPipeClose, false);
});
