import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { cloudPublic, cloudSanitizeLog, cloudUntil, type CloudHomeFixture, type CloudModelRelay } from "./cloud-home-fixture.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { verificationServerEnvironment } from "../control-omb.ts";
import { buildCloudLinuxNetworkPlan } from "./cloud-home-linux-network.mjs";
import { rootBootstrap, rootExecute, rootRemove } from "./cloud-home-linux-control.ts";
import { cloudPidAbsent, cloudPortClosed } from "./cloud-home-cleanup.ts";
import { assertCloudLinuxRemoteAbsence, assertCloudLinuxRootBootstrap, assertCloudLinuxRootRemoval, assertCloudLinuxTunnelRemoval, requireCloudLinuxTunnelAnchor } from "./cloud-home-linux-cleanup.ts";
import { inspectCloudLinuxPackage } from "./cloud-home-linux-package.ts";
import { cloudHomeSshArguments } from "./cloud-home-ssh.ts";
import { collectCloudBrowserProcess } from "./cloud-home-browser-process.ts";
import { observeCloudHostEdge } from "./cloud-home-host-edge.ts";

const exec = promisify(execFile), root = fileURLToPath(new URL("../../", import.meta.url));
type Fixture = Omit<CloudHomeFixture, "runAcceptance">;
type Role = Fixture["home"]["role"];
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const shell = (args: string[]) => args.map(quote).join(" ");
const isPid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 1;
const supportNames = ["cloud-home-linux-launch.mjs", "cloud-home-linux-launch-input.mjs", "cloud-home-model-probe.mjs", "cloud-home-browser-qa.mjs", "cloud-home-browser-supervisor.py"];
interface LinuxProfile { version: 1; vmRoot: string; owner: string; instance: string; packageDirectory: string; inventoryPath: string; playwrightDirectory: string }
interface LinuxRuntimeReady { ready: true; pid: number; launcherPid: number; launcherNetworkNamespace: string; runtimeNetworkNamespace: string; role: Role; publicOrigin: string }
export interface CloudBrowserRoleReport { version: 1; role: Role; runtimePid: number; tlsVerification: true; ownedProfileCa: true; checks: readonly Record<string, unknown>[]; errors: readonly [] }

function transportOutput(child: ChildProcess) {
  const cap = 128 * 1024;
  let output = "", log = "", invalid = false;
  child.once("error", () => { invalid = true; });
  child.stdin?.on("error", () => {});
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    if (output.length + chunk.length > cap) invalid = true;
    if (!invalid) output += chunk;
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { log = (log + chunk).slice(-cap); });
  return {
    rows: () => {
      assert.equal(invalid, false, "Owned SSH control output is unconfirmed");
      return output.split("\n").slice(0, -1).filter(Boolean).map(value => JSON.parse(value));
    },
    log: () => log,
  };
}

function requestStop(child: ChildProcess, input?: string) {
  const stdin = child.stdin;
  if (stdin && !stdin.destroyed && !stdin.writableEnded) stdin.end(input);
}

