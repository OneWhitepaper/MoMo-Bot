import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { parseFleetBootstrap, type FleetBootstrap } from "./fleet-bootstrap.ts";
import { analyzeFleetPublicationHistory } from "./fleet-publication-history.ts";
import { parseFleetPublication } from "./fleet-publication.ts";

type UnavailableReason = "arguments_not_supported" | "unsupported_platform" | "root_required" | "artifact_unavailable"
  | "artifact_invalid" | "primitive_unavailable" | "layout_unavailable" | "host_busy" | "unsafe_store"
  | "snapshot_limit" | "snapshot_changed" | "snapshot_failed" | "cleanup_failed";
type BootstrapState = "absent" | "prepared" | "committed" | "invalid";
type ContentState = "uninitialized" | "legacy" | "pending" | "closed" | "unresolved" | "blocked";
type UnavailableInspection = { readonly status: "unavailable"; readonly reason: UnavailableReason };

export type FleetStoreInspection =
  | UnavailableInspection
  | { readonly status: "observed"; readonly bootstrap: BootstrapState; readonly content: ContentState };

type NativeSnapshotResult = UnavailableInspection | { readonly status: "loaded"; readonly raw: unknown };

interface Snapshot {
  current: Uint8Array | null;
  bootstrap: Uint8Array | null;
  jobs: { operationId: string; bytes: Uint8Array }[];
}

interface NativeManifest {
  schemaVersion: 1;
  kind: "momo.fleet-store.readonly";
  platform: "linux";
  architecture: "arm64" | "x64";
  libc: "glibc";
  napiVersion: 8;
  sourceSha256: string;
  headerTreeSha256: string;
  compilerSha256: string;
  binarySha256: string;
  binaryBytes: number;
}

const mib = 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const nativeReasons = new Set<UnavailableReason>(["arguments_not_supported", "root_required", "primitive_unavailable", "layout_unavailable",
  "host_busy", "unsafe_store", "snapshot_limit", "snapshot_changed", "snapshot_failed", "cleanup_failed"]);
const manifestFields = ["schemaVersion", "kind", "platform", "architecture", "libc", "napiVersion", "sourceSha256", "headerTreeSha256",
  "compilerSha256", "binarySha256", "binaryBytes"];
const bytePrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (base: object, key: string) => Object.getOwnPropertyDescriptor(base, key)!.get!;
const byteBuffer = getter(bytePrototype, "buffer"), byteOffset = getter(bytePrototype, "byteOffset"), byteLength = getter(bytePrototype, "byteLength");
const resizable = getter(ArrayBuffer.prototype, "resizable"), detached = getter(ArrayBuffer.prototype, "detached");
const localRequire = createRequire(import.meta.url);
let loaded: { path: string; identity: string; manifest: string; snapshot: () => unknown } | undefined;

const unavailable = (reason: UnavailableReason): UnavailableInspection => ({ status: "unavailable", reason });
const observed = (bootstrap: BootstrapState, content: ContentState): FleetStoreInspection => ({ status: "observed", bootstrap, content });
function invalid(): never { throw new Error("Invalid fleet inspection data"); }

function record(input: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || types.isProxy(input)) invalid();
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const keys = Reflect.ownKeys(input);
  if (keys.length !== fields.length) invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== "string" || !fields.includes(key)) invalid();
    const property = Object.getOwnPropertyDescriptor(input, key);
    if (!property?.enumerable || !("value" in property)) invalid();
    result[key] = property.value;
  }
  return result;
}

function bytes(input: unknown, maximum: number): Uint8Array {
  if (types.isProxy(input) || !types.isUint8Array(input)) invalid();
  const buffer = byteBuffer.call(input) as ArrayBuffer;
  if (!types.isArrayBuffer(buffer) || resizable.call(buffer) || detached.call(buffer)) invalid();
  const size = byteLength.call(input) as number;
  if (size > maximum) invalid();
  return new Uint8Array(new Uint8Array(buffer, byteOffset.call(input) as number, size));
}

