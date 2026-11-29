import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, linkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const sha256 = /^[0-9a-f]{64}$/;
const config = "/etc/openmausbot";
const fleet = "/var/lib/openmausbot/.fleet";
const jobs = `${fleet}/jobs`;
const current = `${config}/fleet.json`;
const lock = `${fleet}/host.lock`;
const bootstrapPath = `${fleet}/bootstrap.json`;
const fixtureLabel = "momo.fleet-store-readonly";
const operationId = "020c900e-52be-4fdb-9db5-d6e0be130b31";
const fixtureUuid = "a20c900e-52be-4fdb-9db5-d6e0be130b31";
const genesis = JSON.stringify({ version: 2, revision: 1, hostId: "120c900e-52be-4fdb-9db5-d6e0be130b31", generation: "220c900e-52be-4fdb-9db5-d6e0be130b31", recoveryRequiredJobId: null, domain: "fleet.example", nextPort: 9120, nextUid: 3712, workspaces: {}, tombstones: [] });
const blob = (text: string) => ({ encoding: "base64", byteLength: Buffer.byteLength(text), sha256: hash(text), data: Buffer.from(text).toString("base64") });
const bootstrap = (phase: "prepared" | "committed") => JSON.stringify({ format: "openmausbot.fleet.bootstrap", version: 1, bootstrapId: fixtureUuid, phase, origin: { kind: "empty" }, genesis: blob(genesis) });
const primitiveCases = ["real-held-lock", "fifo-current", "ancestor-type"] as const;
type PrimitiveScenario = typeof primitiveCases[number];
const cases = ["missing-layout", "missing-lock", "empty", "proc-fd-churn", "prepared", "committed", "prepared-unexpected-job", "current-byte-mismatch", "invalid-bootstrap", "invalid-current", "unknown-job", "unknown-private-entry", "partial-temps", "symlink-current", "hardlink-current", "unsafe-current-mode", "unsafe-parent-mode", "registry-byte-limit", "config-name-limit", "jobs-name-limit", "read-eio", "read-eintr", "read-short", "stat-eio", "enumeration-eio", "close-eio", "busy-lock", "lock-drift", "ancestor-drift", "ancestor-metadata-drift", "content-drift", ...primitiveCases] as const;
type Scenario = typeof cases[number];
type Result = { status: "unavailable"; reason: string } | { status: "observed"; bootstrap: string; content: string };
type Admission = { schemaVersion: 1; executionReleased: true; imageId: string; architecture: "arm64" | "x64"; dockerPath: string; dockerEndpoint: string; nodePath: string; packageDirectory: string; packageTreeSha256: string; nativeBinarySha256: string; faultLibrary: string; faultLibrarySha256: string; fixtureSourceSha256: string; allocationHelperSha256: string; evidenceDirectory: string; scenarios: Scenario[] };

function args(argv: string[]) {
  assert.equal(argv.length % 2, 0);
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    assert.ok(["--admission", "--admission-sha256", "--scenario", "--architecture", "--evidence"].includes(argv[index]!));
    assert.ok(!values.has(argv[index]!));
    values.set(argv[index]!, argv[index + 1]!);
  }
  return values;
}

type CommandRecord = {
  stdout: string;
  stderr: string;
  boundaries: string[];
  boundaryPartial: string;
  outputBytes: number;
  boundaryBytes: number;
  truncated: boolean;
  termination: { pid: number | null; exitObserved: boolean; code: number | null; signal: NodeJS.Signals | null; signals: string[]; forcedPipeClose: boolean };
};

