import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, it, vi } from "vitest";
import { serializeFleetBootstrap, type FleetBootstrap } from "./fleet-bootstrap.ts";
import { createPreparedFleetPublication, serializeFleetPublication } from "./fleet-publication.ts";

const io = vi.hoisted(() => {
  const require = Object.assign(vi.fn(), { cache: Object.create(null) as Record<string, unknown> });
  return { open: vi.fn(), stat: vi.fn(), read: vi.fn(), close: vi.fn(), snapshot: vi.fn(), require,
    createRequire: vi.fn(() => require) };
});
vi.mock("node:fs", async () => ({ ...await vi.importActual<typeof import("node:fs")>("node:fs"),
  openSync: io.open, fstatSync: io.stat, readSync: io.read, closeSync: io.close }));
vi.mock("node:module", async () => ({ ...await vi.importActual<typeof import("node:module")>("node:module"), createRequire: io.createRequire }));

const descriptors = Object.fromEntries(["platform", "arch", "geteuid"].map(key => [key, Object.getOwnPropertyDescriptor(process, key)]));
type Artifact = { bytes: Buffer; revision: bigint; inode: bigint };
const artifacts = new Map<string, Artifact>(), opened = new Map<number, Artifact>();
const nativeBinary = Buffer.from("synthetic-portable-loader-input");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const json = (value: unknown) => Buffer.from(JSON.stringify(value));
const uuid = (number: number) => `00000000-1111-4111-8111-${String(number).padStart(12, "0")}`;
const hostId = uuid(1), generation = uuid(2), bootstrapId = uuid(3), workspaceId = uuid(4), operationId = uuid(5);
const genesis = { version: 2 as const, hostId, generation, revision: 1, recoveryRequiredJobId: null, domain: "fleet.example",
  nextPort: 9120, nextUid: 3712, workspaces: {}, tombstones: [] };
const workspace = { slug: "lab", host: "lab.fleet.example", port: 9100, webhookPort: 9101, status: "suspended" as const,
  createdAt: "2025-01-01T00:00:00.000Z" };
const legacy = { version: 1, domain: genesis.domain, nextPort: genesis.nextPort, workspaces: { lab: workspace } };
const imported = { ...genesis, workspaces: { lab: { ...workspace,
  reservation: { workspaceId, slug: "lab", unixUser: "omb-lab", uid: 3612, gid: 3812,
    home: "/var/lib/openmausbot/lab", dataDir: "/var/lib/openmausbot/lab/.openmausbot", port: 9100, webhookPort: 9101 },
  currentRelease: null, previousRelease: null, activeJobId: null } } };
const manifest = (patch: Record<string, unknown> = {}) => ({ schemaVersion: 1, kind: "momo.fleet-store.readonly", platform: "linux",
  architecture: "x64", libc: "glibc", napiVersion: 8, sourceSha256: "a".repeat(64), headerTreeSha256: "b".repeat(64),
  compilerSha256: "c".repeat(64), binarySha256: hash(nativeBinary), binaryBytes: nativeBinary.length, ...patch });
function setManifest(value: string | object) {
  artifacts.set("manifest.json", { bytes: typeof value === "string" ? Buffer.from(value) : json(value), revision: 1n, inode: 2n });
}
function authority(platform = "linux", uid = 0, architecture = "x64") {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  Object.defineProperty(process, "arch", { value: architecture, configurable: true });
  Object.defineProperty(process, "geteuid", { value: () => uid, configurable: true });
}
function bootstrap(phase: FleetBootstrap["phase"], useLegacy = false): Buffer {
  return Buffer.from(serializeFleetBootstrap({ format: "openmausbot.fleet.bootstrap", version: 1, bootstrapId, phase,
    origin: useLegacy ? { kind: "legacy-v1", original: json(legacy) } : { kind: "empty" }, genesis: json(useLegacy ? imported : genesis) }));
}
const snapshot = (current: Uint8Array | null = null, origin: Uint8Array | null = null,
  jobs: { operationId: string; bytes: Uint8Array }[] = []) => ({ status: "snapshot", current, bootstrap: origin, jobs });