function snapshotData(input: unknown): Snapshot | FleetStoreInspection {
  if (input && typeof input === "object" && !types.isProxy(input)) {
    const status = Object.getOwnPropertyDescriptor(input, "status");
    if (status && "value" in status && status.value === "unavailable") {
      const data = record(input, ["status", "reason"]);
      if (typeof data.reason === "string" && nativeReasons.has(data.reason as UnavailableReason)) return unavailable(data.reason as UnavailableReason);
      invalid();
    }
  }
  const data = record(input, ["status", "current", "bootstrap", "jobs"]);
  if (data.status !== "snapshot" || types.isProxy(data.jobs) || !Array.isArray(data.jobs) || Object.getPrototypeOf(data.jobs) !== Array.prototype) invalid();
  const length: unknown = Object.getOwnPropertyDescriptor(data.jobs, "length")?.value;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length > 10000 || Reflect.ownKeys(data.jobs).length !== length + 1) invalid();
  const jobs: Snapshot["jobs"] = [];
  let total = 0;
  for (let index = 0; index < length; index++) {
    const item = Object.getOwnPropertyDescriptor(data.jobs, String(index));
    if (!item?.enumerable || !("value" in item)) invalid();
    const entry = record(item.value, ["operationId", "bytes"]);
    if (typeof entry.operationId !== "string" || !uuid.test(entry.operationId)) invalid();
    const raw = bytes(entry.bytes, Math.min(8 * mib + 8192, 64 * mib - total));
    total += raw.byteLength;
    if (total > 64 * mib) invalid();
    jobs.push({ operationId: entry.operationId, bytes: raw });
  }
  return { current: data.current === null ? null : bytes(data.current, 8 * mib),
    bootstrap: data.bootstrap === null ? null : bytes(data.bootstrap, 24 * mib), jobs };
}

function utf8(raw: Uint8Array): string {
  if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) invalid();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
}

function sameBytes(left: Uint8Array | null, right: Uint8Array): boolean {
  return left !== null && left.byteLength === right.byteLength && left.every((value, index) => value === right[index]);
}

function classify(snapshot: Snapshot): FleetStoreInspection {
  let bootstrap: FleetBootstrap | null = null;
  if (snapshot.bootstrap !== null) {
    try { bootstrap = parseFleetBootstrap(snapshot.bootstrap); }
    catch { return observed("invalid", "blocked"); }
  }
  const phase = bootstrap?.phase ?? "absent";
  for (const job of snapshot.jobs) {
    try { if (parseFleetPublication(job.bytes).record.command.operationId !== job.operationId) return observed(phase, "blocked"); }
    catch { return observed(phase, "blocked"); }
  }
  if (!bootstrap) {
    if (snapshot.jobs.length) return observed("absent", "blocked");
    if (snapshot.current === null) return observed("absent", "uninitialized");
    return observed("absent", "blocked");
  }
  if (bootstrap.phase === "prepared") {
    if (snapshot.jobs.length) return observed("prepared", "blocked");
    const predecessor = bootstrap.origin.kind === "empty" ? snapshot.current === null : sameBytes(snapshot.current, bootstrap.origin.original);
    return observed("prepared", predecessor || sameBytes(snapshot.current, bootstrap.genesis) ? "pending" : "blocked");
  }
  try {
    const history = analyzeFleetPublicationHistory({ current: snapshot.current, genesis: bootstrap.genesis, jobs: snapshot.jobs });
    if (history.classification === "closed") return observed("committed", "closed");
    if (history.classification === "unresolved") return observed("committed", "unresolved");
    if (history.classification === "uninitialized") return observed("committed", history.reason === "legacy_registry" ? "legacy" : "uninitialized");
    return observed("committed", "blocked");
  } catch { return observed("committed", "blocked"); }
}

function manifestData(raw: Uint8Array, architecture: "arm64" | "x64"): NativeManifest {
  const text = utf8(raw);
  const value: Record<string, string | number> = Object.create(null);
  const start = /^[\t\n\r ]*\{/y;
  const field = /[\t\n\r ]*"([^"\\]*)"[\t\n\r ]*:[\t\n\r ]*("([^"\\]*)"|0|[1-9][0-9]*)[\t\n\r ]*([,}])/y;
  if (!start.test(text)) invalid();
  let cursor = start.lastIndex;
  for (;;) {
    field.lastIndex = cursor;
    const match = field.exec(text);
    if (!match || !manifestFields.includes(match[1]!) || Object.hasOwn(value, match[1]!)) invalid();
    value[match[1]!] = match[2]!.startsWith('"') ? match[3]! : Number(match[2]);
    cursor = field.lastIndex;
    if (match[4] === "}") break;
  }
  if (!/^[\t\n\r ]*$/.test(text.slice(cursor)) || Object.keys(value).length !== manifestFields.length
    || value.schemaVersion !== 1 || value.kind !== "momo.fleet-store.readonly" || value.platform !== "linux"
    || value.architecture !== architecture || value.libc !== "glibc" || value.napiVersion !== 8
    || typeof value.binaryBytes !== "number" || !Number.isSafeInteger(value.binaryBytes) || value.binaryBytes <= 0 || value.binaryBytes > 64 * mib
    || ["sourceSha256", "headerTreeSha256", "compilerSha256", "binarySha256"].some((key) => typeof value[key] !== "string" || !digest.test(value[key] as string))) invalid();
  return value as unknown as NativeManifest;
}

