import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, copyFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { dockerAllocationDaemon, openFleetAllocations } from "../platform-runtime/fleet-fixture-allocations.ts";
import { digest, ingressServicesSnapshot } from "./ingress-services-snapshot.ts";
import { assertPassingIngressServicesReport, readIngressServicesReport, type IngressServicesMode as Mode, type IngressServicesProfile as Profile } from "./ingress-services-report.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const here = fileURLToPath(new URL("./", import.meta.url));
const nodeImage = "sha256:cd6fb7efa6490f039f3471a189214d5f548c11df1ff9e5b181aa49e22c14383e";
const postgresImage = "sha256:aa6eb304ddb6dd26df23d05db4e5cb05af8951cda3e0dc57731b771e0ef4ab29";
const nativePlatformImage = "sha256:0b2655a9f3793df87b6d5ccecb6938b6fce69ff752bf28eb7db5a3b72021a259";
const nativeConsoleDigest = "5e6fa49ef6331569bcdda19283210b5437569266203b62d1261c5bbc72c9020f";
const nativeCaddyfileDigest = "6880eefaca81261dbcba9f1bbc6328af1741925d6117aa346d777f3a2988bf4d";
const nativeGatewayImage = "sha256:8f95b2d6cc052250e82b68d01730ded69c446f38db71ca0fe44a7a15adcbbe44";
const caddyDigest = "6f297c7f4807d9e4d54137de4dc26fe51e9ddf9c2dae69bc6762d05330a77984";
const fixtureKind = "momo.ingress-services";
const modes = ["same", "split"] as const satisfies readonly Mode[];
const journals = ["platform-stage", "same-postgres", "same-gateway", "same-services", "split-postgres", "split-gateway", "split-services"] as const;
const imageId = /^sha256:[a-f0-9]{64}$/u;
const endpoint = /^unix:\/\/[A-Za-z0-9_./-]+$/u;
const runnerFiles = ["ingress-services-container.mjs", "ingress-services-platform.mjs", "ingress-services-cases.mjs", "ingress-services-report.ts"] as const;
type Options = { platformImage: string; gatewayImage?: string; consoleOutput?: string; caddyFile?: string; caddyBinary: string; dockerPath: string; dockerEndpoint: string; opensslPath: string };
type Command = { argv: string[]; code: number | null; signal: string | null; stdout: string; stderr: string };
type Inputs = { schemaVersion: 1; owner: string; nodeImage: string; postgresImage: string; platformImage: string; gatewayImage?: string; dockerPath: string; dockerEndpoint: string; launcherSha256: string; allocationHelperSha256: string };
type RecordCommand = (argv: string[], timeout?: number, cleanup?: boolean) => Promise<Command>;
const commandHome = (directory: string) => ({ PATH: "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin", HOME: directory, DOCKER_CONFIG: join(directory, "docker-config") });
const writeJson = (file: string, value: unknown) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
const journalPath = (directory: string, name: typeof journals[number]) => join(directory, name);
const context = (inputs: Inputs, journal: typeof journals[number] | "lifecycle") => ({ fixture: fixtureKind, dockerPath: inputs.dockerPath, dockerEndpoint: inputs.dockerEndpoint,
  admissionSha256: digest(JSON.stringify({ inputs, journal })), fixtureSourceSha256: inputs.launcherSha256, allocationHelperSha256: inputs.allocationHelperSha256 });