async function command(executable: string, argv: string[], options: { env?: NodeJS.ProcessEnv; onBoundary?: (line: string, release: () => void) => void; timeout?: number; signal?: AbortSignal; inheritedFd?: number; exitCode?: number } = {}) {
  return await new Promise<CommandRecord>((done, fail) => {
    const child = (() => {
      try { return spawn(executable, argv, { env: options.env ?? { PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", ...(options.inheritedFd === undefined ? [] : [options.inheritedFd])] }); }
      catch (error) {
        fail(Object.assign(error instanceof Error ? error : new Error("Fixture subprocess spawn failed"), { stdout: "", stderr: "", boundaries: [], boundaryPartial: "", outputBytes: 0, boundaryBytes: 0, truncated: false, termination: { pid: null, exitObserved: false, code: null, signal: null, signals: [], forcedPipeClose: false } }));
        return undefined;
      }
    })();
    if (!child) return;
    const outputLimit = 1024 * 1024, boundaryLimit = 64 * 1024, boundaryCountLimit = 64;
    const output: { stdout: Buffer[]; stderr: Buffer[] } = { stdout: [], stderr: [] };
    const boundaries: string[] = [];
    let retainedBytes = 0, outputBytes = 0, boundaryBytes = 0, partial = "", boundaryCountOverflow = false;
    let failure: Error | undefined, settled = false, exitObserved = false, closed = false;
    let code: number | null = null, signal: NodeJS.Signals | null = null, forcedPipeClose = false;
    const signals: string[] = [];
    let terminateTimer: ReturnType<typeof setTimeout> | undefined;
    let terminalTimer: ReturnType<typeof setTimeout> | undefined;
    const pipes = [child.stdout, child.stderr, child.stdio[3], child.stdio[4]];
    const eventPipe = child.stdio[3] as NodeJS.ReadableStream;
    const releasePipe = child.stdio[4] as NodeJS.WritableStream;
    const snapshot = (): CommandRecord => ({ stdout: Buffer.concat(output.stdout).toString("utf8"), stderr: Buffer.concat(output.stderr).toString("utf8"), boundaries: [...boundaries], boundaryPartial: partial, outputBytes, boundaryBytes, truncated: outputBytes > outputLimit || boundaryBytes > boundaryLimit || boundaryCountOverflow, termination: { pid: child.pid ?? null, exitObserved, code, signal, signals: [...signals], forcedPipeClose } });
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer); clearTimeout(terminateTimer); clearTimeout(terminalTimer);
      options.signal?.removeEventListener("abort", onAbort);
      const record = snapshot();
      for (const pipe of pipes) pipe?.destroy();
      child.unref();
      if (failure || !exitObserved || code !== (options.exitCode ?? 0) || signal || partial) fail(Object.assign(failure ?? new Error(partial ? "Incomplete fixture boundary receipt" : `Fixture subprocess failed (${code ?? signal ?? "unreaped"})`), record));
      else done(record);
    };
    const terminate = (kind: "SIGTERM" | "SIGKILL") => {
      if (exitObserved || !child.pid) return;
      try { signals.push(`${kind}:${child.kill(kind) ? "sent" : "not-sent"}`); }
      catch (error) { signals.push(`${kind}:${error instanceof Error ? error.message : "failed"}`); }
    };
    const stop = (error: Error) => {
      if (settled || failure) return;
      failure = error;
      terminate("SIGTERM");
      terminateTimer = setTimeout(() => { terminate("SIGKILL"); }, 500);
      terminalTimer = setTimeout(() => { forcedPipeClose = !closed; finish(); }, 1500);
    };
    const onAbort = () => stop(new Error("Fixture command interrupted"));
    const timeoutTimer = setTimeout(() => stop(new Error("Fixture subprocess timeout")), options.timeout ?? 20_000);
    const collect = (kind: "stdout" | "stderr", bytes: Buffer) => {
      if (settled) return;
      outputBytes += bytes.length;
      const count = Math.min(bytes.length, outputLimit - retainedBytes);
      if (count > 0) { output[kind].push(Buffer.from(bytes.subarray(0, count))); retainedBytes += count; }
      if (outputBytes > outputLimit) stop(new Error("Fixture output limit"));
    };
    child.stdout!.on("data", bytes => collect("stdout", bytes));
    child.stderr!.on("data", bytes => collect("stderr", bytes));
    for (const pipe of pipes) pipe?.on("error", error => stop(Object.assign(new Error("Fixture subprocess pipe failed"), { cause: error })));
    eventPipe.on("data", (bytes: Buffer) => {
      if (settled || failure) return;
      boundaryBytes += bytes.length;
      const room = Math.max(0, boundaryLimit - (boundaryBytes - bytes.length));
      partial += bytes.subarray(0, room).toString("utf8");
      if (boundaryBytes > boundaryLimit || partial.length > 8192) { stop(new Error("Fixture boundary output limit")); return; }
      let index: number;
      while ((index = partial.indexOf("\n")) >= 0) {
        if (boundaries.length >= boundaryCountLimit) { boundaryCountOverflow = true; stop(new Error("Fixture boundary receipt count limit")); return; }
        const line = partial.slice(0, index); partial = partial.slice(index + 1);
        boundaries.push(line);
        try {
          options.onBoundary?.(line, () => {
            if (settled || failure) throw new Error("Fixture boundary release after command stopped");
            releasePipe.write("1", error => { if (error) stop(Object.assign(new Error("Fixture boundary release failed"), { cause: error })); });
          });
        } catch (error) { stop(error instanceof Error ? error : new Error("Fixture boundary failed")); return; }
      }
    });
    child.on("error", error => { if (!child.pid) exitObserved = true; stop(error); });
    child.on("exit", (value, reason) => { exitObserved = true; code = value; signal = reason; });
    child.on("close", (value, reason) => { closed = true; exitObserved = true; code = value; signal = reason; finish(); });
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
  });
}

function canonical(path: string) { assert.ok(isAbsolute(path)); assert.equal(resolve(path), path); assert.equal(realpathSync(path), path); return path; }
function sealed(path: string, expected: string) { canonical(path); const state = lstatSync(path); assert.ok(state.isFile() && state.nlink === 1 && (state.mode & 0o222) === 0); assert.equal(hash(readFileSync(path)), expected); }
function treeHash(directory: string): string {
  canonical(directory);
  const entries: string[] = [];
  function visit(path: string, name: string) {
    const state = lstatSync(path);
    assert.ok(state.isDirectory() || (state.isFile() && state.nlink === 1));
    if (state.isDirectory()) { entries.push(`d\0${name}\0${state.mode & 0o777}\0`); for (const child of readdirSync(path).sort()) visit(join(path, child), name ? `${name}/${child}` : child); }
    else { assert.ok(state.size <= 128 * 1024 * 1024); entries.push(`f\0${name}\0${state.mode & 0o777}\0${hash(readFileSync(path))}\0`); }
  }
  visit(directory, "");
  return hash(entries.join(""));
}

function hostAdmission(values: Map<string, string>, recovery = false) {
  assert.equal(values.size, recovery ? 3 : 2);
  const admissionPath = canonical(values.get("--admission")!);
  const digest = values.get("--admission-sha256")!;
  assert.match(digest, sha256);
  const raw = readFileSync(admissionPath);
  assert.ok(raw.length <= 16 * 1024);
  assert.equal(hash(raw), digest);
  const admission = JSON.parse(raw.toString("utf8")) as Admission;
  assert.deepEqual(Object.keys(admission).sort(), ["schemaVersion", "executionReleased", "imageId", "architecture", "dockerPath", "dockerEndpoint", "nodePath", "packageDirectory", "packageTreeSha256", "nativeBinarySha256", "faultLibrary", "faultLibrarySha256", "fixtureSourceSha256", "allocationHelperSha256", "evidenceDirectory", "scenarios"].sort());
  assert.equal(admission.schemaVersion, 1); assert.equal(admission.executionReleased, true);
  assert.match(admission.imageId, /^sha256:[0-9a-f]{64}$/);
  assert.ok(["arm64", "x64"].includes(admission.architecture));
  assert.equal(admission.nodePath, "/usr/local/bin/node");
  assert.ok(Array.isArray(admission.scenarios) && admission.scenarios.length > 0 && new Set(admission.scenarios).size === admission.scenarios.length);
  for (const name of admission.scenarios) assert.ok(cases.includes(name));
  for (const value of [admission.packageTreeSha256, admission.nativeBinarySha256, admission.faultLibrarySha256, admission.fixtureSourceSha256, admission.allocationHelperSha256]) assert.match(value, sha256);
  const docker = canonical(admission.dockerPath);
  assert.ok(statSync(docker).isFile());
  assert.match(admission.dockerEndpoint, /^unix:\/\/[A-Za-z0-9_./-]+$/);
  assert.ok(isAbsolute(admission.evidenceDirectory) && resolve(admission.evidenceDirectory) === admission.evidenceDirectory);
  canonical(dirname(admission.evidenceDirectory));
  assert.match(basename(admission.evidenceDirectory), /^momo-fleet-readonly-evidence-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const actualTarget = `linux-${admission.architecture}-gnu`;
  if (!recovery) {
    assert.equal(treeHash(admission.packageDirectory), admission.packageTreeSha256);
    sealed(join(admission.packageDirectory, "dist-server/native/fleet-store", actualTarget, "fleet-store.node"), admission.nativeBinarySha256);
    sealed(admission.faultLibrary, admission.faultLibrarySha256);
  }
  const source = canonical(fileURLToPath(import.meta.url));
  assert.equal(hash(readFileSync(source)), admission.fixtureSourceSha256);
  const allocationHelper = canonical(join(dirname(source), "fleet-fixture-allocations.ts"));
  assert.equal(hash(readFileSync(allocationHelper)), admission.allocationHelperSha256);
  const context = { fixture: fixtureLabel, dockerPath: docker, dockerEndpoint: admission.dockerEndpoint, admissionSha256: digest, fixtureSourceSha256: admission.fixtureSourceSha256, allocationHelperSha256: admission.allocationHelperSha256 };
  return { admissionPath, digest, raw, admission, docker, source, actualTarget, context };
}

async function runHost(values: Map<string, string>) {
  const { admissionPath, digest, raw, admission, docker, source, actualTarget, context } = hostAdmission(values);
  const { openFleetAllocations, dockerAllocationDaemon } = await import("./fleet-fixture-allocations.ts");
  const evidence = admission.evidenceDirectory;
  assert.ok(!existsSync(evidence), `Admission already allocated its evidence directory; use recover for ${evidence}`);
  mkdirSync(evidence, { mode: 0o700 });
  writeFileSync(join(evidence, "admission.json"), raw, { mode: 0o600, flag: "wx" });
  const cliHome = join(evidence, "cli-home"); mkdirSync(cliHome, { mode: 0o700 });
  const runId = randomUUID();
  const controller = new AbortController();
  let interrupted: "SIGINT" | "SIGTERM" | undefined;
  const interrupt = (signal: "SIGINT" | "SIGTERM") => { interrupted ??= signal; controller.abort(); };
  const onInt = () => interrupt("SIGINT"), onTerm = () => interrupt("SIGTERM");
  const dockerCommands: object[] = [];
  const diagnostics = (error: unknown) => {
    const failure = error as Partial<CommandRecord>;
    return { error: error instanceof Error ? error.message : "unknown", stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", boundaries: failure.boundaries ?? [], boundaryPartial: failure.boundaryPartial ?? "", outputBytes: failure.outputBytes ?? 0, boundaryBytes: failure.boundaryBytes ?? 0, truncated: failure.truncated ?? false, termination: failure.termination ?? null };
  };
  const dockerCall = async (argv: string[], timeout = 20_000, cleanup = false) => {
    try {
      if (!cleanup && controller.signal.aborted) throw new Error("Fixture interrupted before command dispatch");
      const result = await command(docker, ["--host", admission.dockerEndpoint, ...argv], { timeout, signal: cleanup ? undefined : controller.signal, env: { PATH: "/usr/bin:/bin", HOME: cliHome, DOCKER_CONFIG: join(cliHome, ".docker") } });
      dockerCommands.push({ argv, cleanup, ...result }); return result;
    } catch (error) { dockerCommands.push({ argv, cleanup, ...diagnostics(error) }); throw error; }
    finally { writeFileSync(join(evidence, "commands.json"), JSON.stringify(dockerCommands, null, 2) + "\n", { mode: 0o600 }); }
  };
  const journal = openFleetAllocations(evidence, context, { owner: runId });
  const daemon = dockerAllocationDaemon(dockerCall);
  const inspect = async (id: string) => JSON.parse((await dockerCall(["inspect", "--type", "container", id, "--format", "{{json .}}"])).stdout);
  const recoveryCommand = [process.execPath, "--experimental-strip-types", source, "recover", "--admission", admissionPath, "--admission-sha256", digest, "--evidence", evidence];
  writeFileSync(join(evidence, "recovery-command.json"), JSON.stringify({ argv: recoveryCommand }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  process.stdout.write(`${JSON.stringify({ runId, evidence, target: actualTarget, recoveryCommand })}\n`);
  process.on("SIGINT", onInt); process.on("SIGTERM", onTerm);
  let runFailure: unknown;
  const cleanupFailures: object[] = [];
  try {
    const image = JSON.parse((await dockerCall(["image", "inspect", admission.imageId, "--format", "{{json .}}"])).stdout);
    assert.equal(image.Id, admission.imageId); assert.equal(image.Os, "linux"); assert.equal(image.Architecture, admission.architecture === "x64" ? "amd64" : "arm64");
    assert.ok(image.Config && typeof image.Config === "object" && !Array.isArray(image.Config) && Object.keys(image.Config).length > 0);
    assert.ok(Array.isArray(image.Config.Env) && image.Config.Env.length > 0 && image.Config.Env.every((value: unknown) => typeof value === "string"));
    assert.ok(Array.isArray(image.Config.Cmd) && image.Config.Cmd.length > 0 && image.Config.Cmd.every((value: unknown) => typeof value === "string"));
    assert.ok(image.RootFS && typeof image.RootFS === "object" && !Array.isArray(image.RootFS));
    assert.equal(image.RootFS.Type, "layers");
    assert.ok(Array.isArray(image.RootFS.Layers) && image.RootFS.Layers.length > 0 && image.RootFS.Layers.every((value: unknown) => typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value)));
    for (const scenario of admission.scenarios) {
      if (controller.signal.aborted) throw new Error("Fixture interrupted before allocation");
      let allocationName: string | undefined;
      try {
        const allocation = await journal.create(scenario, async identity => {
          allocationName = identity.name;
          const created = await dockerCall(["create", "--pull=never", "--name", identity.name, "--label", `momo.fixture=${identity.fixture}`, "--label", `momo.fixture.owner=${identity.owner}`, "--network", "none", "--ipc", "private", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "512m", "--cpus", "1", "--user", "0:0", "--env", `MOMO_FLEET_FIXTURE_OWNER=${runId}`, "--env", "HOME=/tmp/home", "--env", "TMPDIR=/tmp", "--tmpfs", "/tmp:rw,nosuid,nodev,strictatime,mode=0700", "--tmpfs", `${config}:rw,nosuid,nodev,strictatime,mode=0700`, "--tmpfs", "/var/lib/openmausbot:rw,nosuid,nodev,strictatime,mode=0700", "--mount", `type=bind,source=${admission.packageDirectory},target=/package,readonly`, "--mount", `type=bind,source=${source},target=/fixture.ts,readonly`, "--mount", `type=bind,source=${admission.faultLibrary},target=/fault.so,readonly`, "--entrypoint", admission.nodePath, admission.imageId, "--experimental-strip-types", "/fixture.ts", "child", "--scenario", scenario, "--architecture", admission.architecture]);
          return created.stdout.trim();
        });
        const id = allocation.witness!.id;
        const info = await inspect(id);
        assert.equal(info.Id, id); assert.equal(info.Name, `/${allocation.name}`); assert.equal(info.Config.Labels["momo.fixture.owner"], runId); assert.equal(info.Config.Labels["momo.fixture"], fixtureLabel);
        assert.equal(info.HostConfig.NetworkMode, "none"); assert.equal(info.HostConfig.Privileged, false); assert.equal(info.HostConfig.ReadonlyRootfs, true); assert.ok(!["host", "container"].some(value => String(info.HostConfig.PidMode).startsWith(value)));
        journal.phase(allocation.name, "running");
        const result = await dockerCall(["start", "--attach", id], 45_000);
        const exited = await inspect(id); assert.equal(exited.State.Running, false); assert.equal(exited.State.ExitCode, 0);
        const report = JSON.parse(result.stdout.trim()); assert.equal(report.scenario, scenario); assert.equal(report.status, "passed");
        journal.phase(allocation.name, "exited");
        writeFileSync(join(evidence, `${scenario}.json`), JSON.stringify({ containerId: id, imageId: image.Id, architecture: admission.architecture, report, stderr: result.stderr }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      } catch (error) {
        const allocation = journal.records().find(item => item.name === allocationName);
        if (allocation?.witness) journal.phase(allocation.name, "scenario-failed");
        writeFileSync(join(evidence, `${scenario}-failure.json`), JSON.stringify({ allocation: allocation ?? null, ...diagnostics(error) }, null, 2) + "\n", { mode: 0o600, flag: "wx" }); throw error;
      } finally { if (allocationName) await journal.reconcile(allocationName, daemon); }
    }
    assert.equal(treeHash(admission.packageDirectory), admission.packageTreeSha256);
  } catch (error) { runFailure = error; }
  finally {
    for (const allocation of journal.records()) {
      try { await journal.reconcile(allocation.name, daemon); }
      catch (error) { cleanupFailures.push({ name: allocation.name, owner: allocation.owner, ...diagnostics(error) }); }
    }
    writeFileSync(join(evidence, "cleanup.json"), JSON.stringify(journal.records(), null, 2) + "\n", { mode: 0o600 });
    journal.close();
    process.removeListener("SIGINT", onInt); process.removeListener("SIGTERM", onTerm);
  }
  if (interrupted || runFailure || cleanupFailures.length) {
    process.exitCode = interrupted === "SIGINT" ? 130 : interrupted === "SIGTERM" ? 143 : 1;
    writeFileSync(join(evidence, "run-failure.json"), JSON.stringify({ interrupted: interrupted ?? null, runFailure: runFailure ? diagnostics(runFailure) : null, cleanupFailures }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    throw new Error(`Fleet fixture failed; retained evidence: ${evidence}`);
  }
  process.stdout.write(`${JSON.stringify({ runId, evidence, status: "completed", scenarios: journal.records().filter(item => item.phase === "removed").length })}\n`);
}

async function recoverHost(values: Map<string, string>) {
  const { admission, docker, context } = hostAdmission(values, true);
  const evidence = canonical(values.get("--evidence")!);
  assert.equal(evidence, admission.evidenceDirectory);
  const { openFleetAllocations, dockerAllocationDaemon } = await import("./fleet-fixture-allocations.ts");
  const journal = openFleetAllocations(evidence, context);
  const cliHome = join(evidence, "cli-home");
  const reportPath = join(evidence, `recovery-${randomUUID()}.json`);
  const commands: object[] = [];
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const call = async (argv: string[], timeout: number) => {
    try {
      assert.ok(!controller.signal.aborted, "recovery interrupted");
      const response = await command(docker, ["--host", admission.dockerEndpoint, ...argv], { timeout, signal: controller.signal, env: { PATH: "/usr/bin:/bin", HOME: cliHome, DOCKER_CONFIG: join(cliHome, ".docker") } });
      commands.push({ argv, ...response }); return response;
    } catch (error) {
      const failure = error as Partial<CommandRecord>;
      commands.push({ argv, error: error instanceof Error ? error.message : "unknown", stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", termination: failure.termination ?? null }); throw error;
    } finally { writeFileSync(reportPath, JSON.stringify({ commands, allocations: journal.records() }, null, 2) + "\n", { mode: 0o600 }); }
  };
  process.on("SIGINT", interrupt); process.on("SIGTERM", interrupt);
  try {
    await journal.recover(dockerAllocationDaemon(call));
    process.stdout.write(`${JSON.stringify({ evidence, reportPath, status: "recovered", allocations: journal.records().length })}\n`);
  } finally {
    writeFileSync(reportPath, JSON.stringify({ commands, allocations: journal.records() }, null, 2) + "\n", { mode: 0o600 });
    journal.close();
    process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt);
  }
}

function openNoAtime(path: string) {
  // Linux UAPI O_NOATIME and O_CLOEXEC; retain access times and pass only an explicitly selected lock descriptor to helpers.
  return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | 0o1000000 | 0o2000000);
}

function readNoAtime(path: string) {
  const fd = openNoAtime(path);
  try {
    const size = lstatSync(path).size;
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) { const count = readSync(fd, bytes, offset, size - offset, offset); assert.ok(count > 0); offset += count; }
    return bytes;
  } finally { closeSync(fd); }
}

const probe = 'const {inspectFleetStore}=await import("/package/dist-server/fleet-store.js");process.stdout.write(JSON.stringify(inspectFleetStore())+"\\n");';
const probeEnv = { PATH: "/usr/bin:/bin", HOME: "/tmp/home", TMPDIR: "/tmp" };
const primitivePaths = { lock, registry: current, bootstrap: bootstrapPath, jobs };
type OpenTarget = { role: keyof typeof primitivePaths; dev: string; ino: string };
type PrimitiveExpectation = "host_busy" | "unsafe_store" | "committed";
const openTarget = (role: OpenTarget["role"], stat: { dev: bigint; ino: bigint }): OpenTarget => ({ role, dev: String(stat.dev), ino: String(stat.ino) });

export function verifyPrimitiveProbe(output: Pick<CommandRecord, "stdout" | "boundaries">, targets: readonly OpenTarget[], expectation: PrimitiveExpectation) {
  const [ready, ...attempts] = output.boundaries.map(line => JSON.parse(line));
  assert.deepEqual(ready, { fleetFixture: "procfd-open-ready" }, "Selected data-open trace did not start");
  const seen = attempts.map(event => {
    assert.deepEqual(Object.keys(event).sort(), ["dev", "fleetFixture", "ino"]);
    assert.equal(event.fleetFixture, "procfd-open");
    const target = targets.find(entry => entry.dev === event.dev && entry.ino === event.ino);
    assert.ok(target, "Selected data-open trace reported an unexpected target");
    return target.role;
  });
  assert.ok(seen.includes("lock"), "Selected data-open trace did not observe the known lock file");
  const readOpenTargets = seen.filter(role => role !== "lock");
  const result = JSON.parse(output.stdout.trim()) as Result;
  if (expectation === "committed") {
    assert.deepEqual(result, { status: "observed", bootstrap: "committed", content: "closed" });
    assert.ok(readOpenTargets.every(role => role === "registry" || role === "bootstrap"), "Positive control reported an unexpected data open");
    assert.ok(readOpenTargets.includes("registry") && readOpenTargets.includes("bootstrap"), "Positive control did not observe both selected data files");
  } else {
    assert.deepEqual(result, { status: "unavailable", reason: expectation });
    assert.equal(readOpenTargets.length, 0, "Refused inspection attempted a selected data open");
  }
  return { result, readOpenTargets };
}

async function runPrimitiveScenario<T>(scenario: PrimitiveScenario, state: () => T, restore: () => void) {
  const toolArguments = { flock: "/usr/bin/flock", fifo: "/usr/bin/mkfifo" } as const;
  const tools: Record<string, string> = {};
  const toolRuns: Array<{ argv: string[]; termination: CommandRecord["termination"] }> = [];
  const invokeTool = async (executable: string, args: string[], inheritedFd?: number, exitCode = 0) => {
    if (!tools[executable]) tools[executable] = hash(readFileSync(executable));
    const output = await command(executable, args, { env: probeEnv, timeout: 2_000, inheritedFd, exitCode });
    assert.equal(output.stdout + output.stderr, ""); assert.deepEqual(output.boundaries, []);
    toolRuns.push({ argv: [executable, ...args], termination: output.termination });
  };
  if (scenario === "fifo-current") {
    rmSync(current);
    await invokeTool(toolArguments.fifo, ["-m", "0600", "--", current]);
    const entry = lstatSync(current); assert.ok(entry.isFIFO() && (entry.mode & 0o777) === 0o600);
  } else if (scenario === "ancestor-type") {
    rmSync(jobs, { recursive: true });
    writeFileSync(jobs, "synthetic non-directory ancestor", { mode: 0o600, flag: "wx" });
    const entry = lstatSync(jobs); assert.ok(entry.isFile() && (entry.mode & 0o777) === 0o600);
  }
  async function inspect(expectation: PrimitiveExpectation) {
    const targets = (Object.keys(primitivePaths) as OpenTarget["role"][]).map(role => openTarget(role, lstatSync(primitivePaths[role], { bigint: true })));
    const env = { ...probeEnv, LD_PRELOAD: "/fault.so", FLEET_FIXTURE_OPEN_TARGETS: targets.map(value => `${value.dev}:${value.ino}`).join(",") };
    const output = await command(process.execPath, ["--input-type=module", "--eval", probe], { env, timeout: 5_000 });
    assert.equal(output.stderr, "");
    return { ...verifyPrimitiveProbe(output, targets, expectation), targets, boundaries: output.boundaries.map(line => JSON.parse(line)), termination: output.termination };
  }
  const before = state();
  const inspectRefusal = () => inspect(scenario === "real-held-lock" ? "host_busy" : "unsafe_store");
  let refusal: Awaited<ReturnType<typeof inspect>>;
  if (scenario === "real-held-lock") {
    const identity = openTarget("lock", lstatSync(lock, { bigint: true }));
    const openLock = () => {
      const fd = openNoAtime(lock);
      try { assert.deepEqual(openTarget("lock", fstatSync(fd, { bigint: true })), identity); return fd; }
      catch (error) { closeSync(fd); throw error; }
    };
    const attempt = (fd: number, exitCode: number) => invokeTool(toolArguments.flock, ["-x", "-n", "-E", "73", "5"], fd, exitCode);
    const independent = async (exitCode: number) => { const fd = openLock(); try { await attempt(fd, exitCode); } finally { closeSync(fd); } };
    const held = openLock();
    try {
      await attempt(held, 0);
      await independent(73);
      refusal = await inspectRefusal();
      await independent(73);
    } finally { closeSync(held); }
    await independent(0);
  } else refusal = await inspectRefusal();
  assert.deepEqual(state(), before);
  restore();
  const restored = state();
  const control = await inspect("committed");
  assert.deepEqual(state(), restored);
  return { refusal, control, tools, toolRuns };
}

async function runChild(values: Map<string, string>) {
  assert.equal(process.platform, "linux"); assert.equal(process.getuid?.(), 0); assert.equal(process.pid, 1);
  assert.equal(fileURLToPath(import.meta.url), "/fixture.ts");
  assert.match(process.env.MOMO_FLEET_FIXTURE_OWNER ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => line.split(" "));
  for (const mountPath of [config, "/var/lib/openmausbot", "/tmp"]) {
    const mount = mounts.find(parts => parts[4] === mountPath); assert.ok(mount);
    const separator = mount.indexOf("-"); assert.equal(mount[separator + 1], "tmpfs"); assert.ok(mount[5]!.split(",").includes("rw"));
    assert.ok(!mount[5]!.split(",").some(option => ["noatime", "relatime"].includes(option)));
    assert.ok(!mount.slice(6, separator).some(option => option.startsWith("shared:")));
  }
  assert.ok(mounts.find(parts => parts[4] === "/")?.[5]?.split(",").includes("ro"));
  assert.equal(values.size, 2);
  const scenario = values.get("--scenario") as Scenario; assert.ok(cases.includes(scenario));
  const architecture = values.get("--architecture")!; assert.ok(["arm64", "x64"].includes(architecture)); assert.equal(process.arch, architecture);
  assert.ok(existsSync("/fixture.ts") && existsSync("/package/dist-server/fleet-store.js"));
  assert.equal(process.env.HOME, "/tmp/home");
  mkdirSync("/tmp/home", { mode: 0o700 });
  const known = new Set<string>([config, "/var/lib/openmausbot"]);
  const directory = (path: string) => { mkdirSync(path, { mode: 0o700 }); known.add(path); };
  const file = (path: string, data: string | Buffer = "") => { writeFileSync(path, data, { mode: 0o600 }); known.add(path); };
  if (scenario !== "missing-layout") { directory(fleet); directory(jobs); if (scenario !== "missing-lock") file(lock); }
  const state = () => [...known].sort().map(path => {
    const entry = lstatSync(path, { bigint: true });
    return { path, dev: String(entry.dev), ino: String(entry.ino), mode: String(entry.mode), uid: String(entry.uid), gid: String(entry.gid), nlink: String(entry.nlink), size: String(entry.size), atimeNs: String(entry.atimeNs), mtimeNs: String(entry.mtimeNs), ctimeNs: String(entry.ctimeNs), sha256: entry.isFile() ? hash(readNoAtime(path)) : null };
  });
  function verifyInventory() {
    const actual: string[] = [];
    function list(path: string) { actual.push(path); if (lstatSync(path).isDirectory()) for (const name of readdirSync(path).sort()) list(join(path, name)); }
    list(config); list("/var/lib/openmausbot"); assert.deepEqual(actual.sort(), [...known].sort());
  }
  const nativeDigest = () => {
    const manifestPath = `/package/dist-server/native/fleet-store/linux-${architecture}-gnu/manifest.json`;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { binarySha256: string };
    assert.equal(hash(readFileSync(dirname(manifestPath) + "/fleet-store.node")), manifest.binarySha256);
    return manifest.binarySha256;
  };
  const primitive = primitiveCases.find(value => scenario === value);
  if (primitive) {
    file(current, genesis); file(bootstrapPath, bootstrap("committed"));
    const evidence = await runPrimitiveScenario(primitive, state, () => {
      if (primitive === "fifo-current") { rmSync(current); file(current, genesis); }
      if (primitive === "ancestor-type") { rmSync(jobs); directory(jobs); }
    });
    verifyInventory();
    process.stdout.write(`${JSON.stringify({ scenario, status: "passed", nativeBinarySha256: nativeDigest(), ...evidence,
      limits: "Only the selected procfd data-open boundary is qualified. No production writes, full syscall tracing, device-node, Node24, history or bound qualification." })}\n`);
    return;
  }
  const contentCases = new Set<Scenario>(["prepared", "committed", "prepared-unexpected-job", "current-byte-mismatch", "invalid-bootstrap", "invalid-current", "partial-temps", "symlink-current", "hardlink-current", "unsafe-current-mode", "registry-byte-limit", "read-eio", "read-eintr", "read-short", "stat-eio", "close-eio", "lock-drift", "ancestor-drift", "ancestor-metadata-drift", "content-drift"]);
  if (contentCases.has(scenario)) { file(current, genesis); file(bootstrapPath, bootstrap("committed")); }
  if (scenario === "prepared" || scenario === "prepared-unexpected-job") { rmSync(current); known.delete(current); file(bootstrapPath, bootstrap("prepared")); }
  if (scenario === "prepared-unexpected-job") file(`${jobs}/${operationId}.json`, "{}");
  if (scenario === "current-byte-mismatch") file(current, `${genesis}\n`);
  if (scenario === "invalid-bootstrap") file(bootstrapPath, "{broken");
  if (scenario === "invalid-current") file(current, "{broken");
  if (scenario === "unknown-job") file(`${jobs}/unknown.json`, "{}");
  if (scenario === "unknown-private-entry") file(`${fleet}/unknown`, "synthetic");
  if (scenario === "partial-temps") { file(`${config}/.fleet-registry-${fixtureUuid}.tmp`, "{"); file(`${fleet}/.bootstrap-${fixtureUuid}.tmp`, "{"); file(`${jobs}/.${operationId}.${fixtureUuid}.tmp`, "{"); }
  if (scenario === "symlink-current") { rmSync(current); symlinkSync(bootstrapPath, current); }
  if (scenario === "hardlink-current") { linkSync(current, `${config}/synthetic-hardlink`); known.add(`${config}/synthetic-hardlink`); }
  if (scenario === "unsafe-current-mode") chmodSync(current, 0o644);
  if (scenario === "unsafe-parent-mode") chmodSync(fleet, 0o755);
  if (scenario === "registry-byte-limit") file(current, Buffer.alloc(8 * 1024 * 1024 + 1, 0x20));
  if (scenario === "config-name-limit") for (let index = 0; index < 4097; index++) file(`${config}/synthetic-${index}`);
  if (scenario === "jobs-name-limit") for (let index = 0; index < 10001; index++) file(`${jobs}/.${operationId}.00000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}.tmp`);
  let before = state();
  const faultByScenario: Partial<Record<Scenario, { category: string; mode: string; path: string }>> = {
    "read-eio": { category: "read", mode: "eio", path: current }, "read-eintr": { category: "read", mode: "eintr", path: current }, "read-short": { category: "read", mode: "short", path: current }, "stat-eio": { category: "stat", mode: "eio", path: current }, "enumeration-eio": { category: "enumeration", mode: "eio", path: jobs }, "close-eio": { category: "close", mode: "eio", path: current }, "busy-lock": { category: "lock", mode: "busy", path: lock }, "lock-drift": { category: "read", mode: "barrier", path: current }, "ancestor-drift": { category: "read", mode: "barrier", path: current }, "ancestor-metadata-drift": { category: "read", mode: "barrier", path: current }, "content-drift": { category: "read", mode: "barrier", path: current },
  };
  const fault = faultByScenario[scenario];
  const env: NodeJS.ProcessEnv = { ...probeEnv };
  let expectedIdentity: { dev: string; ino: string } | undefined;
  if (fault) {
    const identity = lstatSync(fault.path, { bigint: true }); expectedIdentity = { dev: String(identity.dev), ino: String(identity.ino) };
    Object.assign(env, { LD_PRELOAD: "/fault.so", FLEET_FIXTURE_CATEGORY: fault.category, FLEET_FIXTURE_MODE: fault.mode, FLEET_FIXTURE_DEV: expectedIdentity.dev, FLEET_FIXTURE_INO: expectedIdentity.ino, FLEET_FIXTURE_ORDINAL: "1" });
  }
  let boundaries = 0;
  const procChurnProbe = String.raw`import {closeSync, openSync, statSync} from "node:fs";
    const {inspectFleetStore} = await import("/package/dist-server/fleet-store.js");
    const fdDirectory = () => statSync("/proc/self/fd");
    const before = fdDirectory(), first = inspectFleetStore(), fds = [];
    let during, second;
    try {
      for (let index = 0; index < 4; index++) fds.push(openSync("/fixture.ts", "r"));
      during = fdDirectory();
      second = inspectFleetStore();
    } finally { for (const fd of fds) closeSync(fd); }
    const after = fdDirectory(), third = inspectFleetStore();
    process.stdout.write(JSON.stringify({results: [first, second, third], sizes: [before, during, after].map(s => s.size),
      bindings: [before, during, after].map(s => [s.dev, s.ino, s.mode, s.uid, s.gid])}) + "\n");`;
  const output = await command(process.execPath, ["--input-type=module", "--eval", scenario === "proc-fd-churn" ? procChurnProbe : probe], { env, onBoundary(line, release) {
    const event = JSON.parse(line); assert.equal(event.fleetFixture, "boundary"); assert.equal(event.category, fault?.category); assert.equal(event.mode, fault?.mode); assert.equal(event.ordinal, 1); assert.equal(event.dev, expectedIdentity?.dev); assert.equal(event.ino, expectedIdentity?.ino); boundaries++;
    if (fault?.mode === "barrier") {
      if (scenario === "lock-drift") { renameSync(lock, `${fleet}/old-host.lock`); known.add(`${fleet}/old-host.lock`); file(lock); }
      if (scenario === "ancestor-drift") { renameSync(jobs, `${fleet}/old-jobs`); known.delete(jobs); known.add(`${fleet}/old-jobs`); directory(jobs); }
      if (scenario === "ancestor-metadata-drift") {
        const original = statSync(jobs);
        utimesSync(jobs, original.atime, new Date(original.mtimeMs - 60000));
      }
      if (scenario === "content-drift") file(current, `${genesis}\n`);
      before = state(); release();
    }
  } });
  assert.equal(boundaries, fault ? 1 : 0);
  const reported: unknown = JSON.parse(output.stdout.trim());
  let procFdSizes: number[] | undefined, result: Result;
  if (scenario === "proc-fd-churn") {
    const churn = reported as { results: Result[]; sizes: number[]; bindings: number[][] };
    assert.equal(churn.results.length, 3);
    for (const inspection of churn.results) assert.deepEqual(inspection, { status: "observed", bootstrap: "absent", content: "uninitialized" });
    assert.equal(churn.sizes.length, 3); assert.ok(churn.sizes.every(Number.isSafeInteger));
    assert.equal(churn.sizes[1], churn.sizes[0]! + 4); assert.equal(churn.sizes[2], churn.sizes[0]);
    assert.equal(churn.bindings.length, 3); assert.ok(churn.bindings.every(value => value.length === 5));
    assert.deepEqual(churn.bindings[1], churn.bindings[0]); assert.deepEqual(churn.bindings[2], churn.bindings[0]);
    procFdSizes = churn.sizes; result = churn.results[0]!;
  } else result = reported as Result;
  assert.ok(result.status === "unavailable" || result.status === "observed");
  assert.deepEqual(Object.keys(result).sort(), result.status === "unavailable" ? ["reason", "status"] : ["bootstrap", "content", "status"]);
  if (["committed", "partial-temps", "read-eintr", "read-short"].includes(scenario)) assert.deepEqual(result, { status: "observed", bootstrap: "committed", content: "closed" });
  else if (scenario === "prepared") assert.deepEqual(result, { status: "observed", bootstrap: "prepared", content: "pending" });
  else if (scenario === "empty" || scenario === "proc-fd-churn") assert.deepEqual(result, { status: "observed", bootstrap: "absent", content: "uninitialized" });
  else if (scenario === "current-byte-mismatch") assert.deepEqual(result, { status: "observed", bootstrap: "committed", content: "uninitialized" });
  else if (["prepared-unexpected-job", "invalid-bootstrap", "invalid-current"].includes(scenario)) assert.ok(result.status === "observed" && result.content === "blocked");
  else if (["lock-drift", "ancestor-metadata-drift", "content-drift"].includes(scenario)) assert.deepEqual(result, { status: "unavailable", reason: "snapshot_changed" });
  else assert.equal(result.status, "unavailable");
  const after = state(); assert.deepEqual(after, before);
  verifyInventory();
  process.stdout.write(`${JSON.stringify({ scenario, status: "passed", result, procFdSizes, nativeBinarySha256: nativeDigest(), boundaries: output.boundaries.map(value => JSON.parse(value)), unchangedObjects: after.length, limits: "No syscall mutation-attempt tracing, real held-lock contender, device/FIFO, full history, aggregate-byte or boundary qualification is claimed by these cases." })}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  const values = args(process.argv.slice(3));
  if (mode === "run") await runHost(values);
  else if (mode === "recover") await recoverHost(values);
  else if (mode === "child") await runChild(values);
  else throw new Error("Expected run/recover with a separately reviewed exact admission, or allocator-owned child mode");
}
