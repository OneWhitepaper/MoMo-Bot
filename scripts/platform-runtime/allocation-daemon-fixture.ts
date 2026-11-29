import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { dockerAllocationDaemon, openFleetAllocations, type AllocationIdentity } from "./fleet-fixture-allocations.ts";

const imageId = "sha256:88e480776c6149ff1d098cd304f44bf18057fb5d284a3329b78162d29821e28c";
const source = fileURLToPath(import.meta.url), helper = fileURLToPath(new URL("./fleet-fixture-allocations.ts", import.meta.url));
const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
type Inputs = { version: 1; owner: string; dockerPath: string; dockerEndpoint: string; imageId: string; sourceSha256: string; helperSha256: string };
const context = (inputs: Inputs) => ({ fixture: "momo.allocation-daemon", dockerPath: inputs.dockerPath, dockerEndpoint: inputs.dockerEndpoint,
  admissionSha256: digest(JSON.stringify(inputs)), fixtureSourceSha256: inputs.sourceSha256, allocationHelperSha256: inputs.helperSha256 });

function http(socketPath: string, path: string, method: "GET" | "POST", body?: unknown, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
  return new Promise((resolveRequest, reject) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const outgoing = request({ socketPath, path, method, signal, agent: false, headers: bytes ? { "content-type": "application/json", "content-length": String(bytes.length) } : {} }, response => {
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 65_536) { response.destroy(new Error("Bounded daemon response exceeded")); return; }
        chunks.push(chunk);
      });
      response.once("error", reject);
      response.once("end", () => {
        try { resolveRequest({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
        catch (error) { reject(error); }
      });
    });
    outgoing.setTimeout(10_000, () => outgoing.destroy(new Error("Daemon request deadline")));
    outgoing.once("error", reject); outgoing.end(bytes);
  });
}

function createBody(identity: AllocationIdentity) {
  return { Image: imageId, Cmd: ["/bin/true"], Labels: { "momo.fixture": identity.fixture, "momo.fixture.owner": identity.owner },
    HostConfig: { NetworkMode: "none", ReadonlyRootfs: true, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], Memory: 64 * 1024 * 1024, PidsLimit: 16 } };
}

async function load(directory: string): Promise<Inputs> {
  assert.ok(isAbsolute(directory) && await realpath(directory) === directory);
  const stat = await lstat(directory), inputFile = join(directory, "inputs.json"), file = await lstat(inputFile);
  assert.ok(stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid!());
  assert.ok(file.isFile() && file.nlink === 1 && file.uid === process.getuid!() && (file.mode & 0o077) === 0 && file.size < 8192);
  const inputs: Inputs = JSON.parse(await readFile(inputFile, "utf8"));
  assert.equal(inputs.version, 1); assert.equal(inputs.imageId, imageId);
  assert.match(inputs.dockerEndpoint, /^unix:\/\/[A-Za-z0-9_./-]+$/u); assert.ok(isAbsolute(inputs.dockerPath));
  assert.equal(inputs.sourceSha256, digest(await readFile(source))); assert.equal(inputs.helperSha256, digest(await readFile(helper)));
  return inputs;
}

function daemonFor(inputs: Inputs, directory: string, commands: unknown[]) {
  return dockerAllocationDaemon(async (argv, timeout) => {
    const result = await promisify(execFile)(inputs.dockerPath, ["--host", inputs.dockerEndpoint, ...argv], {
      env: { PATH: "/usr/bin:/bin", HOME: directory, DOCKER_CONFIG: join(directory, "docker-config") }, timeout, maxBuffer: 1024 * 1024,
    });
    commands.push({ argv, stdout: result.stdout, stderr: result.stderr }); return result;
  });
}

async function child(directory: string) {
  const inputs = await load(directory), journal = openFleetAllocations(directory, context(inputs), { owner: inputs.owner });
  try {
    await journal.create("delayed-response", async identity => {
      await writeFile(join(directory, "identity.json"), JSON.stringify(identity), { mode: 0o600, flag: "wx" });
      const reply = await http(join(directory, "proxy.sock"), `/containers/create?name=${identity.name}`, "POST", createBody(identity), AbortSignal.timeout(150));
      assert.equal(reply.status, 201); return (reply.body as { Id: string }).Id;
    });
    process.exitCode = 38;
  } catch {
    await writeFile(join(directory, "client-deadline.json"), JSON.stringify({ pid: process.pid, phase: journal.records()[0]?.phase }), { mode: 0o600, flag: "wx" });
    process.exitCode = 37;
  }
}