async function subprocess(binary: string, argv: string[], directory: string, timeout: number, signal?: AbortSignal): Promise<Command> {
  signal?.throwIfAborted();
  return await new Promise((done, fail) => {
    const child = spawn(binary, argv, { env: commandHome(directory), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", failure: Error | undefined, force: ReturnType<typeof setTimeout> | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      child.kill("SIGTERM"); force = setTimeout(() => child.kill("SIGKILL"), 1000);
    };
    const onAbort = () => stop(new Error("Ingress services fixture interrupted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const collect = (kind: "stdout" | "stderr", bytes: Buffer) => {
      if (stdout.length + stderr.length + bytes.length > 4 * 1024 * 1024) { stop(new Error("Fixture command output limit exceeded")); return; }
      if (kind === "stdout") stdout += bytes.toString("utf8"); else stderr += bytes.toString("utf8");
    };
    child.stdout.on("data", bytes => collect("stdout", bytes)); child.stderr.on("data", bytes => collect("stderr", bytes));
    child.once("error", error => { failure ??= error; });
    const timer = setTimeout(() => stop(new Error("Fixture command deadline exceeded")), timeout);
    child.once("close", (code, signalValue) => {
      clearTimeout(timer); clearTimeout(force); signal?.removeEventListener("abort", onAbort);
      const receipt = { argv, code, signal: signalValue, stdout, stderr };
      if (failure || code !== 0) fail(Object.assign(failure ?? new Error("Fixture command failed"), { receipt }));
      else done(receipt);
    });
  });
}

function dockerCalling(directory: string, inputs: Inputs, records: Command[], signal?: AbortSignal, secrets: string[] = []): RecordCommand {
  function record(value: Command) {
    const sanitized = (text: string) => secrets.reduce((output, secret) => output.replaceAll(secret, "[fixture secret redacted]"), text);
    records.push({ ...value, argv: value.argv.map(sanitized), stdout: sanitized(value.stdout), stderr: sanitized(value.stderr) });
  }
  return async (args, timeout = 30_000, cleanup = false) => {
    try {
      const value = await subprocess(inputs.dockerPath, ["--host", inputs.dockerEndpoint, ...args], directory, timeout, cleanup ? undefined : signal);
      record(value); return value;
    } catch (error) {
      if (error && typeof error === "object" && "receipt" in error) record(error.receipt as Command);
      throw error;
    }
  };
}

async function qualifiedDockerImage(docker: RecordCommand, id: string) {
  assert.match(id, imageId);
  const image = JSON.parse((await docker(["image", "inspect", id, "--format", "{{json .}}"])).stdout);
  assert.equal(image.Id, id); assert.equal(image.Os, "linux"); assert.equal(image.Architecture, "arm64");
  for (const volume of Object.keys(image.Config?.Volumes ?? {})) assert.ok(id === postgresImage && volume === "/var/lib/postgresql", "Unexpected anonymous volume declaration");
}

const commonContainerOptions = ["--pull=never", "--ipc", "private", "--read-only", "--security-opt", "no-new-privileges", "--pids-limit", "96", "--memory", "1g", "--cpus", "2"];

async function ownedContainer(docker: RecordCommand, identity: { name: string; owner: string }, id: string, image: string, network: string, allowedMounts: readonly string[]) {
  const actual = JSON.parse((await docker(["inspect", "--type", "container", id, "--format", "{{json .}}"])).stdout);
  assert.equal(actual.Id, id); assert.equal(actual.Name, `/${identity.name}`); assert.equal(actual.Image, image);
  assert.equal(actual.Config.Labels["momo.fixture.owner"], identity.owner); assert.equal(actual.Config.Labels["momo.fixture"], fixtureKind);
  const config = actual.HostConfig;
  assert.equal(config.NetworkMode, network); assert.equal(config.ReadonlyRootfs, true); assert.equal(config.Privileged, false);
  assert.ok(!config.PublishAllPorts && !Object.keys(config.PortBindings ?? {}).length && !config.VolumesFrom?.length);
  assert.deepEqual(actual.Mounts.map((mount: { Destination: string }) => mount.Destination).sort(), [...allowedMounts].sort());
  if (allowedMounts.includes("/fixture")) {
    const bind = actual.Mounts.find((mount: { Destination: string }) => mount.Destination === "/fixture");
    assert.equal(bind.Type, "bind"); assert.equal(bind.RW, false);
  }
}

async function removed(directory: string, journal: typeof journals[number]): Promise<boolean> {
  try {
    const data = JSON.parse(await readFile(join(journalPath(directory, journal), "allocations.json"), "utf8")) as { allocations: { phase: string }[] };
    return data.allocations.every(item => item.phase === "removed");
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return true; throw error; }
}

async function runOwned<T>(directory: string, inputs: Inputs, journal: typeof journals[number], docker: RecordCommand,
  build: (identity: { name: string; owner: string; fixture: string }) => string[], action: (name: string, id: string, allocator: ReturnType<typeof openFleetAllocations>) => Promise<T>,
  after: readonly (typeof journals[number])[] = []): Promise<T> {
  const destination = journalPath(directory, journal);
  await mkdir(destination, { mode: 0o700 });
  const allocator = openFleetAllocations(destination, context(inputs, journal), { owner: inputs.owner });
  let failure: unknown, value: T | undefined;
  try {
    const allocation = await allocator.create(journal, async identity => (await docker(["create", ...commonContainerOptions, "--name", identity.name,
      "--label", `momo.fixture=${identity.fixture}`, "--label", `momo.fixture.owner=${identity.owner}`, ...build(identity)])).stdout.trim());
    value = await action(allocation.name, allocation.witness!.id, allocator);
  } catch (error) { failure = error; }
  finally {
    try {
      for (const dependant of after) assert.ok(await removed(directory, dependant), "Retaining the namespace owner until its peer is removed");
      await allocator.recover(dockerAllocationDaemon(docker));
    }
    catch (cleanup) { failure = failure ? new AggregateError([failure, cleanup], `Scenario ${journal} and exact-ID cleanup failed`) : cleanup; }
    allocator.close();
  }
  if (failure) throw failure;
  return value as T;
}

async function readyPostgres(docker: RecordCommand, id: string) {
  const deadline = Date.now() + 26_000;
  for (;;) {
    try {
      const ready = await docker(["exec", "--user", "postgres", id, "pg_isready", "-q", "-h", "127.0.0.1", "-p", "5432", "-U", "momo_fixture", "-d", "momo_fixture"], 4000);
      assert.equal(ready.code, 0); return;
    } catch (error) {
      if (Date.now() >= deadline) throw new Error("Disposable PostgreSQL never became ready", { cause: error });
      await delay(200);
    }
  }
}

type ModeContext = { directory: string; fixture: string; inputs: Inputs; docker: RecordCommand; mode: Mode; secrets: string[] };

async function runServiceSide({ directory, fixture, inputs, docker, mode }: ModeContext, postgresId: string, profile: Profile) {
  return await runOwned(directory, inputs, `${mode}-services`, docker, identity => ["--network", `container:${postgresId}`, "--cap-drop", "ALL",
    "--tmpfs", "/tmp:rw,nosuid,nodev,mode=0700,size=64m", "--env", "HOME=/tmp/home", "--env", `MOMO_INGRESS_FIXTURE_OWNER=${identity.owner}`,
    "--mount", `type=bind,source=${fixture},target=/fixture,readonly`, "--entrypoint", "/usr/local/bin/node", nodeImage, "--experimental-strip-types", "/fixture/ingress-services-container.mjs", mode, profile],
  async (name, id, allocator) => {
    await ownedContainer(docker, { name, owner: inputs.owner }, id, nodeImage, `container:${postgresId}`, ["/fixture"]);
    allocator.phase(name, "running");
    let run: Command | undefined, failure: unknown;
    try { run = await docker(["start", "--attach", id], profile === "native" ? 110_000 : 49_000); }
    catch (error) { failure = error; if (error && typeof error === "object" && "receipt" in error) run = error.receipt as Command; }
    try {
      if (failure && !run?.stdout.trim()) throw new Error("Missing combined service report", { cause: failure });
      const report = readIngressServicesReport(run?.stdout ?? "", mode, profile);
      if (report.status === "failed") {
        await writeJson(join(directory, `${mode}-failed-report.json`), report);
        assert.ok(failure, "Child exit mismatch");
      }
      if (failure) throw failure;
      const ended = JSON.parse((await docker(["inspect", id, "--format", "{{json .State}}"])).stdout);
      assert.equal(ended.Status, "exited"); assert.equal(ended.ExitCode, 0); assert.equal(ended.OOMKilled, false);
      allocator.phase(name, "exited");
      return report;
    } catch (error) { allocator.phase(name, "scenario-failed"); throw error; }
  });
}

async function createGatewayDatabase(docker: RecordCommand, postgresId: string, password: string) {
  assert.match(password, /^[a-f0-9]{64}$/u);
  const psql = ["exec", "--user", "postgres", postgresId, "psql", "--username=momo_fixture", "--dbname=momo_fixture", "--set=ON_ERROR_STOP=1"];
  await docker([...psql, "--command", `CREATE ROLE momo_native LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${password}'`]);
  await docker([...psql, "--command", "CREATE DATABASE momo_native OWNER momo_native"]);
  await docker([...psql, "--command", "REVOKE CONNECT ON DATABASE momo_fixture FROM PUBLIC; REVOKE CONNECT ON DATABASE momo_native FROM PUBLIC"]);
}

async function runNativeSide(context: ModeContext, postgresId: string) {
  const { directory, fixture, inputs, docker, mode, secrets } = context;
  const gatewayImage = inputs.gatewayImage;
  assert.equal(gatewayImage, nativeGatewayImage);
  const databasePin = randomBytes(32).toString("hex"), management = randomBytes(32).toString("base64url");
  const delivery = randomBytes(32).toString("base64url"), session = randomBytes(32).toString("base64url"), crypto = randomBytes(32).toString("base64url");
  secrets.push(databasePin, management, delivery, session, crypto);
  const settings = join(fixture, "native-credential");
  await writeFile(settings, management, { mode: 0o400, flag: "wx" });
  try {
    await createGatewayDatabase(docker, postgresId, databasePin);
    return await runOwned(directory, inputs, `${mode}-gateway`, docker, () => ["--network", `container:${postgresId}`, "--cap-drop", "ALL",
      "--tmpfs", "/data:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size=16m", "--tmpfs", "/logs:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size=16m",
      "--tmpfs", "/tmp:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size=64m", ...Object.entries({
        HOME: "/tmp", HOST: "127.0.0.1", PORT: "8803", GIN_MODE: "release", DEFAULT_LANGUAGE: "en",
        SQL_DSN: `postgresql://momo_native:${databasePin}@127.0.0.1:5432/momo_native?sslmode=disable`, SESSION_SECRET: session, CRYPTO_SECRET: crypto,
        REDIS_CONN_STRING: "", BATCH_UPDATE_ENABLED: "false", MEMORY_CACHE_ENABLED: "false", DATA_EXPORT_ENABLED: "false", SHUTDOWN_TIMEOUT_SECONDS: "3",
        MOMO_MANAGEMENT_LISTEN: "127.0.0.1:8804", MOMO_MANAGEMENT_SERVICE_ID: "momo-ingress-fixture", MOMO_MANAGEMENT_CREDENTIAL: management, MOMO_MANAGEMENT_DELIVERY_KEY: delivery,
        MOMO_MANAGEMENT_SCOPES: "accounts:read,accounts:write,models:read,keys:read,keys:write,keys:deliver,operations:read,usage:read", MOMO_RECHARGE_ENABLED: "0",
      }).flatMap(([name, value]) => ["--env", `${name}=${value}`]), gatewayImage], async (name, id, allocator) => {
      await ownedContainer(docker, { name, owner: inputs.owner }, id, gatewayImage, `container:${postgresId}`, []);
      allocator.phase(name, "running");
      await docker(["start", id]);
      let report: Awaited<ReturnType<typeof runServiceSide>> | undefined, failure: unknown;
      try { report = await runServiceSide(context, postgresId, "native"); }
      catch (error) { failure = error; }
      if (await removed(directory, `${mode}-services`)) {
        try {
          const before = JSON.parse((await docker(["inspect", id, "--format", "{{json .State}}"], 4000, true)).stdout);
          assert.equal(before.Status, "running", "Gateway must still be running after its dependent finishes");
          await docker(["stop", "--time", "8", id], 12_000, true);
          const gatewayExit = (await docker(["wait", id], 4000, true)).stdout.trim();
          const ended = JSON.parse((await docker(["inspect", id, "--format", "{{json .State}}"], 4000, true)).stdout);
          assert.equal(gatewayExit, "0"); assert.equal(ended.Status, "exited"); assert.equal(ended.ExitCode, 0); assert.equal(ended.OOMKilled, false);
          allocator.phase(name, "exited");
          if (report) report = { ...report, gateway: { code: 0, containerId: id } };
        } catch (error) { failure = failure ? new AggregateError([failure, error], "Native services and gateway stop failed") : error; }
        finally { await docker(["logs", id], 5000, true); }
      } else {
        failure ??= new Error("Cannot stop the gateway while its fixture peer remains");
      }
      if (failure) throw failure;
      assert.ok(report);
      return report;
    }, [`${mode}-services`]);
  } finally { if (await removed(directory, `${mode}-gateway`) && await removed(directory, `${mode}-services`)) await rm(settings, { force: true }); }
}

async function runMode(context: ModeContext) {
  const { directory, fixture, inputs, docker, mode, secrets } = context;
  const password = randomBytes(32).toString("hex"); secrets.push(password);
  const passwordPath = join(fixture, "postgres-pass");
  await writeFile(passwordPath, password, { mode: 0o400, flag: "wx" });
  try {
    const report = await runOwned(directory, inputs, `${mode}-postgres`, docker, () => ["--network", "none", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "DAC_OVERRIDE",
      "--cap-add", "SETGID", "--cap-add", "SETUID", "--cap-add", "FOWNER", "--tmpfs", "/var/lib/postgresql:rw,nosuid,nodev,size=256m",
      "--tmpfs", "/var/run/postgresql:rw,nosuid,nodev,size=8m", "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m",
      "--env", "HOME=/tmp", "--env", "POSTGRES_USER=momo_fixture", "--env", "POSTGRES_DB=momo_fixture", "--env", `POSTGRES_PASSWORD=${password}`,
      postgresImage, "postgres", "-c", "listen_addresses=127.0.0.1"], async (name, id, allocator) => {
      await ownedContainer(docker, { name, owner: inputs.owner }, id, postgresImage, "none", []);
      allocator.phase(name, "running"); await docker(["start", id]);
      try { await readyPostgres(docker, id); }
      catch (error) { await docker(["logs", id], 5000, true); throw error; }
      return inputs.gatewayImage ? runNativeSide(context, id) : runServiceSide(context, id, "routing");
    }, [`${mode}-services`, `${mode}-gateway`]);
    assertPassingIngressServicesReport(report);
    await writeJson(join(directory, `${mode}-report.json`), report);
  } finally { if (await removed(directory, `${mode}-postgres`)) await rm(passwordPath, { force: true }); }
}

async function recoveryInputs(directory: string): Promise<Inputs> {
  const stat = await lstat(directory);
  assert.equal(directory, await realpath(directory)); assert.ok(stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0);
  const source = join(directory, "inputs.json"), record = await lstat(source);
  assert.ok(record.isFile() && record.nlink === 1 && record.uid === process.getuid?.() && (record.mode & 0o077) === 0 && record.size < 8192);
  const inputs = JSON.parse(await readFile(source, "utf8")) as Inputs;
  assert.equal(inputs.schemaVersion, 1); assert.equal(inputs.nodeImage, nodeImage); assert.equal(inputs.postgresImage, postgresImage);
  assert.match(inputs.platformImage, imageId); assert.match(inputs.dockerEndpoint, endpoint); assert.ok(isAbsolute(inputs.dockerPath));
  if (inputs.gatewayImage !== undefined) {
    assert.equal(inputs.gatewayImage, nativeGatewayImage);
    assert.equal(inputs.platformImage, nativePlatformImage);
  }
  assert.equal(inputs.allocationHelperSha256, digest(await readFile(join(root, "scripts/platform-runtime/fleet-fixture-allocations.ts"))));
  return inputs;
}

export async function recoverIngressServices(directory: string) {
  const inputs = await recoveryInputs(directory), commands: Command[] = [], secrets: string[] = [];
  const lifecycle = openFleetAllocations(directory, context(inputs, "lifecycle"));
  try {
  const password = await readFile(join(directory, "fixture", "postgres-pass"), "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
  if (password) secrets.push(password);
  const management = await readFile(join(directory, "fixture", "native-credential"), "utf8").catch(error => { if (error.code === "ENOENT") return ""; throw error; });
  if (management) secrets.push(management);
  const daemon = dockerAllocationDaemon(dockerCalling(directory, inputs, commands, undefined, secrets));
  const failures: unknown[] = [];
  for (const name of [...journals].reverse()) {
    const path = journalPath(directory, name);
    const exists = await lstat(path).catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (!exists) continue;
    const allocator = openFleetAllocations(path, context(inputs, name));
    try { await allocator.recover(daemon); }
    catch (error) { failures.push(error); if (name.endsWith("-services") || name.endsWith("-gateway")) break; }
    finally { allocator.close(); }
  }
  await writeJson(join(directory, `recovery-${randomUUID()}.json`), commands);
  if (failures.length) throw new AggregateError(failures, "Fixture exact-ID recovery incomplete");
  await rm(join(directory, "fixture", "postgres-pass"), { force: true });
  await rm(join(directory, "fixture", "native-credential"), { force: true });
  await rm(join(directory, "fixture", "tls.key"), { force: true });
  } finally { lifecycle.close(); }
}

export async function runIngressServices(options: Options): Promise<string> {
  assert.match(options.platformImage, imageId); assert.match(options.dockerEndpoint, endpoint);
  if (options.gatewayImage !== undefined) {
    assert.equal(options.gatewayImage, nativeGatewayImage, "Supply the pinned local native gateway candidate");
    assert.equal(options.platformImage, nativePlatformImage, "Supply the pinned local native platform candidate");
  }
  for (const path of [options.dockerPath, options.caddyBinary, options.opensslPath]) assert.ok(isAbsolute(path));
  const binary = await lstat(options.caddyBinary);
  assert.ok(binary.isFile() && binary.nlink === 1 && binary.size < 64 * 1024 * 1024);
  assert.equal(digest(await readFile(options.caddyBinary)), caddyDigest, "Expected the qualified Caddy binary");
  if (options.caddyFile) assert.ok(isAbsolute(options.caddyFile));
  const consoleSource = await realpath(options.consoleOutput ?? join(root, "apps/console/.output"));
  assert.ok((await lstat(join(consoleSource, "server/index.mjs"))).isFile(), "Expected a built Nuxt output");
  const consoleBefore = await ingressServicesSnapshot(consoleSource);
  if (options.gatewayImage) assert.equal(consoleBefore.sha256, nativeConsoleDigest, "Expected the pinned native fixture console snapshot");
  const directory = await mkdtemp(join(await realpath(tmpdir()), "momo-ingress-services-"));
  await chmod(directory, 0o700);
  process.stdout.write(`Ingress services fixture evidence: ${directory}\n`);
  const fixture = join(directory, "fixture");
  await mkdir(fixture, { mode: 0o700 }); await mkdir(join(directory, "docker-config"), { mode: 0o700 });
  const inputs: Inputs = { schemaVersion: 1, owner: randomUUID(), nodeImage, postgresImage, platformImage: options.platformImage,
    ...(options.gatewayImage ? { gatewayImage: options.gatewayImage } : {}), dockerPath: options.dockerPath,
    dockerEndpoint: options.dockerEndpoint, launcherSha256: digest(await readFile(fileURLToPath(import.meta.url))), allocationHelperSha256: digest(await readFile(join(root, "scripts/platform-runtime/fleet-fixture-allocations.ts"))) };
  await writeJson(join(directory, "inputs.json"), inputs);
  const lifecycle = openFleetAllocations(directory, context(inputs, "lifecycle"), { owner: inputs.owner });
  const records: Command[] = [], secrets: string[] = [], failures: unknown[] = [];
  const stopped = new AbortController();
  const stop = () => stopped.abort(new Error("Ingress service fixture interrupted"));
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  const docker = dockerCalling(directory, inputs, records, stopped.signal, secrets);
  try {
    await cp(consoleSource, join(fixture, "console"), { recursive: true, verbatimSymlinks: true });
    const consoleCopy = await ingressServicesSnapshot(join(fixture, "console"));
    assert.equal(consoleCopy.sha256, consoleBefore.sha256, "Console changed during snapshot");
    assert.equal((await ingressServicesSnapshot(consoleSource)).sha256, consoleBefore.sha256, "Concurrent console rebuild detected");
    await writeJson(join(directory, "console-files.json"), consoleCopy);
    const staged = [...runnerFiles.map(name => [name, join(here, name)] as const), ["ingress-services-models.mjs", join(here, "ingress-services-models.mjs")] as const,
      ["native-upstream.mjs", join(root, "scripts/platform-gateway/upstream.mjs")] as const];
    for (const [name, file] of [["Caddyfile", options.caddyFile ?? join(root, "deploy/platform/Caddyfile")], ["caddy", options.caddyBinary], ...staged]) {
      await copyFile(file!, join(fixture, name!)); await chmod(join(fixture, name!), name === "caddy" ? 0o555 : 0o444);
    }
    assert.equal(digest(await readFile(join(fixture, "caddy"))), caddyDigest, "Caddy binary changed while staging");
    if (inputs.gatewayImage) assert.equal(digest(await readFile(join(fixture, "Caddyfile"))), nativeCaddyfileDigest, "Expected the pinned native fixture Caddyfile");
    records.push(await subprocess(options.opensslPath, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=console.fixture.test",
      "-addext", "subjectAltName=DNS:console.fixture.test,DNS:platform.fixture.test", "-keyout", join(fixture, "tls.key"), "-out", join(fixture, "tls.crt")], directory, 5000, stopped.signal));
    await chmod(join(fixture, "tls.key"), 0o400); await chmod(join(fixture, "tls.crt"), 0o444);
    for (const id of [nodeImage, postgresImage, inputs.platformImage, ...(inputs.gatewayImage ? [inputs.gatewayImage] : [])]) await qualifiedDockerImage(docker, id);
    const platform = join(fixture, "platform"); await mkdir(platform, { mode: 0o700 });
    await runOwned(directory, inputs, "platform-stage", docker, () => ["--network", "none", "--cap-drop", "ALL", inputs.platformImage], async (name, id) => {
      await ownedContainer(docker, { name, owner: inputs.owner }, id, inputs.platformImage, "none", []);
      await docker(["cp", `${id}:/app/.`, platform], 50_000);
    });
    const platformCopy = await ingressServicesSnapshot(platform);
    assert.ok(platformCopy.entries.some(entry => entry.path === "apps/platform/src/server.ts") && platformCopy.entries.some(entry => entry.path === "apps/platform/migrations/0019_workspace_slack_management.sql"));
    await writeJson(join(directory, "platform-files.json"), platformCopy);
    const shaFiles = new Map([["caddy", caddyDigest], ["ingress-services-snapshot.ts", digest(await readFile(join(here, "ingress-services-snapshot.ts")))]]);
    for (const name of ["Caddyfile", "tls.crt", ...staged.map(([name]) => name)]) shaFiles.set(name, digest(await readFile(join(fixture, name))));
    await writeJson(join(directory, "frozen-inputs.json"), { ...inputs, fileSha256: Object.fromEntries(shaFiles), platformSnapshotSha256: platformCopy.sha256, consoleSnapshotSha256: consoleCopy.sha256 });
    for (const mode of modes) {
      stopped.signal.throwIfAborted();
      try { await runMode({ directory, fixture, inputs, docker, mode, secrets }); }
      catch (error) { failures.push(error); }
      if (!await removed(directory, `${mode}-services`) || !await removed(directory, `${mode}-gateway`) || !await removed(directory, `${mode}-postgres`)) break;
    }
  } catch (error) { failures.push(error); }
  finally {
    process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop);
    await rm(join(fixture, "tls.key"), { force: true });
    try { await writeJson(join(directory, "commands.json"), records); }
    finally { lifecycle.close(); }
  }
  if (failures.length) throw new AggregateError(failures, `Ingress services fixture failed; use evidence and exact-ID recovery at ${directory}`);
  return directory;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.length === 2 && argv[0] === "--recover") await recoverIngressServices(await realpath(argv[1]!));
  else {
    assert.ok([10, 12, 14, 16].includes(argv.length), "Expected --platform-image sha256:ID --caddy-binary PATH --docker PATH --docker-endpoint unix:///PATH --openssl PATH [--console-output PATH] [--caddyfile PATH] [--gateway-image sha256:ID]");
    const entries = new Map<string, string>();
    for (let i = 0; i < argv.length; i += 2) { assert.ok(!entries.has(argv[i]!)); entries.set(argv[i]!, argv[i + 1]!); }
    assert.ok([...entries.keys()].every(key => ["--platform-image", "--caddy-binary", "--docker", "--docker-endpoint", "--openssl", "--console-output", "--caddyfile", "--gateway-image"].includes(key)));
    await runIngressServices({ platformImage: entries.get("--platform-image") ?? "", caddyBinary: entries.get("--caddy-binary") ?? "", dockerPath: entries.get("--docker") ?? "",
      dockerEndpoint: entries.get("--docker-endpoint") ?? "", opensslPath: entries.get("--openssl") ?? "", consoleOutput: entries.get("--console-output"), caddyFile: entries.get("--caddyfile"), gatewayImage: entries.get("--gateway-image") });
  }
}
