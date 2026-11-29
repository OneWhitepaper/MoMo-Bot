import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dockerAllocationDaemon, openFleetAllocations, type AllocationIdentity } from "./fleet-fixture-allocations.ts";

const exec = promisify(execFile);
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const fixture = "momo.fleet-fresh-install";
const here = fileURLToPath(import.meta.url), root = realpathSync(new URL("../../", import.meta.url));
const sourceNames = ["native/fleet-install/fleet-install.cc", "scripts/platform-runtime/fleet-fresh-install.node-test.ts",
  "packages/platform-contracts/src/fleet-command-fingerprint.ts", ...["fleet", "fleet-bootstrap", "fleet-empty-bootstrap", "fleet-publication",
    "fleet-publication-history", "fleet-registry", "fleet-registry-claim", "fleet-journal-record", "fleet-journal", "fleet-lifecycle",
    "fleet-store-owner-native", "fleet-store-session", "fleet-store-retention", "fleet-owned-supervisor", "fleet-owned-worker", "fleet-owned-worker-protocol",
    "fleet-fresh-authority", "fleet-fresh-install", "fleet-fresh-parent", "fleet-fresh-worker-session"].map(name => `server/${name}.ts`)];
type Inputs = { dockerPath: string; dockerEndpoint: string; runtimeImage: string;
  architecture: "arm64" | "x64"; ownerArtifact: string; compilerImage: string };
type Container = { Id: string; Name: string; Image: string; Path: string; Args: string[]; Config: { User: string; Labels: Record<string, string> };
  HostConfig: { NetworkMode: string; IpcMode: string; PidMode: string; ReadonlyRootfs: boolean; Privileged: boolean;
    CapAdd: string[] | null; CapDrop: string[]; SecurityOpt: string[]; Tmpfs: Record<string, string> };
  Mounts: { Type: string; Source: string; Destination: string; RW: boolean }[]; State: { Running: boolean; ExitCode: number } };
const bind = (source: string, destination: string, writable = false) => `type=bind,source=${source},target=${destination}${writable ? "" : ",readonly"}`;
const privateFile = (path: string, bytes: string | Uint8Array) => writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });

async function main() {
  const [mode, path, destination] = process.argv.slice(2);
  assert.ok(mode === "run" ? path && destination && process.argv.length === 5 : mode === "recover" && path && process.argv.length === 4,
    "Usage: node fleet-fresh-install-fixture.ts run <input.json> <new-evidence-directory> | recover <evidence-directory>");
  const recovery = mode === "recover";
  if (!recovery) { assert.ok(isAbsolute(destination!)); mkdirSync(destination!, { mode: 0o700 }); }
  const evidence = realpathSync(recovery ? path : destination!);
  const raw = readFileSync(recovery ? join(evidence, "inputs.json") : path);
  assert.ok(raw.length <= 8192);
  const selected = JSON.parse(raw.toString("utf8")) as Inputs;
  assert.deepEqual(Object.keys(selected).sort(), ["architecture", "compilerImage", "dockerEndpoint", "dockerPath", "ownerArtifact", "runtimeImage"]);
  for (const name of ["dockerPath", "ownerArtifact"] as const) assert.ok(isAbsolute(selected[name]) && realpathSync(selected[name]) === selected[name]);
  assert.match(selected.dockerEndpoint, /^unix:\/\/[A-Za-z0-9_./-]+$/u);
  for (const image of [selected.runtimeImage]) assert.match(image, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(selected.architecture, "arm64");
  const cliHome = join(evidence, "cli-home"), source = join(evidence, "source"), output = join(evidence, "output");
  if (!recovery) {
    for (const directory of [cliHome, source, output]) mkdirSync(directory, { mode: 0o700 });
    privateFile(join(evidence, "inputs.json"), raw);
  }
  const abort = new AbortController(), interrupt = () => abort.abort();
  const call = (args: string[], timeout = 20_000, cleanup = false) => exec(selected.dockerPath, ["--host", selected.dockerEndpoint, ...args], {
    timeout, maxBuffer: 1024 * 1024, encoding: "utf8", signal: cleanup ? undefined : abort.signal,
    env: { HOME: cliHome, DOCKER_CONFIG: cliHome, PATH: "/usr/bin:/bin", LANG: "C" },
  });
  const daemon = dockerAllocationDaemon(call);
  const journal = openFleetAllocations(evidence, { fixture, dockerPath: selected.dockerPath, dockerEndpoint: selected.dockerEndpoint,
    admissionSha256: hash(raw), fixtureSourceSha256: hash(readFileSync(here)),
    allocationHelperSha256: hash(readFileSync(new URL("./fleet-fixture-allocations.ts", import.meta.url))) }, recovery ? undefined : { owner: randomUUID() });
  process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
  console.log(evidence);
  const frozen: Record<string, string> = {};
  const stage = (name: string, bytes: Uint8Array) => {
    const target = join(source, name);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, bytes, { mode: 0o400, flag: "wx" }); frozen[name] = hash(bytes);
  };
  async function execute(scenario: string, image: string, entrypoint: string, args: string[], build = false) {
    let requested: AllocationIdentity | undefined;
    try {
      const mounts = [{ Source: source, Destination: "/fixture", RW: false }, ...(build ? [{ Source: output, Destination: "/output", RW: true }] : [])];
      const allocation = await journal.create(scenario, async identity => {
        requested = identity;
        const result = await call(["create", "--pull=never", "--network", "none", "--ipc", "private", "--user", "0:0",
          ...(build ? ["--read-only"] : []), "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64",
          "--memory", "512m", "--cpus", "1", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,mode=0700",
          "--name", identity.name, "--label", `momo.fixture=${identity.fixture}`, "--label", `momo.fixture.owner=${identity.owner}`,
          "--env", "HOME=/tmp", "--env", "TMPDIR=/tmp", "--env", `MOMO_FLEET_FRESH_INSTALL_FIXTURE=${identity.owner}`,
          ...mounts.flatMap(item => ["--mount", bind(item.Source, item.Destination, item.RW)]), "--entrypoint", entrypoint, image, ...args]);
        return result.stdout.trim();
      });
      const id = allocation.witness!.id, before = await daemon.inspect(id) as Container;
      assert.equal(before.Id, id); assert.equal(before.Name, `/${allocation.name}`); assert.equal(before.Image, image);
      assert.equal(before.Path, entrypoint); assert.deepEqual(before.Args, args); assert.equal(before.Config.User, "0:0");
      assert.equal(before.Config.Labels["momo.fixture"], fixture); assert.equal(before.Config.Labels["momo.fixture.owner"], allocation.owner);
      const host = before.HostConfig;
      assert.equal(host.Privileged, false); assert.equal(host.NetworkMode, "none"); assert.equal(host.IpcMode, "private");
      assert.equal(host.PidMode, ""); assert.equal(host.ReadonlyRootfs, build); assert.deepEqual(host.CapAdd ?? [], []);
      assert.deepEqual(host.CapDrop, ["ALL"]); assert.ok(host.SecurityOpt.includes("no-new-privileges"));
      assert.deepEqual(host.Tmpfs, { "/tmp": "rw,noexec,nosuid,nodev,mode=0700" });
      assert.deepEqual(before.Mounts.filter(item => item.Type === "bind").map(({ Source, Destination, RW }) => ({ Source, Destination, RW }))
        .sort((a, b) => a.Destination.localeCompare(b.Destination)), mounts.sort((a, b) => a.Destination.localeCompare(b.Destination)));
      assert.ok(before.Mounts.every(item => item.Type === "bind" || item.Type === "tmpfs"));
      privateFile(join(evidence, `${scenario}-container.json`), JSON.stringify(before, null, 2));
      journal.phase(allocation.name, "running");
      const completed = await call(["start", "--attach", id], 50_000);
      privateFile(join(evidence, `${scenario}-stdout.txt`), completed.stdout); privateFile(join(evidence, `${scenario}-stderr.txt`), completed.stderr);
      const after = await daemon.inspect(id) as Container;
      privateFile(join(evidence, `${scenario}-exit.json`), JSON.stringify({ id, running: after.State.Running, code: after.State.ExitCode }));
      assert.equal(after.State.Running, false); assert.equal(after.State.ExitCode, 0);
      const observations = completed.stdout.split("\n").filter(item => item.startsWith('{"freshInstallObservation":')).map(item => JSON.parse(item));
      assert.equal(observations.length, build ? 0 : 18);
      if (!build) privateFile(join(evidence, "observations.json"), JSON.stringify(observations, null, 2));
      journal.phase(allocation.name, "exited");
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      privateFile(join(evidence, `${scenario}-failure.json`), JSON.stringify({ message: failure.message, stdout: failure.stdout, stderr: failure.stderr }, null, 2));
      throw error;
    } finally { if (requested) await journal.reconcile(requested.name, daemon); }
  }
  try {
    if (recovery) await journal.recover(daemon);
    else {
      for (const image of new Set([selected.compilerImage, selected.runtimeImage])) {
        const observed = JSON.parse((await call(["image", "inspect", image, "--format", "{{json .}}"])).stdout);
        assert.equal(observed.Id, image); assert.equal(observed.Os, "linux");
        assert.equal(observed.Architecture === "amd64" ? "x64" : observed.Architecture, selected.architecture);
        assert.ok(observed.RootFS.Layers.length > 0);
      }
      for (const name of sourceNames) stage(name, readFileSync(join(root, name)));
      stage("package.json", Buffer.from('{"type":"module"}\n'));
      const slot = `server/native/fleet-store-owner/linux-${selected.architecture}-gnu/`;
      const manifest = JSON.parse(readFileSync(join(selected.ownerArtifact, "manifest.json"), "utf8"));
      assert.equal(manifest.kind, "momo.fleet-store.owner"); assert.equal(manifest.architecture, selected.architecture);

      assert.equal(manifest.binarySha256, hash(readFileSync(join(selected.ownerArtifact, "fleet-store-owner.node"))));
      for (const name of ["fleet-store-owner.node", "manifest.json"]) stage(slot + name, readFileSync(join(selected.ownerArtifact, name)));
      await execute("compile", selected.compilerImage, "/usr/bin/g++", ["-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", "-o", "/output/fleet-install", "/fixture/native/fleet-install/fleet-install.cc"], true);
      const installer = readFileSync(join(output, "fleet-install"));
      const installSlot = "server/native/fleet-install/linux-arm64-gnu/";
      stage(installSlot + "fleet-install", installer);
      stage(installSlot + "manifest.json", Buffer.from(JSON.stringify({ kind: "momo.fleet-install", version: 1, architecture: selected.architecture,
        binarySha256: hash(installer), sourceSha256: frozen["native/fleet-install/fleet-install.cc"] }) + "\n"));
      const { chmodSync } = await import("node:fs"); chmodSync(join(source, installSlot + "fleet-install"), 0o500);
      privateFile(join(evidence, "input-sha256.json"), JSON.stringify(frozen, null, 2));
      await execute("fresh-install", selected.runtimeImage, "/usr/local/bin/node", ["--test", "--test-isolation=none",
        "/fixture/scripts/platform-runtime/fleet-fresh-install.node-test.ts"]);
      for (const [name, digest] of Object.entries(frozen)) assert.equal(hash(readFileSync(join(source, name))), digest);
      privateFile(join(evidence, "result.json"), JSON.stringify({ status: "passed", architecture: selected.architecture,
        productionSupplierEnabled: false, childLifetimeMeasured: true, legacyRetirementMeasured: false, installAdmissionMeasured: true }));
    }
  } finally { process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt); journal.close(); }
}

await main();