const load = () => import("./fleet-store.ts");
function pendingJob() {
  const prepared = createPreparedFleetPublication(JSON.stringify(imported), { version: 1, kind: "remote", action: "suspend",
    operationId, hostId, generation, expectedRevision: 1, workspaceIds: [workspaceId] });
  return { operationId, bytes: Buffer.from(serializeFleetPublication(prepared.envelope)) };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  authority();
  artifacts.clear();
  opened.clear();
  for (const key of Object.keys(io.require.cache)) delete io.require.cache[key];
  artifacts.set("fleet-store.node", { bytes: nativeBinary, revision: 1n, inode: 3n });
  setManifest(manifest());
  io.snapshot.mockReturnValue(snapshot());
  io.require.mockImplementation(() => ({ snapshot: io.snapshot }));
  io.open.mockImplementation((path: URL) => {
    const name = path.pathname.split("/").at(-1)!;
    assert.match(path.pathname, /\/native\/fleet-store\/linux-(?:arm64|x64)-gnu\/(?:fleet-store\.node|manifest\.json)$/);
    const file = artifacts.get(name);
    if (!file) throw Object.assign(new Error("synthetic missing artifact"), { code: "ENOENT" });
    const fd = opened.size + 10;
    opened.set(fd, file);
    return fd;
  });
  io.stat.mockImplementation((fd: number) => {
    const file = opened.get(fd)!;
    return { isFile: () => true, dev: 1n, ino: file.inode, mode: 0o100555n, uid: 0n, gid: 0n, nlink: 1n,
      size: BigInt(file.bytes.length), mtimeNs: file.revision, ctimeNs: file.revision };
  });
  io.read.mockImplementation((fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
    const data = opened.get(fd)!.bytes;
    return data.copy(buffer, offset, position, Math.min(data.length, position + length));
  });
  io.close.mockImplementation((fd: number) => { assert.ok(opened.has(fd)); });
});
afterEach(() => {
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (descriptor) Object.defineProperty(process, key, descriptor);
    else Reflect.deleteProperty(process, key);
  }
});

it("does no artifact or native I/O while the public module is evaluated", async () => {
  await load();
  assert.equal(io.open.mock.calls.length, 0);
  assert.equal(io.require.mock.calls.length, 0);
  assert.equal(io.snapshot.mock.calls.length, 0);
});

it("refuses extra arguments before inspecting any argument or authority", async () => {
  authority("darwin", 501);
  let touches = 0;
  const argument = new Proxy({}, { get: () => { touches++; throw new Error("argument observed"); },
    ownKeys: () => { touches++; throw new Error("argument enumerated"); } });
  const { inspectFleetStore } = await load();
  assert.deepEqual((inspectFleetStore as (...args: unknown[]) => unknown)(argument), { status: "unavailable", reason: "arguments_not_supported" });
  assert.equal(touches, 0);
  assert.equal(io.open.mock.calls.length, 0);
});

it("refuses platform, root and target failures before artifact I/O", async () => {
  const { inspectFleetStore } = await load();
  authority("darwin");
  assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "unsupported_platform" });
  authority("linux", 501);
  assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "root_required" });
  authority("linux", 0, "riscv64");
  assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "artifact_unavailable" });
  assert.equal(io.open.mock.calls.length, 0);
});

it("refuses missing artifacts without invoking the private snapshot", async () => {
  artifacts.delete("manifest.json");
  assert.deepEqual((await load()).inspectFleetStore(), { status: "unavailable", reason: "artifact_unavailable" });
  assert.equal(io.require.mock.calls.length, 0);
  assert.equal(io.snapshot.mock.calls.length, 0);
});

it("accepts the actual build-style indented manifest and maps the private result", async () => {
  setManifest(`${JSON.stringify(manifest(), null, 2)}\n`);
  io.snapshot.mockReturnValue({ status: "unavailable", reason: "host_busy" });
  assert.deepEqual((await load()).inspectFleetStore(), { status: "unavailable", reason: "host_busy" });
  assert.equal(io.require.mock.calls.length, 1);
  assert.equal(io.snapshot.mock.calls.length, 1);
});