export async function runAllocationDaemonFixture(dockerPath: string, dockerEndpoint: string): Promise<string> {
  assert.ok(isAbsolute(dockerPath)); assert.match(dockerEndpoint, /^unix:\/\/[A-Za-z0-9_./-]+$/u);
  const directory = await mkdtemp(join(await realpath(tmpdir()), "momo-allocation-daemon-"));
  await chmod(directory, 0o700); await mkdir(join(directory, "docker-config"), { mode: 0o700 });
  const inputs: Inputs = { version: 1, owner: randomUUID(), dockerPath, dockerEndpoint, imageId, sourceSha256: digest(await readFile(source)), helperSha256: digest(await readFile(helper)) };
  await writeFile(join(directory, "inputs.json"), JSON.stringify(inputs), { mode: 0o600, flag: "wx" });
  const snapshot = join(directory, "source"); await mkdir(snapshot, { mode: 0o700 });
  const frozenSource = join(snapshot, "allocation-daemon-fixture.ts");
  await writeFile(frozenSource, await readFile(source), { mode: 0o400, flag: "wx" });
  await writeFile(join(snapshot, "fleet-fixture-allocations.ts"), await readFile(helper), { mode: 0o400, flag: "wx" });
  await writeFile(join(directory, "recovery-command.json"), JSON.stringify({ argv: [process.execPath, "--experimental-strip-types", frozenSource, "recover", directory] }), { mode: 0o600, flag: "wx" });
  process.stdout.write(`Allocation daemon evidence: ${directory}\n`);
  const commands: unknown[] = [], daemon = daemonFor(inputs, directory, commands);
  const image = await http(dockerEndpoint.slice("unix://".length), `/images/${imageId}/json`, "GET");
  assert.equal(image.status, 200); assert.equal((image.body as { Id: string }).Id, imageId);
  let received = false, sent = false, allowCommit = false, release!: () => void, finished!: () => void;
  const gate = new Promise<void>(resolveGate => { release = resolveGate; });
  const committed = new Promise<void>(resolveCommit => { finished = resolveCommit; });
  let transportFailure: unknown;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      assert.equal(received, false); received = true;
      const identity: AllocationIdentity = JSON.parse(await readFile(join(directory, "identity.json"), "utf8"));
      assert.equal(identity.owner, inputs.owner); assert.equal(identity.fixture, "momo.allocation-daemon");
      assert.match(identity.name, /^momo-fleet-readonly-[0-9a-f-]{36}$/u);
      assert.equal(incoming.method, "POST"); assert.equal(incoming.url, `/containers/create?name=${identity.name}`);
      let size = 0; const chunks: Buffer[] = [];
      for await (const chunk of incoming) { size += chunk.length; assert.ok(size <= 4096); chunks.push(chunk); }
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), createBody(identity));
      await writeFile(join(directory, "proxy-received.json"), JSON.stringify({ name: identity.name, requestSha256: digest(Buffer.concat(chunks)) }), { mode: 0o600, flag: "wx" });
      await gate;
      assert.ok(allowCommit, "Fixture cancelled before daemon dispatch");
      sent = true;
      const response = await http(dockerEndpoint.slice("unix://".length), `/containers/create?name=${identity.name}`, "POST", createBody(identity));
      await writeFile(join(directory, "daemon-create-response.json"), JSON.stringify(response), { mode: 0o600, flag: "wx" });
      assert.equal(response.status, 201); assert.match((response.body as { Id: string }).Id, /^[0-9a-f]{64}$/u);
      outgoing.destroy();
    } catch (error) { transportFailure = error; outgoing.destroy(); }
    finally { finished(); }
  });
  await new Promise<void>(resolveListen => proxy.listen(join(directory, "proxy.sock"), resolveListen));
  await chmod(join(directory, "proxy.sock"), 0o600);
  let owner: ReturnType<typeof openFleetAllocations> | undefined, failure: unknown;
  let processChild: ReturnType<typeof spawn> | undefined;
  try {
    processChild = spawn(process.execPath, ["--experimental-strip-types", frozenSource, "child", directory], { env: { PATH: "/usr/bin:/bin", HOME: directory, TMPDIR: directory }, stdio: "ignore" });
    const exit = await new Promise<{ code: number | null; signal: string | null }>((resolveExit, reject) => {
      const timer = setTimeout(() => processChild!.kill("SIGKILL"), 10_000);
      processChild!.once("error", reject);
      processChild!.once("exit", (code, signal) => { clearTimeout(timer); resolveExit({ code, signal }); });
    });
    assert.equal(exit.code, 37); assert.equal(exit.signal, null); assert.equal(received, true); assert.equal(sent, false);
    owner = openFleetAllocations(directory, context(inputs));
    await assert.rejects(owner.recover(daemon), /completion unresolved/);
    await assert.rejects(owner.create("must-not-dispatch", async () => { throw new Error("Unexpected second dispatch"); }), /unresolved allocation/);
    await writeFile(join(directory, "before-daemon-commit.json"), JSON.stringify(owner.records()), { mode: 0o600, flag: "wx" });
    allowCommit = true; release(); await committed;
    if (transportFailure) throw transportFailure;
    let removeCalls = 0;
    await assert.rejects(owner.recover({ ...daemon, async remove() { removeCalls++; throw new Error("controlled removal response loss before transport"); } }), /controlled removal/);
    assert.equal(removeCalls, 1);
    await writeFile(join(directory, "after-removal-failure.json"), JSON.stringify(owner.records()), { mode: 0o600, flag: "wx" });
    owner.close(); owner = openFleetAllocations(directory, context(inputs));
    await owner.recover(daemon);
    assert.equal(owner.records()[0]?.phase, "removed");
    assert.equal(owner.records()[0]?.witness?.kind, "resource-observation");
    await writeFile(join(directory, "report.json"), JSON.stringify({ status: "passed", child: { pid: processChild.pid, ...exit }, createRequests: 1,
      containerStarted: false, records: owner.records(), limitation: "One real create with a deliberately delayed local transport; removal failure injected before dispatch. Not daemon power-loss or Fleet inspector evidence." }, null, 2), { mode: 0o600, flag: "wx" });
  } catch (error) { failure = error; }
  finally {
    if (received) { release(); await committed; }
    if (processChild && processChild.exitCode === null && processChild.signalCode === null) processChild.kill("SIGKILL");
    try {
      owner ??= openFleetAllocations(directory, context(inputs));
      await owner.recover(daemon);
    } catch (error) { failure = failure ? new AggregateError([failure, error], "Allocation failure and unresolved cleanup") : error; }
    finally { owner?.close(); }
    proxy.closeAllConnections(); await new Promise<void>(resolveClose => proxy.close(() => resolveClose()));
    await writeFile(join(directory, "commands.json"), JSON.stringify(commands, null, 2), { mode: 0o600, flag: "wx" });
  }
  if (failure) throw new Error(`Allocation fixture failed; retained recovery state: ${directory}`, { cause: failure });
  return directory;
}

if (process.argv[1] && resolve(process.argv[1]) === source) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === "child") { assert.equal(args.length, 1); await child(args[0]!); }
  else if (mode === "run") { assert.equal(args.length, 2); await runAllocationDaemonFixture(args[0]!, args[1]!); }
  else if (mode === "recover") {
    assert.equal(args.length, 1);
    const directory = await realpath(args[0]!), inputs = await load(directory), commands: unknown[] = [], journal = openFleetAllocations(directory, context(inputs));
    try { await journal.recover(daemonFor(inputs, directory, commands)); }
    finally { await writeFile(join(directory, `recovery-${randomUUID()}.json`), JSON.stringify({ commands, records: journal.records() }), { mode: 0o600, flag: "wx" }); journal.close(); }
  } else throw new Error("Expected run DOCKER_PATH unix:///DAEMON_SOCKET, recover EVIDENCE_DIRECTORY, or the fixture-only child mode");
}
