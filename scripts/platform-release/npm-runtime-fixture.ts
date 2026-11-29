import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { verificationServerEnvironment } from "../control-omb.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { processError, startNpmFixtureProcess } from "./npm-runtime-process.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
type Owned = ReturnType<typeof startNpmFixtureProcess>;
type FileEntry = { path: string; bytes: number; sha256: string };

export function inspectNpmArchive(archive: Buffer): FileEntry[] {
  const bytes = gunzipSync(archive, { maxOutputLength: 512 * 1024 ** 2 });
  const entries: FileEntry[] = [], names = new Set<string>();
  const string = (header: Buffer, start: number, length: number) => new TextDecoder("utf-8", { fatal: true }).decode(header.subarray(start, start + length)).replace(/\0.*$/su, "");
  const octal = (header: Buffer, start: number, length: number) => {
    const value = string(header, start, length).trim();
    assert.match(value, /^[0-7]+$/u, "Unsupported npm archive numeric field");
    const result = Number.parseInt(value, 8);
    assert.ok(Number.isSafeInteger(result));
    return result;
  };
  let offset = 0;
  for (;;) {
    assert.ok(offset + 512 <= bytes.length, "Incomplete npm archive");
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(value => value === 0)) {
      assert.ok(bytes.subarray(offset).every(value => value === 0), "Unexpected npm archive trailer");
      break;
    }
    const expected = octal(header, 148, 8);
    let actual = 0;
    for (let index = 0; index < 512; index++) actual += index >= 148 && index < 156 ? 32 : header[index]!;
    assert.equal(actual, expected, "Invalid npm archive header checksum");
    assert.equal(string(header, 257, 6), "ustar", "Unsupported npm archive format");
    const prefix = string(header, 345, 155), leaf = string(header, 0, 100);
    const path = prefix ? `${prefix}/${leaf}` : leaf;
    assert.ok(path.startsWith("package/") && posix.normalize(path) === path && !/[\p{Cc}\\]/u.test(path), "Unsafe npm archive path");
    const name = path.slice(8);
    assert.ok(name && !names.has(name), "Duplicate npm archive entry");
    names.add(name);
    assert.ok([0, 48].includes(header[156]!), "Npm archive contains a non-regular file");
    const size = octal(header, 124, 12);
    assert.ok(size <= 512 * 1024 ** 2 && entries.length < 50_000 && offset + 512 + size <= bytes.length, "Npm archive exceeds limits");
    entries.push({ path: name, bytes: size, sha256: sha256(bytes.subarray(offset + 512, offset + 512 + size)) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function sameFiles(actual: readonly FileEntry[], expected: readonly FileEntry[]) {
  const ordered = (files: readonly FileEntry[]) => files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  assert.deepEqual(ordered(actual), ordered(expected), "Installed/archive bytes differ from the inspected candidate");
}

export async function qualifyNpmRuntime(input: string) {
  assert.ok(process.platform !== "win32", "This npm fixture requires the POSIX process ownership probe");
  assert.ok(isAbsolute(input) && resolve(input) === input);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "momo-npm-runtime-")));
  const evidence = await realpath(await mkdtemp(join(tmpdir(), "momo-npm-evidence-")));
  await chmod(directory, 0o700); await chmod(evidence, 0o700);
  const { dev, ino } = await lstat(directory);
  const ownerId = randomUUID();
  const ownerPath = join(directory, ".fixture-owner");
  await writeFile(ownerPath, ownerId, { mode: 0o600, flag: "wx" });
  process.stdout.write(`Npm runtime evidence: ${evidence}\n`);
  const owned: Owned[] = [], serverPids: number[] = [];
  let active: Owned | undefined, runtimePid: number | undefined;
  let assertions: Record<string, unknown> | undefined;
  let failure: { error: unknown } | undefined;
  const start = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Owned => {
    const subprocess = startNpmFixtureProcess(command, args, cwd, env);
    owned.push(subprocess);
    return subprocess;
  };
  const runNpm = (args: string[], cwd: string, env: NodeJS.ProcessEnv, timeout = 30_000) => start(process.execPath, args, cwd, env).run(timeout);
  const absent = (pid: number) => {
    try { process.kill(pid, 0); return false; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
  };
  const stop = async () => {
    if (!active) return;
    await active.finish(20_000);
    active.checkExit("CLI supervisor");
    assert.ok(runtimePid && absent(runtimePid), "Owned server remains after its CLI supervisor exited");
    active = undefined; runtimePid = undefined;
  };
  try {
    const original = await inspectRuntimeArtifact({ directory: input, kind: "npm" });
    const stage = join(directory, "candidate");
    await cp(input, stage, { recursive: true, errorOnExist: true });
    const staged = await inspectRuntimeArtifact({ directory: stage, kind: "npm" });
    assert.equal(staged.treeSha256, original.treeSha256);
    const archives = join(evidence, "artifacts"), install = join(directory, "installation"), home = join(directory, "home"), data = join(directory, "data");
    for (const path of [archives, install, home, data, join(data, "tmp")]) await mkdir(path, { mode: 0o700 });
    const userconfig = join(home, "npm-user-config"), globalconfig = join(home, "npm-global-config");
    await writeFile(userconfig, "", { mode: 0o600 }); await writeFile(globalconfig, "", { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, TMPDIR: join(data, "tmp"), PATH: dirname(process.execPath) + ":/usr/bin:/bin",
      NPM_CONFIG_USERCONFIG: userconfig, NPM_CONFIG_GLOBALCONFIG: globalconfig, NPM_CONFIG_CACHE: join(home, "npm-cache"),
      NPM_CONFIG_REGISTRY: "https://registry.npmjs.org", NPM_CONFIG_LOGLEVEL: "error", NPM_CONFIG_UPDATE_NOTIFIER: "false" };
    const npm = await realpath(join(dirname(process.execPath), "npm"));
    const packed = JSON.parse(await runNpm([npm, "pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", archives], stage, env)) as Array<{ filename: string; files: Array<{ path: string; size: number }>; shasum: string; integrity: string }>;
    assert.equal(packed.length, 1);
    const record = packed[0]!;
    assert.match(record.filename, /^momobot-[0-9A-Za-z.-]+\.tgz$/u);
    const archivePath = join(archives, record.filename), archive = await readFile(archivePath);
    assert.equal(createHash("sha1").update(archive).digest("hex"), record.shasum);
    assert.equal("sha512-" + createHash("sha512").update(archive).digest("base64"), record.integrity);
    sameFiles(inspectNpmArchive(archive), staged.files);
    assert.equal((await inspectRuntimeArtifact({ directory: stage, kind: "npm" })).treeSha256, staged.treeSha256);
    await writeFile(join(install, "package.json"), JSON.stringify({ name: "momo-local-qualification", version: "0.0.0", private: true }), { mode: 0o600 });
    await runNpm([npm, "install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", archivePath], install, env, 120_000);
    const installed = join(install, "node_modules", "momobot"), bin = join(install, "node_modules", ".bin", "momobot");
    assert.equal(await realpath(bin), join(installed, "cli.js"));
    assert.ok((await lstat(join(installed, "cli.js"))).mode & 0o100, "Installed MoMo CLI lacks owner execute permission");
    const installedInventory = await inspectRuntimeArtifact({ directory: installed, kind: "npm" });
    sameFiles(installedInventory.files, staged.files);
    const port = await freePortBlock([0, 1]), origin = `http://127.0.0.1:${port}`;
    const fakeDirectory = join(directory, "fake-engine"); await mkdir(fakeDirectory, { mode: 0o700 });
    for (const name of ["fake-claude-cli.ts", "launch-note.ts", "claude-hook-matcher.ts", "room-handoff-agent.ts", "stream-script.ts", "cleanup.ts"]) {
      await cp(join(repository, "server", "testing", name), join(fakeDirectory, name));
    }
    const fakeCli = join(fakeDirectory, "fake-claude-cli.ts"); await chmod(fakeCli, 0o700);
    const expectedReply = `Installed MoMo reply ${randomUUID()}`, replyFile = join(data, "reply.txt");
    await writeFile(replyFile, expectedReply, { mode: 0o600 });
    await writeFile(join(data, "brand.json"), JSON.stringify({ name: "MoMo npm fixture", accent: "#7646d8" }), { mode: 0o600 });
    await writeFile(join(data, "config.json"), JSON.stringify({ language: "en", budgets: { monthlyUsd: 1, warnAtPercent: 50 },
      instances: { claude: { driver: "claudeAgent", displayName: "Npm fixture", config: { cli: fakeCli } } } }), { mode: 0o600 });
    const runtimeEnv = verificationServerEnvironment({ FAKE_CLAUDE_REPLY_FILE: replyFile }, data, port);
    runtimeEnv.PATH = `${dirname(bin)}:${runtimeEnv.PATH}`;
    const installedCli = (args: string[]) => start("momobot", args, install, runtimeEnv);
    const cliVersion = (await installedCli(["--version"]).run(30_000)).trim();
    assert.equal(cliVersion, staged.version);
    const api = (path: string, init: RequestInit = {}) => fetch(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(10_000) });
    const cli = async (args: string[]) => JSON.parse(await installedCli([...args, "--url", origin, "--json"]).run(45_000));
    const startRuntime = async () => {
      assert.equal(active, undefined);
      active = installedCli(["serve", "--local", "--port", String(port), "--data-dir", data]);
      const until = Date.now() + 40_000;
      for (;;) {
        active.checkCapture();
        assert.equal(active.receipt.exitObserved, false, active.tail(1000) || "Installed CLI exited before startup");
        let health: { app?: string; pid?: number } | undefined;
        try { const response = await api("/api/health"); if (response.ok) health = await response.json(); } catch {}
        if (health) {
          assert.equal(health.app, "openmausbot");
          assert.ok(Number.isSafeInteger(health.pid) && health.pid !== active.receipt.pid);
          const process = execFileSync("/bin/ps", ["-p", String(health.pid), "-o", "ppid=", "-o", "command="], { encoding: "utf8", timeout: 2000 }).trim();
          assert.equal(Number(process.split(/\s+/u)[0]), active.receipt.pid, "Listening runtime is not the spawned CLI's direct child");
          assert.ok(process.includes(join(installed, "dist-server", "index.js")), "Listening child does not run the inspected installed entry");
          runtimePid = health.pid; serverPids.push(health.pid!);
          return;
        }
        if (Date.now() >= until) throw new Error("Installed CLI did not start its own runtime");
        await delay(100);
      }
    };
    await startRuntime();
    const doctor = await cli(["doctor"]); assert.ok(doctor);
    const brand = await (await api("/api/brand")).json(); assert.equal(brand.brand.name, "MoMo npm fixture");
    assert.match(await (await api("/pair")).text(), /<title>MoMo npm fixture<\/title>/u);
    assert.match(await (await api("/")).text(), /MoMo npm fixture/u);
    const created = await cli(["new-bot", "--name", "Installed package chat"]) as { bot: { id: string } };
    assert.ok(created.bot.id);
    assert.equal((await api(`/api/bots/${created.bot.id}/messages`, json({ text: "Reply with the synthetic installed package response" }))).status, 202);
    const settled = await cli(["wait", "--bot", created.bot.id, "--timeout", "30"]) as {
      status: string; state: string; job: { counts?: { failed?: number; cancelled?: number } }; messages: Array<{ role?: string; kind?: string; text?: string }>;
    };
    assert.equal(settled.status, "settled"); assert.equal(settled.state, "completed");
    assert.equal(settled.job.counts?.failed ?? 0, 0); assert.equal(settled.job.counts?.cancelled ?? 0, 0);
    assert.equal(settled.messages.findLast(message => message.role === "bot" && message.kind === "text")?.text, expectedReply);
    const spending = await (await api("/api/usage")).json() as { total: { costUsd: number } };
    assert.ok(spending.total.costUsd >= 0.01);
    const monthlyUsd = spending.total.costUsd / 2;
    assert.equal((await api("/api/config", json({ budgets: { monthlyUsd } }, "PUT"))).status, 200);
    const capped = await (await api("/api/usage")).json() as { budget: { monthlyUsd: number; exceeded: boolean } };
    assert.equal(capped.budget.monthlyUsd, monthlyUsd); assert.equal(capped.budget.exceeded, true);
    const checkBudget = async () => {
      const response = await api(`/api/bots/${created.bot.id}/messages`, json({ text: "This synthetic call must be refused" }));
      assert.equal(response.status, 409); assert.equal((await response.json()).code, "spend_cap");
    };
    await checkBudget(); await stop(); await startRuntime(); await checkBudget();
    assert.equal((await (await api("/api/brand")).json()).brand.name, "MoMo npm fixture");
    const bots = await cli(["bots"]) as { bots: Array<{ id: string }> }; assert.ok(bots.bots.some(bot => bot.id === created.bot.id));
    await stop();
    sameFiles((await inspectRuntimeArtifact({ directory: installed, kind: "npm" })).files, staged.files);
    await writeFile(join(evidence, "archive-inventory.json"), JSON.stringify({ files: inspectNpmArchive(archive) }), { mode: 0o600 });
    await writeFile(join(evidence, "installed-dependencies.json"), await runNpm([npm, "ls", "--all", "--json"], install, env), { mode: 0o600 });
    const lock = await readFile(join(install, "package-lock.json"));
    assertions = { ownerId, candidateTreeSha256: staged.treeSha256, installedTreeSha256: installedInventory.treeSha256,
      archiveSha256: sha256(archive), archiveBytes: archive.length, files: staged.files.length, packageLockSha256: sha256(lock),
      node: process.version, npm: (await runNpm([npm, "--version"], directory, env)).trim(), serverPids,
      cliLookup: "installed .bin on PATH", cliVersion, exactInstalledCliChild: true, packageContentsUnchanged: true, chatCompleted: true, brandPreservedAfterRestart: true,
      budgetRefusedBeforeAndAfterRestart: true, realGatewayOrPaymentCalls: false,
      limitations: ["Local POSIX npm candidate only; no desktop, Fleet native addon or production deployment qualification", "Registry dependencies installed with scripts disabled and recorded separately", "No OS safeStorage or arbitrary secret/provenance qualification"] };
  } catch (error) { failure = { error }; }
  const cleanupFailures: string[] = [];
  const evidenceFailures: string[] = [];
  if (active && active.receipt.pid !== null && runtimePid === undefined) {
    cleanupFailures.push("Owned CLI server was not identified before shutdown");
  }
  for (const [index, subprocess] of owned.entries()) {
    const { receipt } = subprocess;
    try { await subprocess.finish(subprocess === active ? 20_000 : 5_000); }
    catch (error) { cleanupFailures.push(`Process ${index} shutdown: ${processError(error).message}`); }
    if (!receipt.exitObserved && !(receipt.pid === null && receipt.spawnError)) {
      cleanupFailures.push(`Process ${index} exit was not confirmed`);
    }
    if (!receipt.closed) cleanupFailures.push(`Process ${index} output pipes did not close naturally`);
    const log = `process-${index}-${receipt.pid}.log`;
    try { await writeFile(join(evidence, log), subprocess.output(), { mode: 0o600, flag: "wx" }); }
    catch (error) { evidenceFailures.push(`${log}: ${processError(error).message}`); }
  }
  for (const pid of serverPids) {
    try { if (!absent(pid)) cleanupFailures.push(`Owned server ${pid} is still present`); }
    catch (error) { cleanupFailures.push(`Owned server ${pid}: ${processError(error).message}`); }
  }
  let cleanupConfirmed = false;
  if (!cleanupFailures.length) {
    try {
      const marker = await open(ownerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await marker.stat();
        assert.ok(stat.isFile() && stat.nlink === 1 && stat.size === ownerId.length, "Fixture owner marker is invalid");
        assert.equal(await marker.readFile("utf8"), ownerId, "Fixture owner marker does not match");
      } finally { await marker.close(); }
      const root = await lstat(directory);
      assert.ok(root.isDirectory() && root.dev === dev && root.ino === ino, "Fixture directory identity changed");
      await rm(directory, { recursive: true });
      cleanupConfirmed = true;
    } catch (error) { cleanupFailures.push(`Fixture root cleanup: ${processError(error).message}`); }
  }
  if (!failure && (!cleanupConfirmed || evidenceFailures.length)) {
    failure = { error: new Error(cleanupFailures[0] ?? evidenceFailures[0] ?? "Fixture cleanup was not confirmed") };
  }
  const result = { ...assertions, ownerId, fixtureRoot: directory, serverPids, status: !failure && assertions && cleanupConfirmed ? "passed" : "failed", chatCompleted: assertions?.chatCompleted === true,
    budgetRefusedBeforeAndAfterRestart: assertions?.budgetRefusedBeforeAndAfterRestart === true, cleanupConfirmed, evidenceDirectory: evidence,
    exits: owned.map(subprocess => subprocess.receipt), failure: failure ? processError(failure.error) : null, cleanupFailures, evidenceFailures };
  try { await writeFile(join(evidence, "report.json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx" }); }
  catch (error) {
    if (!failure) throw error;
    process.stderr.write(`Fixture report: ${processError(error).message}\n`);
  }
  if (failure) throw failure.error;
  assert.equal(result.status, "passed");
  return result;
}