for (const [name, text] of [
  ["wrong target", JSON.stringify(manifest({ architecture: "arm64" }))],
  ["wrong ABI", JSON.stringify(manifest({ napiVersion: 9 }))],
  ["wrong digest", JSON.stringify(manifest({ binarySha256: "0".repeat(64) }))],
  ["unknown field", JSON.stringify(manifest({ extra: true }))],
  ["duplicate field", JSON.stringify(manifest()).replace(/}$/, ',"schemaVersion":1}')],
  ["escaped field", JSON.stringify(manifest()).replace('"schemaVersion"', '"schema\\u0056ersion"')],
  ["unsafe size", JSON.stringify(manifest({ binaryBytes: Number.MAX_SAFE_INTEGER + 1 }))],
] as const) it(`refuses a manifest with ${name} before native invocation`, async () => {
  setManifest(text);
  assert.deepEqual((await load()).inspectFleetStore(), { status: "unavailable", reason: "artifact_invalid" });
  assert.equal(io.snapshot.mock.calls.length, 0);
});

it("refuses multiply linked artifacts", async () => {
  const ordinaryStat = io.stat.getMockImplementation()!;
  io.stat.mockImplementation((fd: number) => ({ ...ordinaryStat(fd), nlink: 2n }));
  assert.deepEqual((await load()).inspectFleetStore(), { status: "unavailable", reason: "artifact_invalid" });
  assert.equal(io.require.mock.calls.length, 0);
});

it("suppresses artifact open and close errors", async () => {
  const { inspectFleetStore } = await load();
  io.open.mockImplementationOnce(() => { throw Object.assign(new Error("private artifact path"), { code: "ENXIO" }); });
  assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "artifact_invalid" });
  io.close.mockImplementationOnce(() => { throw new Error("private close error"); });
  assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "artifact_invalid" });
  assert.equal(io.require.mock.calls.length, 0);
});

it("refuses a binding accessor without evaluating it", async () => {
  let touched = false;
  io.require.mockReturnValueOnce({ get snapshot() { touched = true; return io.snapshot; } });
  assert.deepEqual((await load()).inspectFleetStore(), { status: "unavailable", reason: "artifact_invalid" });
  assert.equal(touched, false);
  assert.equal(io.snapshot.mock.calls.length, 0);
});

it("refuses a preloaded binding rather than adopting the require cache", async () => {
  const { inspectFleetStore } = await load();
  const filename = new URL("./native/fleet-store/linux-x64-gnu/fleet-store.node", import.meta.url).pathname;
  io.require.cache[filename] = {};
  assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "artifact_invalid" });
  assert.equal(io.require.mock.calls.length, 0);
});

it("rechecks artifact bindings after loading and on every later inspection", async () => {
  const { inspectFleetStore } = await load();
  assert.deepEqual(inspectFleetStore(), { status: "observed", bootstrap: "absent", content: "uninitialized" });
  artifacts.get("manifest.json")!.revision++;
  assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "artifact_invalid" });
  assert.equal(io.snapshot.mock.calls.length, 1);
  assert.equal(io.require.mock.calls.length, 1);
});

it("refuses an artifact change during native loading", async () => {
  io.require.mockImplementation(() => {
    artifacts.get("fleet-store.node")!.revision++;
    return { snapshot: io.snapshot };
  });
  assert.deepEqual((await load()).inspectFleetStore(), { status: "unavailable", reason: "artifact_invalid" });
  assert.equal(io.snapshot.mock.calls.length, 0);
});

for (const reason of ["primitive_unavailable", "layout_unavailable", "host_busy", "unsafe_store", "snapshot_limit", "snapshot_changed", "snapshot_failed", "cleanup_failed"] as const) {
  it(`preserves bounded native refusal ${reason}`, async () => {
    io.snapshot.mockReturnValue({ status: "unavailable", reason });
    assert.deepEqual((await load()).inspectFleetStore(), { status: "unavailable", reason });
    assert.deepEqual(io.snapshot.mock.calls[0], []);
  });
}