export async function prepareCloudLinux(f: Fixture) {
  const closing = new AbortController(), signal = AbortSignal.any([f.signal, closing.signal]);
  signal.throwIfAborted();
  const profilePath = process.env.MOMO_CLOUD_LINUX_PROFILE;
  assert.ok(profilePath && isAbsolute(profilePath), "MOMO_CLOUD_LINUX_PROFILE must name an explicit owned Linux fixture profile");
  const profile = JSON.parse(await readFile(profilePath, "utf8")) as LinuxProfile;
  assert.equal(profile.version, 1); assert.match(profile.owner, /^[a-f0-9-]{36}$/u); assert.equal(profile.instance, "momo-fleet-preflight");
  for (const path of [profile.vmRoot, profile.packageDirectory, profile.inventoryPath]) assert.ok(isAbsolute(path));
  assert.equal(profile.playwrightDirectory, "/tmp/momo-h5-browser");
  const inventory = await inspectCloudLinuxPackage(profile.packageDirectory, JSON.parse(await readFile(profile.inventoryPath, "utf8")));
  const sshConfig = join(profile.vmRoot, "state", profile.instance, "ssh.config"), host = `lima-${profile.instance}`;
  const transport = cloudHomeSshArguments(sshConfig, host);
  const ssh = (command: string, timeout = 30_000) => exec("/usr/bin/ssh", transport.command(command), { timeout, maxBuffer: 8 * 1024 * 1024 });
  const scp = (from: string, to: string, timeout = 30_000) => exec("/usr/bin/scp", transport.copy([from, to]), { timeout, maxBuffer: 64 * 1024 });
  const sshInput = (command: string, input: string) => new Promise<string>((done, fail) => {
    const child = execFile("/usr/bin/ssh", transport.command(command), { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => error ? fail(new Error("Owned root bootstrap failed; preserve its control directory")) : done(stdout));
    child.stdin?.on("error", () => {});
    requestStop(child, input);
  });
  signal.throwIfAborted();
  const owner = JSON.parse((await ssh("sudo cat /var/lib/momo-fixture-owner.json")).stdout);
  assert.deepEqual(owner, { owner: profile.owner, purpose: "momo-fleet-disposable-preflight" });
  signal.throwIfAborted();
  const guest = `/opt/momo-h5-${f.manifest.owner}`, hostStage = join(f.privateDirectory, "linux-stage");
  const networkConfig = { version: 1, owner: f.manifest.owner, vmOwner: profile.owner, edgePort: Number(new URL(f.manifest.platformOrigin).port) };
  const networkPlan = buildCloudLinuxNetworkPlan(networkConfig);
  await mkdir(hostStage, { mode: 0o700 });
  await cp(profile.packageDirectory, join(hostStage, "package"), { recursive: true });
  await inspectCloudLinuxPackage(join(hostStage, "package"), inventory);
  const support = join(hostStage, "package", "h5-fixture"); await mkdir(support);
  for (const name of ["fake-codex-app-server.ts", "fake-claude-cli.ts", "launch-note.ts", "claude-hook-matcher.ts", "room-handoff-agent.ts", "stream-script.ts", "cleanup.ts"])
    await cp(join(root, "server/testing", name), join(support, name));
  for (const name of supportNames) await cp(join(root, "scripts/platform-runtime", name), join(support, name));
  await cp(f.manifest.caFile, join(support, "ca.pem"));
  const bin = join(support, "bin"); await mkdir(bin);
  for (const [name, source, knob] of [["codex", "fake-codex-app-server.ts", "FAKE_CODEX_MODEL_PROBE"], ["claude", "fake-claude-cli.ts", "FAKE_CLAUDE_MODEL_PROBE"]]) {
    const destination = `${guest}/package/h5-fixture`;
    await writeFile(join(bin, name), `#!/usr/local/bin/node\nprocess.env.${knob}=${JSON.stringify(destination + "/cloud-home-model-probe.mjs")};process.env.MOMO_FIXTURE_PLATFORM_ORIGIN=${JSON.stringify(String(f.manifest.linuxPlatformOrigin))};process.env.MOMO_FIXTURE_LINUX_PROBE='1';${name === "codex" ? "process.env.FAKE_CODEX_MCP_START='1';" : ""}await import(${JSON.stringify(destination + "/" + source)});\n`, { mode: 0o700 });
  }
  await writeFile(join(hostStage, "manifest.json"), JSON.stringify({ ...f.manifest, evidenceDirectory: `${guest}/evidence`, caFile: `${guest}/package/h5-fixture/ca.pem` }), { mode: 0o600 });
  const archive = join(f.privateDirectory, "linux-stage.tar"); await exec("/usr/bin/tar", ["-cf", archive, "-C", hostStage, "."]);
  let networkPrepared = false, bootstrapAttempted = false, bootstrapped = false, rootRemoved = false, tunnelAnchor: number | undefined;
  let unknownStage: "transfer" | "extract" | "network" | undefined;
  const control = `/var/lib/momo-h5-control/${f.manifest.owner}`;
  const controls: Record<string, { base64: string; sha256: string }> = {};
  for (const [name, bytes] of [["network-config.json", Buffer.from(JSON.stringify(networkConfig))], ["ca.pem", await readFile(f.manifest.caFile)],
    ...await Promise.all(["cloud-home-linux-network.mjs", "cloud-home-linux-proof.mjs"].map(async name => [name, await readFile(join(root, "scripts/platform-runtime", name))] as const))] as const)
    controls[name] = { base64: bytes.toString("base64"), sha256: createHash("sha256").update(bytes).digest("hex") };
  const rootRun = (name: string, args: string[], timeout = 30_000) => ssh(shell(["sudo", "env", "-i", "/usr/bin/python3", "-c", rootExecute, control, name, controls[name].sha256, controls["network-config.json"].sha256, ...args]), timeout);
  const proof = async (phase: "tunnel" | "runtime" | "absent", pid: number, port: number, role = "none", input?: unknown) =>
    JSON.parse((await rootRun("cloud-home-linux-proof.mjs", [phase, f.manifest.owner, String(pid), String(port), role, ...(input === undefined ? [] : [JSON.stringify(input)])], 10_000)).stdout);
  const linuxPlatformOrigin = String(f.manifest.linuxPlatformOrigin);
  assert.equal(new URL(linuxPlatformOrigin).hostname, networkPlan.relayName); assert.equal(new URL(linuxPlatformOrigin).port, String(networkConfig.edgePort));
  assert.equal(new URL(f.manifest.platformOrigin).hostname, "127.0.0.1");
  const network = async (phase: "prepare" | "evidence" | "cleanup", label: string = phase) => {
    const result = await rootRun("cloud-home-linux-network.mjs", ["--phase", phase, "--config", control + "/network-config.json", "--helper-sha256", controls["cloud-home-linux-network.mjs"].sha256, "--config-sha256", controls["network-config.json"].sha256], 60_000).catch(async error => {
      const details = cloudSanitizeLog(typeof error.stdout === "string" ? error.stdout : "", f.secrets);
      await f.writeEvidence(`linux-network-${label}-failure.json`, { status: "operator_required", output: details });
      throw new Error(`Owned Linux network ${phase} failed; preserve guest journal`);
    });
    const value = JSON.parse(result.stdout);
    assert.equal(value.owner, f.manifest.owner); assert.equal(value.status, { prepare: "prepared", evidence: "observed", cleanup: "cleaned" }[phase]);
    if (phase === "prepare") { networkPrepared = true; unknownStage = undefined; }
    if (phase === "cleanup") networkPrepared = false;
    await f.writeEvidence(`linux-network-${label}.json`, value); return value;
  };
  type Active = { child: ChildProcess; home: Fixture["home"]; io: ReturnType<typeof transportOutput>; forwardPort: number; ready?: LinuxRuntimeReady };
  let tunnel: ChildProcess | undefined, tunnelCleanupConfirmed = false, tunnelReadiness: string | undefined, active: Active | undefined;
  const browserAttempts: Array<{ attempt: string; role: Role; runtimePid: number; cleanupConfirmed: boolean }> = [];
  const browserJobs = new Set<Promise<CloudBrowserRoleReport>>();
  const exits: unknown[] = [], remoteExits: unknown[] = [];
  const forwards = [f.manifest.platformOrigin, f.manifest.controlOrigin].map(value => Number(new URL(value).port));
  async function confirmRemoteAbsence(pid: number) {
    const value = await proof("absent", pid, forwards[1]);
    assertCloudLinuxRemoteAbsence(value, f.manifest.owner, pid);
    remoteExits.push(value);
  }
  async function exactExit(child: ChildProcess) {
    await waitForExit(child, { graceMs: 12_000 }); assert.ok(child.exitCode !== null || child.signalCode !== null, "Owned SSH exit not observed");
    assert.ok(child.pid !== undefined && cloudPidAbsent(child.pid), "Owned SSH PID absence could not be confirmed");
    exits.push({ pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, absent: true });
  }
  async function stopRuntime(restart = true) {
    if (!active) return;
    const current = active;
    requestStop(current.child, '{"stop":true}\n');
    await exactExit(current.child);
    const rows = current.io.rows(), spawned = rows.filter(value => value.spawned === true), stopped = rows.filter(value => value.stopped === true);
    assert.equal(stopped.length, 1, "Remote runtime terminal receipt was not observed");
    const end = stopped[0];
    assert.ok(isPid(end.launcherPid) && (spawned.length === 0 ? end.pid === null && !current.ready : spawned.length === 1 && isPid(end.pid) && end.pid !== end.launcherPid && spawned[0].pid === end.pid && spawned[0].launcherPid === end.launcherPid), "Remote runtime process identity was not observed");
    if (current.ready) assert.deepEqual([end.pid, end.launcherPid], [current.ready.pid, current.ready.launcherPid]);
    if (end.pid !== null) await confirmRemoteAbsence(end.pid);
    await confirmRemoteAbsence(end.launcherPid);
    assert.ok(await cloudPortClosed(current.forwardPort), "Owned runtime forward still listening");
    active = undefined;
    f.targetRuntime(current.home, current.home.port);
    if (restart && !signal.aborted) await current.home.start();
  }
  let closingWork: Promise<void> | undefined;
  function close() {
    if (closingWork) return closingWork;
    closing.abort();
    return closingWork = closeOwned();
  }
  async function closeOwned() {
    await Promise.allSettled(browserJobs);
    const errors: unknown[] = [];
    if (browserAttempts.some(attempt => !attempt.cleanupConfirmed)) errors.push(new Error("Owned Linux browser exit is unconfirmed"));
    try { await stopRuntime(false); } catch (error) { errors.push(error); }
    try { if (networkPrepared && !active) await network("cleanup"); } catch (error) { errors.push(error); }
    try {
      if (tunnel && !tunnelCleanupConfirmed) {
        requestStop(tunnel); await exactExit(tunnel);
        const anchor = requireCloudLinuxTunnelAnchor(true, tunnelAnchor)!;
        assert.ok(bootstrapped && tunnelReadiness, "Original SSH readiness was not observed; preserve root control journal");
        const stopped = JSON.parse((await rootRun("cloud-home-linux-proof.mjs", ["tunnel-absent", f.manifest.owner, String(anchor), String(forwards[1]), "none", tunnelReadiness])).stdout);
        assertCloudLinuxTunnelRemoval(stopped, f.manifest.owner, anchor, tunnelReadiness);
        remoteExits.push(stopped); tunnelCleanupConfirmed = true;
      }
    } catch (error) { errors.push(error); }
    if (unknownStage) errors.push(new Error(`Remote ${unknownStage} outcome is unconfirmed; preserve root control journal`));
    if (bootstrapAttempted && !bootstrapped) errors.push(new Error("Root bootstrap outcome is partial or unknown; preserve exact control path for operator inspection"));
    if (!errors.length && bootstrapped) try {
      const removed = await ssh(shell(["sudo", "env", "-i", "/usr/bin/python3", "-c", rootRemove, control]));
      const removal = JSON.parse(removed.stdout); assertCloudLinuxRootRemoval(removal, f.manifest.owner);
      rootRemoved = true;
      await f.writeEvidence("linux-root-removal.json", removal);
    } catch (error) { errors.push(error); }
    const rootControlRemoved = !bootstrapAttempted || rootRemoved;
    await f.writeEvidence("linux-cleanup.json", { guestRemoved: rootControlRemoved, rootControlRemoved, rootControlPath: rootControlRemoved ? null : control,
      tunnelStopped: !tunnel || tunnelCleanupConfirmed, runtimeStopped: !active, cleanupConfirmed: errors.length === 0, browserAttempts, exits, remoteExits,
      owner: profile.owner, fixtureOwner: f.manifest.owner, errors: errors.map(error => cloudSanitizeLog(String(error), f.secrets ?? [])) });
    if (errors.length) throw new AggregateError(errors, "Owned Linux cleanup incomplete; retain root control journal");
  }
  f.registerCleanup(close);
  signal.throwIfAborted();
  bootstrapAttempted = true;
  const bootstrap = JSON.parse(await sshInput(shell(["sudo", "env", "-i", "/usr/bin/python3", "-c", rootBootstrap]), JSON.stringify({ config: networkConfig, files: controls })));
  assertCloudLinuxRootBootstrap(bootstrap, f.manifest.owner, control, controls);
  bootstrapped = true;
  await f.writeEvidence("linux-root-bootstrap.json", bootstrap);
  signal.throwIfAborted();
  unknownStage = "transfer";
  await scp(archive, `${host}:${guest}/stage.tar`, 60_000);
  unknownStage = undefined;
  signal.throwIfAborted();
  unknownStage = "extract";
  await ssh(`tar -xf ${quote(guest + "/stage.tar")} -C ${quote(guest)} && rm ${quote(guest + "/stage.tar")}`);
  unknownStage = undefined;
  signal.throwIfAborted();
  const anchor = "console.log(JSON.stringify({pid:process.pid}));process.stdin.resume();process.stdin.on('end',()=>process.exit(0))";
  tunnel = spawn("/usr/bin/ssh", transport.forward("-R", forwards.map(port => `127.0.0.1:${port}:127.0.0.1:${port}`), `/usr/local/bin/node -e ${quote(anchor)}`), { stdio: ["pipe", "pipe", "pipe"] });
  const tunnelIo = transportOutput(tunnel);
  assert.ok(tunnel.pid); f.trackProcess(tunnel.pid);
  tunnelAnchor = await cloudUntil(async () => {
    const rows = tunnelIo.rows();
    if (rows.length) return requireCloudLinuxTunnelAnchor(true, rows[0].pid)!;
    if (tunnel!.exitCode !== null || tunnel!.signalCode !== null) throw new Error("Owned SSH tunnel exited before its anchor receipt");
    return false;
  }, "SSH anchor identity");
  const readiness = await proof("tunnel", tunnelAnchor, forwards[1]);
  assert.equal(readiness.owner, f.manifest.owner); assert.equal(readiness.anchor.pid, tunnelAnchor); assert.equal(readiness.tls.tlsAuthorized, true); assert.equal(readiness.lifetime.version, 1);
  tunnelReadiness = JSON.stringify(readiness);
  await f.writeEvidence("linux-tunnel-proof.json", readiness);
  const identify = `const r=await fetch(${JSON.stringify(f.manifest.controlOrigin + "/" + f.manifest.owner + "/identity")},{signal:AbortSignal.timeout(3000)});if(!r.ok)process.exit(1);console.log((await r.json()).owner)`;
  await cloudUntil(async () => {
    if (tunnel!.exitCode !== null || tunnel!.signalCode !== null) throw new Error("Owned SSH tunnel exited before fixture identity");
    try { return (await ssh(`/usr/local/bin/node --input-type=module -e ${quote(identify)}`, 5000)).stdout.trim() === f.manifest.owner; } catch { return false; }
  }, "owned Linux reverse tunnel", 20_000, signal);
  await f.writeEvidence("linux-network-plan.json", networkPlan);
  signal.throwIfAborted();
  unknownStage = "network";
  await network("prepare");
  signal.throwIfAborted();

  async function runBrowser(role: Role, runtimePid: number): Promise<CloudBrowserRoleReport> {
    assert.ok(active?.ready && active.ready.role === role && active.ready.pid === runtimePid && active.child.exitCode === null && active.child.signalCode === null, "Browser requires the exact active packaged Cloud runtime");
    const caseRuntime = active;
    assert.ok(!browserAttempts.some(attempt => attempt.role === role), "A packaged Cloud browser case already ran for this role");
    const attempt = randomUUID(), label = role === "home" ? "home-owner" : "team-member", attemptHome = `${guest}/browser-${attempt}`;
    const state = { attempt, role, runtimePid, cleanupConfirmed: false }, prefix = `${role}-browser`;
    const local = join(f.privateDirectory, `browser-${attempt}`); await mkdir(local, { mode: 0o700 });
    await f.writeEvidence("progress.json", { phase: "browser-linux", role, runtimePid, attempt });
    signal.throwIfAborted();
    browserAttempts.push(state);
    const child = spawn("/usr/bin/ssh", transport.command(shell(["/usr/bin/python3", "-I", "-B", guest + "/package/h5-fixture/cloud-home-browser-supervisor.py", f.manifest.owner, attempt,
      "--role", role, "--runtime-pid", String(runtimePid)])), { stdio: ["pipe", "pipe", "pipe"] });
    if (child.pid) f.trackProcess(child.pid);
    const receipt = await collectCloudBrowserProcess(child, { owner: f.manifest.owner, attempt, signal, confirmRemote: confirmRemoteAbsence });
    state.cleanupConfirmed = true;
    await f.writeEvidence(`${prefix}-process.json`, { role, runtimePid, ...receipt });
    signal.throwIfAborted();
    const copy = async (name: string) => { signal.throwIfAborted(); const path = join(local, name); await scp(`${host}:${attemptHome}/evidence/${name}`, path); return path; };
    const readJson = async (name: string) => {
      const path = await copy(name);
      assert.ok((await stat(path)).size <= 1024 * 1024, "Browser evidence exceeds its size limit");
      return JSON.parse(await readFile(path, "utf8"));
    };
    if (receipt.interrupted || receipt.remote.cancelled || receipt.remote.exitCode !== 0) {
      if (!receipt.interrupted && !receipt.remote.cancelled) {
        const failure = await readJson(`${prefix}-failure.json`).catch(() => null);
        if (failure) await f.writeEvidence(`${prefix}-failure.json`, failure);
      }
      throw new Error(`Owned ${role} browser did not finish successfully; see ${prefix}-process.json`);
    }
    const report = await readJson(`${prefix}-results.json`);
    assert.ok(report && report.version === 1 && report.role === role && report.runtimePid === runtimePid && report.tlsVerification === true && report.ownedProfileCa === true &&
      Array.isArray(report.checks) && report.checks.length === 1 && report.checks[0]?.label === label && Array.isArray(report.errors) && report.errors.length === 0, "Browser report does not match the active packaged Cloud case");
    const browserNetwork = await readJson(`${prefix}-network.json`);
    assert.ok(Array.isArray(browserNetwork) && browserNetwork.length > 0);
    for (const name of [`${label}-console.png`, `${label}-runtime.png`]) await cp(await copy(name), join(f.evidence, name), { force: false, errorOnExist: true });
    assert.ok(active === caseRuntime && active.child.exitCode === null && active.child.signalCode === null, "Packaged Cloud runtime exited during browser acceptance");
    signal.throwIfAborted();
    await f.writeEvidence(`${prefix}-results.json`, report);
    await f.writeEvidence(`${prefix}-network.json`, browserNetwork);
    return report;
  }
  function browser(role: Role, runtimePid: number): Promise<CloudBrowserRoleReport> {
    const pending = runBrowser(role, runtimePid);
    browserJobs.add(pending);
    const done = () => { browserJobs.delete(pending); };
    void pending.then(done, done);
    return pending;
  }
  async function startRuntime(home: Fixture["home"]) {
    signal.throwIfAborted();
    await stopRuntime(); signal.throwIfAborted();
    await home.stop(); signal.throwIfAborted();
    const guestPort = home.role === "home" ? 18200 : 18210, forwardPort = await freePortBlock([0]);
    const directory = `${guest}/${home.role}`, packagePath = `${guest}/package`;
    const env = { ...verificationServerEnvironment({}, `${directory}/providers/fixture-home`, guestPort), OMB_DATA_DIR: directory, PATH: `${packagePath}/h5-fixture/bin:/usr/local/bin:/usr/bin:/bin`, NODE_EXTRA_CA_CERTS: `${packagePath}/h5-fixture/ca.pem`,
      OMB_CLOUD_ROLE: home.role, OMB_CLOUD_MACHINE_ID: home.machineId, OMB_CLOUD_ADMIN_URL: linuxPlatformOrigin, OMB_PUBLIC_URL: home.publicOrigin,
      MOMO_CLOUD_HOME_PLATFORM_ORIGIN: linuxPlatformOrigin, MOMO_CLOUD_HOME_CONSOLE_ORIGIN: f.manifest.consoleOrigin, OMB_CLOUD_SECRETS_FD: "3",
      ...(home.role === "team" ? { OMB_CLOUD_TEAM_ID: home.identity.teamId!, OMB_CLOUD_TEAM_NAME: "Cloud fixture team" } : {}),
      NODE_USE_ENV_PROXY: "1", FAKE_CLAUDE_DUMP: "", OMB_WARM_SUMMARY: "0", OMB_STATIC_DIR: `${packagePath}/dist` };
    signal.throwIfAborted();
    const child = spawn("/usr/bin/ssh", transport.forward("-L", [`127.0.0.1:${forwardPort}:127.0.0.1:${guestPort}`],
      shell(["sudo", ...networkPlan.runtimeLaunchPrefix, packagePath + "/h5-fixture/cloud-home-linux-launch.mjs"])), { stdio: ["pipe", "pipe", "pipe"] });
    const io = transportOutput(child), current: Active = { child, home, io, forwardPort };
    active = current;
    assert.ok(child.pid); f.trackProcess(child.pid);
    child.stdin!.write(JSON.stringify({ directory, package: packagePath, env, secrets: { MOMO_CLOUD_HOME_MACHINE_TOKEN: home.machineToken, OMB_CLOUD_BOOTSTRAP_SECRET: home.bootstrapSecret } }) + "\n");
    const reported = await cloudUntil(async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        await f.writeEvidence(`${home.role}-linux-failure.json`, { log: cloudSanitizeLog(io.log(), f.secrets) });
        throw new Error("Owned packaged Cloud process exited");
      }
      return io.rows().find(value => value.ready === true) ?? false;
    }, "packaged Cloud PID", 40_000, signal);
    const topology = await network("evidence", `${home.role}-active`);
    assert.ok(isPid(reported.pid) && isPid(reported.launcherPid) && reported.pid !== reported.launcherPid);
    assert.equal(reported.launcherNetworkNamespace, `net:[${topology.evidence.namespaces.runtime.identity.ino}]`); assert.equal(reported.runtimeNetworkNamespace, reported.launcherNetworkNamespace);
    const ready: LinuxRuntimeReady = { ...reported, role: home.role, publicOrigin: home.publicOrigin };
    const health = await (await fetch(`http://127.0.0.1:${forwardPort}/api/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })).json();
    assert.equal(health.app, "openmausbot"); assert.equal(health.pid, ready.pid, "Forwarded Cloud health must match the packaged PID");
    await f.writeEvidence(`${home.role}-linux-process.json`, ready);
    signal.throwIfAborted();
    f.targetRuntime(home, forwardPort);
    assert.equal((await (await home.call("/api/health")).json()).app, "openmausbot");
    current.ready = ready;
    return { ready, async observeHop(provider: string, relay: CloudModelRelay) {
      signal.throwIfAborted();
      assert.ok(active === current && tunnel?.pid && tunnel.exitCode === null && tunnel.signalCode === null && tunnelAnchor && tunnelReadiness);
      const model = { ...relay, provider }, host = await observeCloudHostEdge(process.pid, tunnel.pid, relay.loopback);
      const result = await proof("runtime", ready.pid, forwards[1], home.role, { anchorPid: tunnelAnchor, readiness: JSON.parse(tunnelReadiness), model });
      assert.deepEqual(await observeCloudHostEdge(process.pid, tunnel.pid, relay.loopback), host, "Host TLS tunnel changed during the Linux proof");
      assert.equal(result.owner, f.manifest.owner); assert.equal(result.runtime.pid, ready.pid); assert.equal(result.ssh.anchorPid, tunnelAnchor);
      assert.equal(result.ssh.readinessSha256, createHash("sha256").update(tunnelReadiness).digest("hex")); assert.deepEqual(result.model, model);
      signal.throwIfAborted();
      await f.writeEvidence(`${home.role}-${provider}-linux-hop.json`, { ...result, host });
    }, async stop() {
      if (active !== current) return;
      if (signal.aborted) { await stopRuntime(false); return; }
      try {
        const scan = `const fs=require('node:fs'),p=require('node:path'),root=${JSON.stringify(directory)};const results=[];function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const path=p.join(d,e.name);if(e.isDirectory())walk(path);else if(e.isFile()&&/^h5-(messages|responses)-(boundary|failure)\\.json$/.test(e.name))results.push({path:p.relative(root,path),result:JSON.parse(fs.readFileSync(path,'utf8'))})}}walk(root);console.log(JSON.stringify(results))`;
        const probes = JSON.parse((await ssh(`/usr/local/bin/node -e ${quote(scan)}`)).stdout); await f.writeEvidence(`${home.role}-linux-probes.json`, probes);
        signal.throwIfAborted();
        await network("evidence", `${home.role}-after-turns`);
      } finally {
        await stopRuntime();
        const sanitized = cloudSanitizeLog(io.log(), f.secrets); cloudPublic(sanitized);
        await writeFile(join(f.evidence, `${home.role}-linux-runtime.log`), sanitized, { mode: 0o600 });
      }
    } };
  }
  const fixtureSupport = await Promise.all(supportNames.map(async path => ({ path, sha256: createHash("sha256").update(await readFile(join(support, path))).digest("hex") })));
  await f.writeEvidence("linux-artifact.json", { owner: profile.owner, packageTreeSha256: inventory.treeSha256, packageFiles: inventory.files.length, fixtureSupport,
    vm: { instance: profile.instance, architecture: "arm64", os: "Ubuntu 24.04", bubblewrapProfile: "momo-h5-bwrap" }, trustedCa: true });
  return { browser, startRuntime, stopRuntime, guest, close };
}
