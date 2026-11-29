import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const hash = value => createHash("sha256").update(value).digest("hex");
const root = fileURLToPath(new URL("../../../", import.meta.url));
const evidence = resolve(process.argv[2] ?? "");
const previous = join(root, ".superpowers/sdd/2026-11-21-momo-migration-release/E5-A08-nuxt-report-2026-11-23");
const buildInput = "cbf165ab270eac084d18097582d33e882b0c62f91a14ab924d13986e4768a8ce";
const buildRecord = "be5260fb5236efde41d6ef4365f83913177438043d6f5c80059aff6dc24b58e2";
const tree = "bc9b2378f743acb88b5a32836e198c8e4f01dce4da48ea9fe22592594bd97876";
assert.equal(process.argv.length, 3, "Usage: node apps/platform/test/run-workspace-usage-nitro.mjs /absolute/new-evidence-directory");
assert.ok(isAbsolute(process.argv[2]));
const [{ app, source }, { outputFiles, outputTreeSha256 }] = await Promise.all([
  ["candidate-source.json", buildInput], ["candidate-identity.json", buildRecord],
].map(async ([file, expected]) => {
  const bytes = await readFile(join(previous, file));
  assert.equal(hash(bytes), expected, `Unexpected ${file}`);
  return JSON.parse(bytes.toString("utf8"));
}));
assert.equal(outputTreeSha256, tree);
assert.equal(hash(JSON.stringify(outputFiles)), tree);
const enclosed = (parent, path) => {
  const rel = relative(parent, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const output = await realpath(join(app, ".output"));
assert.ok(!enclosed(root, output), "Use the bound private output, not a checkout build");
const entry = outputFiles.find(file => file.path === "server/index.mjs");
assert.match(entry?.sha256 ?? "", /^[a-f0-9]{64}$/u);
const sourceRoots = { console: "apps/console", contracts: "packages/platform-contracts", shared: "shared", phoneProtocol: "packages/phone-protocol" };
async function sourceWitness() {
  let entries = 0;
  for (const [scope, path] of Object.entries(sourceRoots)) {
    for (const input of source[scope]) {
      if (scope === "console" && input.path.startsWith("test/")) continue;
      assert.equal(hash(await readFile(join(root, path, input.path))), input.sha256, `${path}/${input.path} changed from the build source`);
      entries++;
    }
  }
  return entries;
}
async function outputWitness(directory) {
  assert.equal(await realpath(directory), directory);
  const expected = new Map(outputFiles.map(file => [file.path, file]));
  let entries = 0, links = 0;
  async function visit(dir) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name), name = relative(directory, path), stored = expected.get(name);
      if (item.isDirectory()) { await visit(path); continue; }
      assert.ok(stored, `Unexpected Nitro artifact entry: ${name}`);
      if (item.isSymbolicLink()) {
        const symlink = await readlink(path);
        assert.equal(stored.symlink, symlink);
        assert.ok(!isAbsolute(symlink) && enclosed(directory, await realpath(path)), `Link leaves the Nitro output: ${name}`);
        links++;
      } else {
        assert.ok(item.isFile() && !stored.symlink, `Unexpected Nitro artifact entry type: ${name}`);
        const bytes = await readFile(path);
        assert.equal(bytes.length, stored.bytes, name);
        assert.equal(hash(bytes), stored.sha256, name);
      }
      entries++;
    }
  }
  await visit(directory);
  assert.equal(entries, expected.size);
  return { tree, entries, links, entrySha256: entry.sha256 };
}
const codeFiles = [
  "apps/platform/test/run-workspace-usage-nitro.mjs", "apps/platform/test/workspace-usage-nitro.e2e.ts",
  "apps/platform/test/workspace-usage-fixture.ts", "apps/platform/test/runtime-fixture.ts", "apps/platform/test/fixture.ts",
  "apps/console/test/console-fixture.ts", "apps/platform/src/server.ts", "apps/platform/src/workspace-usage-routes.ts",
  "apps/platform/src/workspace-runtime-probe.ts", "apps/platform/src/workspace-runtime-probe-routes.ts",
  "server/platform/workspace-console-probe.ts", "server/platform/workspace-usage-report.ts",
  "server/usage-ledger.ts", "apps/console/server/api/[...path].ts",
];
const codeWitness = () => Promise.all(codeFiles.map(async path => ({ path, sha256: hash(await readFile(join(root, path))) })));
const [inputCount, initialOutput, code, dockerContext] = await Promise.all([
  sourceWitness(), outputWitness(output), codeWitness(), exec("docker", ["context", "show"], { timeout: 10_000 }),
]);
const host = (await exec("docker", ["context", "inspect", dockerContext.stdout.trim(), "--format", "{{.Endpoints.docker.Host}}"], { timeout: 10_000 })).stdout.trim();
assert.match(host, /^unix:\/\/\/.+/u);
const socket = await realpath(host.slice("unix://".length));
assert.ok((await stat(socket)).isSocket());
const dockerHost = `unix://${socket}`;
const image = (await exec("docker", ["--host", dockerHost, "image", "inspect", "postgres:16-alpine", "--format", "{{.Id}}"], { timeout: 10_000 })).stdout.trim();
assert.match(image, /^sha256:[a-f0-9]{64}$/u, "The isolated run requires a cached postgres:16-alpine image");
await mkdir(evidence, { mode: 0o700 });
const temporary = await realpath(await mkdtemp(join(tmpdir(), "momo-nitro-csv-replay-")));
const copy = join(temporary, "candidate"), home = join(temporary, "home"), tmp = join(home, "tmp");
let retained = false, report;
try {
  await cp(output, copy, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
  assert.deepEqual(await outputWitness(copy), initialOutput);
  await mkdir(tmp, { recursive: true, mode: 0o700 });
  const path = `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const args = ["--experimental-strip-types", "--test", "test/workspace-usage-nitro.e2e.ts"];
  const env = { HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, PATH: path, DOCKER_HOST: dockerHost,
    MOMO_VERIFY_CSV_NITRO_ENTRY: join(copy, "server/index.mjs"), MOMO_VERIFY_CSV_NITRO_ENTRY_SHA256: entry.sha256 };
  let outputText;
  try {
    const result = await exec(process.execPath, args, { cwd: join(root, "apps/platform"), env, timeout: 100_000, maxBuffer: 2 * 1024 ** 2 });
    outputText = result.stdout + result.stderr;
  } catch (error) {
    const log = (error.stdout ?? "") + (error.stderr ?? "");
    retained = !log.includes('ℹ {"kind":"cleanup"');
    await writeFile(join(evidence, "test.log"), log, { flag: "wx", mode: 0o600 });
    process.stderr.write(log);
    throw new Error(`CSV integration test exited unsuccessfully: ${error.code}`);
  }
  await writeFile(join(evidence, "test.log"), outputText, { flag: "wx", mode: 0o600 });
  process.stdout.write(outputText);
  retained = !outputText.includes('ℹ {"kind":"cleanup"');
  assert.match(outputText, /pass 1\n.*fail 0/u);
  const diagnostics = outputText.split("\n").filter(line => line.startsWith("ℹ {")).map(line => JSON.parse(line.slice(2)));
  const result = diagnostics.find(event => event.kind === "result"), cleanup = diagnostics.find(event => event.kind === "cleanup");
  assert.ok(result && cleanup && !retained);
  assert.ok(enclosed(temporary, cleanup.platformEvidence));
  assert.throws(() => process.kill(cleanup.consolePid, 0), { code: "ESRCH" });
  for (const path of [cleanup.runtimeFixtureRemoved, cleanup.consoleHomeRemoved]) {
    assert.ok(enclosed(temporary, path));
    await assert.rejects(access(path), { code: "ENOENT" });
  }
  const events = await readFile(join(cleanup.platformEvidence, "evidence.jsonl"), "utf8");
  const parsed = events.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(parsed.find(event => event.event === "container_removed")?.containerId, cleanup.containerRemoved);
  const platform = parsed.find(event => event.event === "server_closed");
  assert.ok(platform?.pid && cleanup.portsClosed.includes(platform.port));
  assert.throws(() => process.kill(platform.pid, 0), { code: "ESRCH" });
  await writeFile(join(evidence, "platform-fixture.jsonl"), events, { flag: "wx", mode: 0o600 });
  assert.deepEqual(await outputWitness(copy), initialOutput);
  assert.deepEqual(await outputWitness(output), initialOutput);
  assert.deepEqual(await codeWitness(), code);
  assert.equal(await sourceWitness(), inputCount);
  report = { status: "passed", node: process.version, platform: process.platform, arch: process.arch, command: [process.execPath, ...args],
    docker: { socket, image }, candidate: { source: output, privateCopy: copy, ...initialOutput, boundSourceEntries: inputCount, afterTree: tree }, code,
    cleanup: { ...cleanup, platformPid: platform.pid, allFixtureProcessesAbsent: true, outerHomeRemoved: home }, result, testLogSha256: hash(outputText) };
} finally {
  if (!retained) { await rm(temporary, { recursive: true }); await assert.rejects(lstat(temporary), { code: "ENOENT" }); }
  else process.stderr.write(`Retained isolated fixture for cleanup inspection: ${temporary}\n`);
}
await writeFile(join(evidence, "report.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx", mode: 0o600 });
process.stdout.write(`Verified CSV replay evidence: ${evidence}\n`);