function artifact(url: URL, maximum: number): { bytes: Uint8Array; identity: string } {
  const fd = openSync(url, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maximum)) invalid();
    const raw = Buffer.alloc(Number(before.size) + 1);
    let size = 0;
    for (;;) {
      const read = readSync(fd, raw, size, raw.byteLength - size, size);
      if (!read) break;
      size += read;
      if (size === raw.byteLength) invalid();
    }
    const after = fstatSync(fd, { bigint: true });
    const identity = (stat: typeof before) => [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    if (size !== Number(before.size) || identity(before) !== identity(after)) invalid();
    return { bytes: new Uint8Array(raw.subarray(0, size)), identity: identity(before) };
  } finally { closeSync(fd); }
}

function nativeSnapshot(): NativeSnapshotResult {
  const architecture = process.arch;
  if (architecture !== "arm64" && architecture !== "x64") return unavailable("artifact_unavailable");
  const directory = architecture === "arm64" ? new URL("./native/fleet-store/linux-arm64-gnu/", import.meta.url)
    : new URL("./native/fleet-store/linux-x64-gnu/", import.meta.url);
  const binaryUrl = new URL("fleet-store.node", directory), manifestUrl = new URL("manifest.json", directory);
  const path = fileURLToPath(binaryUrl);
  let binary: ReturnType<typeof artifact>, manifestFile: ReturnType<typeof artifact>, manifest: NativeManifest;
  try {
    manifestFile = artifact(manifestUrl, 8192);
    manifest = manifestData(manifestFile.bytes, architecture);
    binary = artifact(binaryUrl, 64 * mib);
  } catch (error) {
    const code = error && typeof error === "object" && !types.isProxy(error) ? Object.getOwnPropertyDescriptor(error, "code")?.value : undefined;
    return unavailable(code === "ENOENT" ? "artifact_unavailable" : "artifact_invalid");
  }
  if (binary.bytes.byteLength !== manifest.binaryBytes || createHash("sha256").update(binary.bytes).digest("hex") !== manifest.binarySha256) return unavailable("artifact_invalid");
  const manifestIdentity = `${manifestFile.identity}:${createHash("sha256").update(manifestFile.bytes).digest("hex")}`;
  if (loaded) {
    if (loaded.path !== path || loaded.identity !== binary.identity || loaded.manifest !== manifestIdentity) return unavailable("artifact_invalid");
  } else {
    try {
      if (Object.hasOwn(localRequire.cache, path)) return unavailable("artifact_invalid");
      const binding: unknown = localRequire(path);
      if (!binding || typeof binding !== "object" || types.isProxy(binding) || Reflect.ownKeys(binding).length !== 1) invalid();
      const method = Object.getOwnPropertyDescriptor(binding, "snapshot");
      if (!method || !("value" in method) || typeof method.value !== "function") invalid();
      const after = artifact(binaryUrl, 64 * mib), afterManifest = artifact(manifestUrl, 8192);
      if (after.identity !== binary.identity || !sameBytes(after.bytes, binary.bytes)
        || afterManifest.identity !== manifestFile.identity || !sameBytes(afterManifest.bytes, manifestFile.bytes)) invalid();
      loaded = { path, identity: binary.identity, manifest: manifestIdentity, snapshot: method.value as () => unknown };
    } catch { return unavailable("artifact_invalid"); }
  }
  try { return { status: "loaded", raw: loaded.snapshot() }; } catch { return unavailable("snapshot_failed"); }
}

export function inspectFleetStore(): FleetStoreInspection {
  if (arguments.length !== 0) return unavailable("arguments_not_supported");
  if (process.platform !== "linux") return unavailable("unsupported_platform");
  if (typeof process.geteuid !== "function" || process.geteuid() !== 0) return unavailable("root_required");
  try {
    const result = nativeSnapshot();
    if (result.status === "unavailable") return result;
    const snapshot = snapshotData(result.raw);
    return "status" in snapshot ? snapshot : classify(snapshot);
  } catch { return unavailable("snapshot_failed"); }
}
