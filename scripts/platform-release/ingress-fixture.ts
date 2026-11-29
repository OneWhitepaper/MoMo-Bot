import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dockerAllocationDaemon, openFleetAllocations } from "../platform-runtime/fleet-fixture-allocations.ts";

const nodeImage = "sha256:88e480776c6149ff1d098cd304f44bf18057fb5d284a3329b78162d29821e28c";
const caddyDigest = "6f297c7f4807d9e4d54137de4dc26fe51e9ddf9c2dae69bc6762d05330a77984";
const root = fileURLToPath(new URL("../../", import.meta.url));
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
type Command = { executable: string; argv: string[]; code: number | null; signal: string | null; stdout: string; stderr: string };
type Inputs = { schemaVersion: 1; owner: string; imageId: string; architecture: string; caddyBinarySha256: string; caddyfileSha256: string; fixtureSha256: string; launcherSha256: string; allocationHelperSha256: string; dockerPath: string; dockerEndpoint: string };

async function command(executable: string, argv: string[], env: NodeJS.ProcessEnv, timeout = 30_000): Promise<Command> {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(executable, argv, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", failure: Error | undefined, force: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error; child.kill("SIGTERM");
      force = setTimeout(() => child.kill("SIGKILL"), 1000);
    };
    const capture = (kind: "stdout" | "stderr", bytes: Buffer) => {
      if (stdout.length + stderr.length + bytes.length > 1024 * 1024) { stop(new Error("Fixture command output limit exceeded")); return; }
      if (kind === "stdout") stdout += bytes.toString("utf8"); else stderr += bytes.toString("utf8");
    };
    child.stdout.on("data", bytes => capture("stdout", bytes));
    child.stderr.on("data", bytes => capture("stderr", bytes));
    const timer = setTimeout(() => stop(new Error("Fixture command deadline exceeded")), timeout);
    child.once("error", error => { failure = error; });
    child.once("close", (code, signal) => {
      clearTimeout(timer); clearTimeout(force);
      const record = { executable, argv, code, signal, stdout, stderr };
      if (failure || code !== 0) reject(Object.assign(failure ?? new Error("Fixture command failed"), { record }));
      else resolveCommand(record);
    });
  });
}

function context(inputs: Inputs) {
  return { fixture: "momo.ingress-routing", dockerPath: inputs.dockerPath, dockerEndpoint: inputs.dockerEndpoint,
    admissionSha256: hash(JSON.stringify(inputs)), fixtureSourceSha256: inputs.launcherSha256, allocationHelperSha256: inputs.allocationHelperSha256 };
}

async function privateInputs(directory: string): Promise<Inputs> {
  assert.ok(isAbsolute(directory) && resolve(directory) === directory && await realpath(directory) === directory);
  const stat = await lstat(directory);
  assert.ok(stat.isDirectory() && stat.uid === process.getuid!() && (stat.mode & 0o077) === 0);
  const file = join(directory, "inputs.json"), data = await lstat(file);
  assert.ok(data.isFile() && data.nlink === 1 && data.uid === process.getuid!() && (data.mode & 0o077) === 0 && data.size < 8192);
  const inputs: Inputs = JSON.parse(await readFile(file, "utf8"));
  assert.equal(inputs.schemaVersion, 1); assert.equal(inputs.imageId, nodeImage); assert.equal(inputs.caddyBinarySha256, caddyDigest);
  assert.ok(isAbsolute(inputs.dockerPath)); assert.match(inputs.dockerEndpoint, /^unix:\/\/[A-Za-z0-9_./-]+$/u);
  assert.equal(inputs.allocationHelperSha256, hash(await readFile(join(root, "scripts/platform-runtime/fleet-fixture-allocations.ts"))));
  return inputs;
}

function dockerCaller(inputs: Inputs, directory: string, records: Command[]) {
  return async (argv: string[], timeout = 30_000) => {
    try {
      const record = await command(inputs.dockerPath, ["--host", inputs.dockerEndpoint, ...argv], {
        PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin", HOME: directory, DOCKER_CONFIG: join(directory, "docker-config"),
      }, timeout);
      records.push(record); return record;
    } catch (error) {
      if (error && typeof error === "object" && "record" in error) records.push(error.record as Command);
      throw error;
    }
  };
}

export async function recoverIngressFixture(directory: string) {
  const inputs = await privateInputs(directory), records: Command[] = [];
  const allocations = openFleetAllocations(directory, context(inputs));
  try { await allocations.recover(dockerAllocationDaemon(dockerCaller(inputs, directory, records))); }
  finally {
    await writeFile(join(directory, `recovery-${randomUUID()}.json`), JSON.stringify({ commands: records, allocations: allocations.records() }, null, 2), { mode: 0o600, flag: "wx" });
    allocations.close();
  }
}

