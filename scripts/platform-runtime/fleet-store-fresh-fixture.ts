import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dockerAllocationDaemon, openFleetAllocations, type AllocationIdentity } from "./fleet-fixture-allocations.ts";

const exec = promisify(execFile);
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const digest = /^[0-9a-f]{64}$/u;
const imageId = /^sha256:[0-9a-f]{64}$/u;
const fixtureLabel = "momo.fleet-store-fresh";
const test = "scripts/platform-runtime/fleet-store-fresh-fixture.node-test.ts";
const reopenTest = "scripts/platform-runtime/fleet-store-reopen-fixture.node-test.ts";
const writer = "scripts/platform-runtime/fleet-store-fresh-writer.cc";
const probe = "scripts/platform-runtime/fleet-store-fresh-fsync.c";
const sources = [test, reopenTest, writer, probe, "packages/platform-contracts/src/fleet-command-fingerprint.ts", ...["fleet", "fleet-store", "fleet-empty-bootstrap", "fleet-bootstrap", "fleet-publication",
  "fleet-publication-history", "fleet-registry", "fleet-registry-claim", "fleet-journal-record", "fleet-journal"].map(name => `server/${name}.ts`)];
const here = fileURLToPath(import.meta.url);
const root = realpathSync(new URL("../../", import.meta.url));
const safe = ["--pull=never", "--network", "none", "--ipc", "private", "--user", "0:0", "--read-only", "--cap-drop", "ALL",
  "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "512m", "--cpus", "1", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,mode=0700"];
const storeMount = "rw,noexec,nosuid,nodev,strictatime,mode=0700";
const targetMounts = ["/etc/openmausbot", "/var/lib/openmausbot"];
const mount = (source: string, target: string, writable = false) => `type=bind,source=${source},target=${target}${writable ? "" : ",readonly"}`;
const privateFile = (path: string, content: Uint8Array | string) => writeFileSync(path, content, { mode: 0o600, flag: "wx" });

type Inputs = {
  dockerPath: string; dockerEndpoint: string; compilerImage: string; runtimeImage: string; architecture: "arm64" | "x64";
  readerDirectory: string; readerSha256: string;
};
type ContainerInfo = {
  Id: string; Name: string; Image: string; Path: string; Args: string[];
  Config: { Labels: Record<string, string>; User: string };
  HostConfig: { Privileged: boolean; NetworkMode: string; IpcMode: string; PidMode: string; ReadonlyRootfs: boolean;
    CapAdd: string[] | null; CapDrop: string[]; SecurityOpt: string[]; Tmpfs: Record<string, string> };
  Mounts: { Type: string; Source: string; Destination: string; RW: boolean }[];
  State: { Running: boolean; ExitCode: number };
};

function inputs(raw: Uint8Array): Inputs {
  assert.ok(raw.length <= 8192);
  const input = JSON.parse(Buffer.from(raw).toString("utf8")) as Inputs;
  assert.deepEqual(Object.keys(input).sort(), ["architecture", "compilerImage", "dockerEndpoint", "dockerPath", "readerDirectory", "readerSha256", "runtimeImage"]);
  for (const path of [input.dockerPath, input.readerDirectory]) assert.ok(isAbsolute(path) && realpathSync(path) === path);
  assert.match(input.dockerEndpoint, /^unix:\/\/[A-Za-z0-9_./-]+$/u);
  assert.match(input.compilerImage, imageId);
  assert.match(input.runtimeImage, imageId);
  assert.match(input.readerSha256, digest);
  assert.ok(input.architecture === "arm64" || input.architecture === "x64");
  return input;
}