it("does not leak native exceptions, unknown reasons or accessor fields", async () => {
  const { inspectFleetStore } = await load();
  io.snapshot.mockImplementationOnce(() => { throw new Error("secret absolute path"); });
  assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "snapshot_failed" });
  for (const reason of ["secret absolute path", "artifact_unavailable", "artifact_invalid"]) {
    io.snapshot.mockReturnValueOnce({ status: "unavailable", reason });
    assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "snapshot_failed" });
  }
  let touched = false;
  io.snapshot.mockReturnValueOnce({ status: "snapshot", current: null, bootstrap: null, get jobs() { touched = true; return []; } });
  assert.deepEqual(inspectFleetStore(), { status: "unavailable", reason: "snapshot_failed" });
  assert.equal(touched, false);
});

it("does not adopt current bytes or jobs without an actual bootstrap origin", async () => {
  const { inspectFleetStore } = await load();
  for (const input of [snapshot(json(genesis)), snapshot(json(legacy)), snapshot(null, null, [pendingJob()])]) {
    io.snapshot.mockReturnValueOnce(input);
    assert.deepEqual(inspectFleetStore(), { status: "observed", bootstrap: "absent", content: "blocked" });
  }
});

it("blocks malformed bootstrap bytes without exposing their contents", async () => {
  io.snapshot.mockReturnValue(snapshot(null, Buffer.from("private invalid envelope")));
  assert.deepEqual((await load()).inspectFleetStore(), { status: "observed", bootstrap: "invalid", content: "blocked" });
});

it("only reports prepared pending at its exact predecessor or embedded genesis", async () => {
  const { inspectFleetStore } = await load();
  for (const [origin, current, content] of [
    [bootstrap("prepared"), null, "pending"], [bootstrap("prepared"), json(genesis), "pending"],
    [bootstrap("prepared"), json({ ...genesis, revision: 2 }), "blocked"],
    [bootstrap("prepared", true), json(legacy), "pending"], [bootstrap("prepared", true), json(imported), "pending"],
    [bootstrap("prepared", true), null, "blocked"],
    [bootstrap("prepared", true), Buffer.from(` ${JSON.stringify(legacy)}`), "blocked"],
  ] as const) {
    io.snapshot.mockReturnValueOnce(snapshot(current, origin));
    assert.deepEqual(inspectFleetStore(), { status: "observed", bootstrap: "prepared", content });
  }
  io.snapshot.mockReturnValueOnce(snapshot(json(imported), bootstrap("prepared", true), [pendingJob()]));
  assert.deepEqual(inspectFleetStore(), { status: "observed", bootstrap: "prepared", content: "blocked" });
});

it("passes the actual committed genesis to history without promoting missing or disconnected current", async () => {
  const { inspectFleetStore } = await load();
  for (const [current, content] of [[json(genesis), "closed"], [null, "uninitialized"], [json({ ...genesis, revision: 2 }), "uninitialized"],
    [json({ version: 1, domain: genesis.domain, nextPort: genesis.nextPort, workspaces: {} }), "legacy"],
    [Buffer.from("invalid registry"), "blocked"]] as const) {
    io.snapshot.mockReturnValueOnce(snapshot(current, bootstrap("committed")));
    assert.deepEqual(inspectFleetStore(), { status: "observed", bootstrap: "committed", content });
  }
});

it("preserves unresolved history and blocks a filename/command identity mismatch", async () => {
  const { inspectFleetStore } = await load();
  const job = pendingJob(), origin = bootstrap("committed", true);
  io.snapshot.mockReturnValueOnce(snapshot(json(imported), origin, [job]));
  assert.deepEqual(inspectFleetStore(), { status: "observed", bootstrap: "committed", content: "unresolved" });
  io.snapshot.mockReturnValueOnce(snapshot(json(imported), origin, [{ ...job, operationId: uuid(6) }]));
  assert.deepEqual(inspectFleetStore(), { status: "observed", bootstrap: "committed", content: "blocked" });
  io.snapshot.mockReturnValueOnce(snapshot(json(imported), origin, [job, job]));
  assert.deepEqual(inspectFleetStore(), { status: "observed", bootstrap: "committed", content: "blocked" });
});