export async function runIngressFixture(options: { caddyBinary: string; dockerPath: string; dockerEndpoint: string; opensslPath: string }): Promise<string> {
  assert.ok(isAbsolute(options.caddyBinary) && isAbsolute(options.dockerPath) && isAbsolute(options.opensslPath));
  assert.match(options.dockerEndpoint, /^unix:\/\/[A-Za-z0-9_./-]+$/u);
  const binary = await lstat(options.caddyBinary);
  assert.ok(binary.isFile() && binary.nlink === 1 && binary.size < 64 * 1024 * 1024);
  assert.equal(hash(await readFile(options.caddyBinary)), caddyDigest, "Expected the qualified Caddy 2.10.2 Linux arm64 binary");
  const directory = await mkdtemp(join(await realpath(tmpdir()), "momo-ingress-fixture-"));
  await chmod(directory, 0o700);
  await mkdir(join(directory, "docker-config"), { mode: 0o700 });
  const fixture = join(directory, "fixture"); await mkdir(fixture, { mode: 0o700 });
  const files = new Map([
    ["caddy", options.caddyBinary], ["Caddyfile", join(root, "deploy/platform/Caddyfile")],
    ["fixture.mjs", join(root, "scripts/platform-release/ingress-routing-fixture.mjs")],
  ]);
  for (const [name, source] of files) { await copyFile(source, join(fixture, name)); await chmod(join(fixture, name), name === "caddy" ? 0o555 : 0o444); }
  const inputs: Inputs = { schemaVersion: 1, owner: randomUUID(), imageId: nodeImage, architecture: "arm64", caddyBinarySha256: caddyDigest,
    caddyfileSha256: hash(await readFile(join(fixture, "Caddyfile"))), fixtureSha256: hash(await readFile(join(fixture, "fixture.mjs"))),
    launcherSha256: hash(await readFile(fileURLToPath(import.meta.url))), allocationHelperSha256: hash(await readFile(join(root, "scripts/platform-runtime/fleet-fixture-allocations.ts"))),
    dockerPath: options.dockerPath, dockerEndpoint: options.dockerEndpoint };
  await writeFile(join(directory, "inputs.json"), JSON.stringify(inputs, null, 2), { mode: 0o600, flag: "wx" });
  process.stdout.write(`Ingress fixture evidence: ${directory}\n`);
  const records: Command[] = [], docker = dockerCaller(inputs, directory, records);
  const allocations = openFleetAllocations(directory, context(inputs), { owner: inputs.owner });
  let failure: unknown;
  try {
    const image = JSON.parse((await docker(["image", "inspect", nodeImage, "--format", "{{json .}}"])).stdout);
    assert.equal(image.Id, nodeImage); assert.equal(image.Os, "linux"); assert.equal(image.Architecture, "arm64");
    records.push(await command(options.opensslPath, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=console.fixture.test",
      "-addext", "subjectAltName=DNS:console.fixture.test,DNS:platform.fixture.test", "-keyout", join(fixture, "tls.key"), "-out", join(fixture, "tls.crt")], { PATH: "/usr/bin:/bin", HOME: directory }));
    await chmod(join(fixture, "tls.key"), 0o400); await chmod(join(fixture, "tls.crt"), 0o444);
    const allocation = await allocations.create("routing", async identity => (await docker(["create", "--pull=never", "--name", identity.name,
      "--label", `momo.fixture=${identity.fixture}`, "--label", `momo.fixture.owner=${identity.owner}`, "--network", "none", "--ipc", "private", "--read-only",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "1g", "--cpus", "2", "--tmpfs", "/tmp:rw,nosuid,nodev,mode=0700",
      "--env", "HOME=/tmp/home", "--env", `MOMO_INGRESS_FIXTURE_OWNER=${identity.owner}`, "--mount", `type=bind,source=${fixture},target=/fixture,readonly`,
      "--entrypoint", "/usr/local/bin/node", nodeImage, "/fixture/fixture.mjs"])).stdout.trim());
    const id = allocation.witness!.id;
    const actual = JSON.parse((await docker(["inspect", "--type", "container", id, "--format", "{{json .}}"])).stdout);
    assert.equal(actual.Id, id); assert.equal(actual.Name, `/${allocation.name}`);
    assert.equal(actual.Config.Labels["momo.fixture.owner"], inputs.owner); assert.equal(actual.Config.Labels["momo.fixture"], "momo.ingress-routing");
    assert.equal(actual.HostConfig.NetworkMode, "none"); assert.equal(actual.HostConfig.ReadonlyRootfs, true);
    allocations.phase(allocation.name, "running");
    const run = await docker(["start", "--attach", id], 60_000);
    const report = JSON.parse(run.stdout.trim()); assert.equal(report.status, "passed");
    assert.equal(report.caddyBinarySha256, caddyDigest); assert.equal(report.caddyfileSha256, inputs.caddyfileSha256);
    const ended = JSON.parse((await docker(["inspect", id, "--format", "{{json .State}}"])).stdout);
    assert.equal(ended.Status, "exited"); assert.equal(ended.ExitCode, 0); assert.equal(ended.OOMKilled, false);
    allocations.phase(allocation.name, "exited");
    await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2), { mode: 0o600, flag: "wx" });
  } catch (error) { failure = error; }
  finally {
    try { await allocations.recover(dockerAllocationDaemon(docker)); }
    catch (cleanup) { failure = failure ? new AggregateError([failure, cleanup], "Fixture and cleanup failed; retain recovery directory") : cleanup; }
    await writeFile(join(directory, "commands.json"), JSON.stringify({ commands: records, allocations: allocations.records() }, null, 2), { mode: 0o600, flag: "wx" });
    allocations.close();
  }
  if (failure) throw new Error(`Ingress fixture failed; evidence and recovery records: ${directory}`, { cause: failure });
  return directory;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.length === 2 && argv[0] === "--recover") await recoverIngressFixture(await realpath(argv[1]!));
  else {
    assert.equal(argv.length, 8, "Expected --caddy-binary PATH --docker PATH --docker-endpoint unix:///PATH --openssl PATH");
    const entries = new Map<string, string>();
    for (let i = 0; i < argv.length; i += 2) { assert.ok(!entries.has(argv[i]!)); entries.set(argv[i]!, argv[i + 1]!); }
    assert.deepEqual([...entries.keys()].sort(), ["--caddy-binary", "--docker", "--docker-endpoint", "--openssl"]);
    await runIngressFixture({ caddyBinary: entries.get("--caddy-binary")!, dockerPath: entries.get("--docker")!, dockerEndpoint: entries.get("--docker-endpoint")!, opensslPath: entries.get("--openssl")! });
  }
}