function validateContainer(state: ContainerInfo, id: string, identity: AllocationIdentity, image: string,
  entrypoint: string, args: readonly string[], source: string, output?: string) {
  assert.equal(state.Id, id);
  assert.equal(state.Name, `/${identity.name}`);
  assert.equal(state.Image, image);
  assert.equal(state.Path, entrypoint);
  assert.deepEqual(state.Args, args);
  assert.equal(state.Config.Labels["momo.fixture"], fixtureLabel);
  assert.equal(state.Config.Labels["momo.fixture.owner"], identity.owner);
  assert.equal(state.Config.User, "0:0");
  assert.equal(state.HostConfig.Privileged, false);
  assert.equal(state.HostConfig.NetworkMode, "none");
  assert.equal(state.HostConfig.IpcMode, "private");
  assert.equal(state.HostConfig.PidMode, "");
  assert.equal(state.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(state.HostConfig.CapAdd ?? [], []);
  assert.deepEqual(state.HostConfig.CapDrop, ["ALL"]);
  assert.ok(state.HostConfig.SecurityOpt.includes("no-new-privileges"));
  assert.deepEqual(Object.keys(state.HostConfig.Tmpfs).sort(), output ? ["/tmp"] : [...targetMounts, "/tmp"].sort());
  if (!output) for (const target of targetMounts) assert.equal(state.HostConfig.Tmpfs[target], storeMount);
  const binds = state.Mounts.filter(item => item.Type === "bind");
  assert.deepEqual(binds.map(({ Source, Destination, RW }) => ({ Source, Destination, RW })).sort((a, b) => a.Destination.localeCompare(b.Destination)),
    [{ Source: source, Destination: "/fixture", RW: false }, ...(output ? [{ Source: output, Destination: "/output", RW: true }] : [])]);
  assert.ok(state.Mounts.every(item => item.Type === "bind" || item.Type === "tmpfs"));
}

async function main() {
  const [mode, path] = process.argv.slice(2);
  assert.ok((mode === "run" || mode === "recover") && path && process.argv.length === 4,
    "Usage: node fleet-store-fresh-fixture.ts run <input.json> | recover <evidence-directory>");
  const recovery = mode === "recover";
  let evidence: string;
  if (recovery) evidence = realpathSync(path);
  else evidence = mkdtempSync(join(realpathSync(tmpdir()), "momo-fleet-fresh-evidence-"));
  const raw = readFileSync(recovery ? join(evidence, "inputs.json") : path);
  const selected = inputs(raw);
  const { dockerPath, dockerEndpoint, compilerImage, runtimeImage, architecture, readerDirectory, readerSha256 } = selected;
  const owner = randomUUID();
  const abort = new AbortController();
  const interrupt = () => abort.abort();
  const cliHome = join(evidence, "cli-home");
  if (!recovery) {
    mkdirSync(cliHome, { mode: 0o700 });
    privateFile(join(evidence, "inputs.json"), raw);
  }
  const call = (args: string[], timeout = 10_000, cleanup = false) => exec(dockerPath, ["--host", dockerEndpoint, ...args], {
    timeout, encoding: "utf8", maxBuffer: 512 * 1024, signal: cleanup ? undefined : abort.signal,
    env: { HOME: cliHome, DOCKER_CONFIG: cliHome, PATH: "/usr/bin:/bin", LANG: "C" },
  });
  const daemon = dockerAllocationDaemon(call);
  const journal = openFleetAllocations(evidence, { fixture: fixtureLabel, dockerPath, dockerEndpoint, admissionSha256: hash(raw),
    fixtureSourceSha256: hash(readFileSync(here)), allocationHelperSha256: hash(readFileSync(new URL("./fleet-fixture-allocations.ts", import.meta.url))) }, recovery ? undefined : { owner });
  console.log(evidence);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const source = join(evidence, "source"), output = join(evidence, "output");
  const scenarios = ["reopen-owner", "reopen", "reopen-prepared", "reopen-corrupt", "reopen-jobs", "reopen-lock", "success", "namespace", "prepared", "genesis", "committed"];

  async function execute(scenario: string, image: string, entrypoint: string, args: string[], build = false) {
    let requested: AllocationIdentity | undefined;
    try {
      const allocation = await journal.create(scenario, async identity => {
        requested = identity;
        const created = await call(["create", ...safe, "--name", identity.name, "--label", `momo.fixture=${identity.fixture}`,
          "--label", `momo.fixture.owner=${identity.owner}`, "--env", "HOME=/tmp", "--env", "TMPDIR=/tmp",
          "--mount", mount(source, "/fixture"), ...(build ? ["--mount", mount(output, "/output", true)] : [
            ...targetMounts.flatMap(path => ["--tmpfs", `${path}:${storeMount}`]), "--env", `MOMO_FLEET_FRESH_OWNER=${identity.owner}`,
            "--env", `MOMO_FLEET_FRESH_CASE=${scenario}`]), "--entrypoint", entrypoint, image, ...args]);
        return created.stdout.trim();
      });
      const id = allocation.witness!.id;
      const before = await daemon.inspect(id) as ContainerInfo;
      validateContainer(before, id, allocation, image, entrypoint, args, source, build ? output : undefined);
      privateFile(join(evidence, `${scenario}-container.json`), JSON.stringify({ Id: before.Id, Name: before.Name, Image: before.Image,
        Path: before.Path, Args: before.Args, User: before.Config.User, HostConfig: before.HostConfig, Mounts: before.Mounts }, null, 2));
      journal.phase(allocation.name, "running");
      const completed = await call(["start", "--attach", id], 35_000);
      privateFile(join(evidence, `${scenario}-stdout.txt`), completed.stdout);
      privateFile(join(evidence, `${scenario}-stderr.txt`), completed.stderr);
      const after = await daemon.inspect(id) as ContainerInfo;
      assert.equal(after.State.Running, false);
      assert.equal(after.State.ExitCode, 0);
      privateFile(join(evidence, `${scenario}-exit.json`), JSON.stringify({ id, running: after.State.Running, code: after.State.ExitCode }));
      if (!build) {
        const result = completed.stdout.split("\n").find(line => line.startsWith('{"scenario":'));
        assert.ok(result, "No fixture readback evidence");
        assert.equal(JSON.parse(result).scenario, scenario);
      }
      journal.phase(allocation.name, "exited");
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      privateFile(join(evidence, `${scenario}-failure.json`), JSON.stringify({ error: failure.message, stdout: failure.stdout, stderr: failure.stderr }, null, 2));
      throw error;
    } finally {
      if (requested) await journal.reconcile(requested.name, daemon);
    }
  }

  try {
    if (recovery) await journal.recover(daemon);
    else {
      for (const image of new Set([compilerImage, runtimeImage])) {
        const { stdout } = await call(["image", "inspect", image, "--format", "{{json .}}"]);
        const observed = JSON.parse(stdout) as { Id: string; Os: string; Architecture: string; RootFS: { Layers: unknown[] } };
        assert.equal(observed.Id, image);
        assert.equal(observed.Os, "linux");
        assert.equal(observed.Architecture === "amd64" ? "x64" : observed.Architecture, architecture);
        assert.ok(observed.RootFS.Layers.length > 0);
      }
      mkdirSync(source, { mode: 0o700 });
      mkdirSync(output, { mode: 0o700 });
      const frozen: Record<string, string> = {};
      const stage = (path: string, bytes: Uint8Array, executable = false) => {
        const target = join(source, path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, bytes, { mode: executable ? 0o500 : 0o400, flag: "wx" });
        frozen[path] = hash(bytes);
      };
      for (const path of sources) stage(path, readFileSync(join(root, path)));
      stage("package.json", Buffer.from('{"type":"module"}\n'));
      const slot = `server/native/fleet-store/linux-${architecture}-gnu/`;
      const reader = readFileSync(join(readerDirectory, "fleet-store.node"));
      assert.equal(hash(reader), readerSha256);
      stage(`${slot}fleet-store.node`, reader);
      stage(`${slot}manifest.json`, readFileSync(join(readerDirectory, "manifest.json")));
      await execute("compile", compilerImage, "/bin/sh", ["-ec", `/usr/bin/g++ -std=c++17 -O2 -Wall -Wextra -Werror -o /output/fleet-store-fresh /fixture/${writer}
/usr/bin/gcc -std=c17 -O2 -Wall -Wextra -Werror -shared -fPIC -o /output/fleet-store-fresh-fsync.so /fixture/${probe} -ldl`], true);
      for (const artifact of ["fleet-store-fresh", "fleet-store-fresh-fsync.so"]) stage(`native/${artifact}`, readFileSync(join(output, artifact)), true);
      privateFile(join(evidence, "input-sha256.json"), JSON.stringify(frozen, null, 2));
      for (const scenario of scenarios) await execute(scenario, runtimeImage, "/usr/local/bin/node", ["--test", "--test-isolation=none", `/fixture/${scenario.startsWith("reopen") ? reopenTest : test}`]);
      for (const [path, sha256] of Object.entries(frozen)) assert.equal(hash(readFileSync(join(source, path))), sha256);
    }
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
    try {
      if (journal.records().every(record => record.phase === "removed")) {
        for (const path of [source, output]) rmSync(path, { recursive: true, force: true });
      }
    } finally { journal.close(); }
  }
}

await main();
