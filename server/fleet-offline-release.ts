import assert from "node:assert/strict";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import type { FleetRegistryRelease } from "./fleet-registry.ts";
import { pinFleetRelease, verifyFleetReleaseBytes, type PinnedFleetRelease } from "./fleet-release.ts";

type Failure = "invalid_release" | "unsafe_path" | "artifact_mismatch" | "invalid_archive" | "invalid_bundle" | "embedded_identity_missing" | "embedded_identity_mismatch"
  | "stage_identity_unconfirmed" | "stage_cleanup_unconfirmed";
type Member = { path: string; kind: "file" | "directory"; mode: number; bytes: Buffer };
type OfflineMetadata = { version: string; platform: string; architecture: string; lockSha256: string; fleet?: unknown; fleetRecipeSha256?: unknown };
type OfflineManifest = { metadata: OfflineMetadata };
type EmbeddedFleetIdentity = Pick<FleetRegistryRelease, "sourceCommit" | "buildId" | "dataSchema" | "readableSchemas">;
const offline: {
  verifyBundle(root: string): Promise<{ manifest: OfflineManifest; manifestSha256: string }>;
  validateLock(lock: unknown, integrity: string): unknown;
  fleetBundleIdentity(source: unknown, metadata: OfflineMetadata, recipeSha256: unknown): EmbeddedFleetIdentity;
  sha256(bytes: Buffer): string;
} = createRequire(import.meta.url)("../scripts/platform-release/linux-offline-core.mjs");
const maximumArchive = 256 * 1024 ** 2, maximumExpanded = 1536 * 1024 ** 2, maximumFile = 512 * 1024 ** 2;
const executableNames = new Set(["bin/momobot", "runtime/node", "payload/node_modules/momobot/cli.js", "payload/node_modules/momobot/dist-server/mcp-server.js",
  "payload/node_modules/@resvg/resvg-js/README.md", "payload/node_modules/@resvg/resvg-js/index.d.ts", "payload/node_modules/@resvg/resvg-js/index.js"]);

export class FleetOfflineReleaseError extends Error {
  readonly code: Failure;
  readonly stageDirectory?: string;
  constructor(code: Failure, options?: ErrorOptions & { stageDirectory: string }) {
    super(`Fleet offline release refused: ${code}`, options);
    this.name = "FleetOfflineReleaseError";
    this.code = code;
    this.stageDirectory = options?.stageDirectory;
  }
}

function requireValue(condition: unknown, code: Failure): asserts condition {
  if (!condition) throw new FleetOfflineReleaseError(code);
}

function canonicalPath(value: string) {
  requireValue(typeof value === "string" && isAbsolute(value) && resolve(value) === value && value.length <= 4096 && !/[\p{Cc}\\]/u.test(value), "unsafe_path");
}

async function privateParent(path: string) {
  canonicalPath(path);
  const info = await lstat(path, { bigint: true });
  requireValue(info.isDirectory() && info.uid === BigInt(process.getuid!()) && (info.mode & 0o077n) === 0n && await realpath(path) === path, "unsafe_path");
  return info;
}

async function archiveBytes(path: string, release: PinnedFleetRelease) {
  canonicalPath(path);
  const before = await lstat(path, { bigint: true });
  requireValue(before.isFile() && before.nlink === 1n && before.uid === BigInt(process.getuid!()) && (before.mode & 0o022n) === 0n
    && before.size <= BigInt(maximumArchive) && await realpath(path) === path, "unsafe_path");
  requireValue(before.size === BigInt(release.bytes), "artifact_mismatch");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    for (const key of ["dev", "ino", "size", "mode", "nlink", "mtimeNs", "ctimeNs"] as const) requireValue(opened[key] === before[key], "unsafe_path");
    const bytes = Buffer.alloc(release.bytes);
    let read = 0;
    while (read < bytes.length) {
      const result = await handle.read(bytes, read, Math.min(65536, bytes.length - read), read);
      requireValue(result.bytesRead > 0, "artifact_mismatch"); read += result.bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    for (const key of ["dev", "ino", "size", "mode", "nlink", "mtimeNs", "ctimeNs"] as const) requireValue(opened[key] === after[key], "unsafe_path");
    try { verifyFleetReleaseBytes(release, bytes); } catch { throw new FleetOfflineReleaseError("artifact_mismatch"); }
    return bytes;
  } finally { await handle.close(); }
}

function text(bytes: Buffer) {
  const end = bytes.indexOf(0);
  if (end >= 0) requireValue(bytes.subarray(end).every(byte => byte === 0), "invalid_archive");
  return new TextDecoder("utf-8", { fatal: true }).decode(end < 0 ? bytes : bytes.subarray(0, end));
}

function number(bytes: Buffer) {
  const value = bytes.toString("ascii").replace(/[\0 ]+$/u, "").replace(/^ +/u, "");
  requireValue(/^[0-7]+$/u.test(value), "invalid_archive");
  const result = Number.parseInt(value, 8); requireValue(Number.isSafeInteger(result) && result >= 0, "invalid_archive"); return result;
}

function paxPath(bytes: Buffer) {
  requireValue(bytes.length > 0 && bytes.length <= 8192, "invalid_archive");
  const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const match = /^([1-9]\d*) path=([^\n]+)\n$/u.exec(value);
  requireValue(match && Number(match[1]) === bytes.length, "invalid_archive");
  return match[2];
}

function members(archive: Buffer): Member[] {
  const bytes = gunzipSync(archive, { maxOutputLength: maximumExpanded });
  requireValue(bytes.length >= 1024 && bytes.length % 512 === 0, "invalid_archive");
  const result: Member[] = [], names = new Set<string>();
  let offset = 0, extended: string | undefined, count = 0;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) {
      requireValue(!extended && bytes.length - offset >= 1024 && bytes.subarray(offset).every(byte => byte === 0), "invalid_archive");
      requireValue(names.has("") && result.length > 1, "invalid_archive");
      const byPath = new Map(result.map(member => [member.path, member]));
      for (const member of result) if (member.path) requireValue(byPath.get(posix.dirname(member.path) === "." ? "" : posix.dirname(member.path))?.kind === "directory", "invalid_archive");
      return result.filter(member => member.path !== "");
    }
    requireValue(++count <= 50_000, "invalid_archive");
    let checksum = 0;
    for (let index = 0; index < 512; index++) checksum += index >= 148 && index < 156 ? 32 : header[index];
    requireValue(number(header.subarray(148, 156)) === checksum && text(header.subarray(257, 263)) === "ustar"
      && text(header.subarray(263, 265)) === "00", "invalid_archive");
    const size = number(header.subarray(124, 136)), mode = number(header.subarray(100, 108)), type = header[156];
    const next = offset + 512 + Math.ceil(size / 512) * 512;
    requireValue(size <= maximumFile && next <= bytes.length && text(header.subarray(157, 257)) === "", "invalid_archive");
    const body = bytes.subarray(offset + 512, offset + 512 + size);
    requireValue(bytes.subarray(offset + 512 + size, next).every(byte => byte === 0), "invalid_archive");
    offset = next;
    if (type === 120) { requireValue(extended === undefined, "invalid_archive"); extended = paxPath(body); continue; }
    requireValue(type === 0 || type === 48 || type === 53, "invalid_archive");
    const kind = type === 53 ? "directory" : "file", prefix = text(header.subarray(345, 500));
    let name = extended ?? (prefix ? `${prefix}/${text(header.subarray(0, 100))}` : text(header.subarray(0, 100))); extended = undefined;
    if (kind === "directory" && name.endsWith("/")) name = name.slice(0, -1);
    requireValue(name === "momo-linux-arm64" || name.startsWith("momo-linux-arm64/"), "invalid_archive");
    const path = name === "momo-linux-arm64" ? "" : name.slice("momo-linux-arm64/".length);
    requireValue(path.length <= 2048 && !/[\p{Cc}\\]/u.test(path) && (!path || path.split("/").every(part => part && part !== "." && part !== ".."))
      && path.split("/").length < 32 && !names.has(path) && ![".installed.json", ".installing"].includes(path), "invalid_archive");
    requireValue(kind === "directory" ? size === 0 && mode === 0o755 : (mode === 0o644 || mode === 0o755) && (mode !== 0o755 || executableNames.has(path)), "invalid_archive");
    requireValue(path !== "" || kind === "directory", "invalid_archive");
    names.add(path); result.push({ path, kind, mode, bytes: body });
  }
  throw new FleetOfflineReleaseError("invalid_archive");
}

function readManifest(entries: Member[], release: PinnedFleetRelease): OfflineManifest & { approvedSha256: string } {
  const entry = entries.find(member => member.path === "manifest.json");
  requireValue(entry?.kind === "file" && entry.mode === 0o644 && entry.bytes.length <= 8 * 1024 ** 2, "invalid_bundle");
  let value: { schemaVersion?: unknown; metadata?: OfflineManifest["metadata"] };
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(entry.bytes)); } catch { throw new FleetOfflineReleaseError("invalid_bundle"); }
  requireValue(value && value.schemaVersion === 1 && value.metadata && typeof value.metadata === "object", "invalid_bundle");
  const metadata = value.metadata;
  requireValue(metadata.version === release.version && metadata.platform === "linux" && metadata.architecture === release.architecture, "embedded_identity_mismatch");
  requireValue(metadata.fleet !== undefined && metadata.fleetRecipeSha256 !== undefined, "embedded_identity_missing");
  return { metadata, approvedSha256: offline.sha256(entry.bytes) };
}

function verifyEmbeddedIdentity(metadata: OfflineMetadata, source: unknown, release: PinnedFleetRelease) {
  requireValue(source !== undefined, "embedded_identity_missing");
  try {
    const identity = offline.fleetBundleIdentity(source, metadata, metadata.fleetRecipeSha256);
    assert.deepEqual(identity, metadata.fleet);
    assert.deepEqual(identity, { sourceCommit: release.sourceCommit, buildId: release.buildId, dataSchema: release.dataSchema, readableSchemas: [...release.readableSchemas] });
  } catch { throw new FleetOfflineReleaseError("embedded_identity_mismatch"); }
}

function entrypointContract(entries: Member[], manifest: OfflineManifest, release: PinnedFleetRelease): unknown {
  const byPath = new Map(entries.map(member => [member.path, member]));
  const file = (path: string, maximum: number, mode = 0o644) => {
    const entry = byPath.get(path); requireValue(entry?.kind === "file" && entry.mode === mode && entry.bytes.length > 0 && entry.bytes.length <= maximum, "invalid_bundle"); return entry.bytes;
  };
  const node = file("runtime/node", maximumFile, 0o755);
  requireValue(node.length >= 64 && node.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) && node[4] === 2 && node[5] === 1 && node[6] === 1 && node.readUInt16LE(18) === 183, "invalid_bundle");
  file("bin/momobot", 65536, 0o755); file("payload/node_modules/momobot/cli.js", 1024 * 1024, 0o755);
  file("payload/node_modules/momobot/dist-server/index.js", maximumFile);
  for (const path of ["runtime/LICENSE", "payload/node_modules/momobot/LICENSE", "payload/node_modules/momobot/NOTICE"]) file(path, 1024 * 1024);
  const application = JSON.parse(file("payload/node_modules/momobot/package.json", 65536).toString("utf8"));
  requireValue(application.name === "momobot" && application.version === release.version && application.private === true && application.type === "module" && application.license === "Apache-2.0", "invalid_bundle");
  assert.deepEqual(application.bin, { momobot: "cli.js" });
  const lockBytes = file("payload/package-lock.json", 8 * 1024 ** 2);
  requireValue(offline.sha256(lockBytes) === manifest.metadata.lockSha256, "invalid_bundle");
  const lock = JSON.parse(lockBytes.toString("utf8")), applicationLock = lock.packages?.["node_modules/momobot"];
  requireValue(applicationLock?.version === release.version, "invalid_bundle"); offline.validateLock(lock, applicationLock.integrity);
  return application.momoFleetSource;
}

/** A private verified candidate, never a selected, installed or activated Fleet release. */
export interface StagedFleetOfflineRelease {
  readonly kind: "verified_offline_stage";
  readonly activationAllowed: false;
  readonly release: PinnedFleetRelease;
  readonly directory: string;
  readonly bundlePath: string;
  readonly manifestSha256: string;
  readonly entrypoint: Readonly<{ executable: string; arguments: readonly [string] }>;
  dispose(): Promise<void>;
}

const issuedStages = new WeakMap<StagedFleetOfflineRelease, () => Promise<void>>();

export async function confirmFleetOfflineStage(stage: StagedFleetOfflineRelease): Promise<void> {
  const confirm = issuedStages.get(stage);
  requireValue(confirm, "unsafe_path");
  await confirm();
}

/** Accepts only a pinned local arm64 bundle in a private ordinary-user staging parent. Root publication needs the Fleet native writer. */
export async function stageFleetOfflineRelease(input: { release: unknown; architecture: FleetRegistryRelease["architecture"]; archivePath: string; stageParent: string }): Promise<StagedFleetOfflineRelease> {
  requireValue(typeof process.getuid === "function" && process.getuid() !== 0, "unsafe_path");
  const { archivePath, stageParent, architecture, release: selection } = input;
  let release: PinnedFleetRelease;
  try { release = pinFleetRelease(selection, architecture); requireValue(release.architecture === "arm64" && release.bytes <= maximumArchive, "invalid_release"); }
  catch { throw new FleetOfflineReleaseError("invalid_release"); }
  const parent = await privateParent(stageParent), archive = await archiveBytes(archivePath, release);
  let entries: Member[];
  try { entries = members(archive); } catch { throw new FleetOfflineReleaseError("invalid_archive"); }
  const manifest = readManifest(entries, release);
  let source: unknown;
  try { source = entrypointContract(entries, manifest, release); } catch { throw new FleetOfflineReleaseError("invalid_bundle"); }
  verifyEmbeddedIdentity(manifest.metadata, source, release);
  const currentParent = await privateParent(stageParent);
  requireValue(currentParent.dev === parent.dev && currentParent.ino === parent.ino, "unsafe_path");
  const directory = await mkdtemp(join(stageParent, "momo-release-"));
  const stage = await privateParent(directory).catch(cause => {
    throw new FleetOfflineReleaseError("stage_identity_unconfirmed", { stageDirectory: directory, cause });
  });
  let removed = false;
  const confirm = async () => {
    requireValue(!removed, "unsafe_path");
    const before = await privateParent(directory);
    requireValue(before.dev === stage.dev && before.ino === stage.ino && before.uid === stage.uid, "unsafe_path");
  };
  const dispose = async () => {
    if (removed) return;
    try {
      await confirm();
      await rm(directory, { recursive: true }); removed = true;
    } catch (cause) {
      throw new FleetOfflineReleaseError("stage_cleanup_unconfirmed", { stageDirectory: directory, cause });
    }
  };
  try {
    await chmod(directory, 0o700);
    const bundlePath = join(directory, "bundle"); await mkdir(bundlePath, { mode: 0o700 });
    for (const member of entries.filter(member => member.kind === "directory").sort((a, b) => a.path.split("/").length - b.path.split("/").length)) {
      await mkdir(join(bundlePath, member.path), { mode: 0o755 }); await chmod(join(bundlePath, member.path), 0o755);
    }
    for (const member of entries.filter(member => member.kind === "file")) {
      requireValue(await realpath(dirname(join(bundlePath, member.path))) === dirname(join(bundlePath, member.path)), "unsafe_path");
      await writeFile(join(bundlePath, member.path), member.bytes, { flag: "wx", mode: member.mode }); await chmod(join(bundlePath, member.path), member.mode);
    }
    let verified: Awaited<ReturnType<typeof offline.verifyBundle>>;
    try { verified = await offline.verifyBundle(bundlePath); } catch { throw new FleetOfflineReleaseError("invalid_bundle"); }
    requireValue(verified.manifestSha256 === manifest.approvedSha256, "invalid_bundle");
    const entrypoint = Object.freeze({ executable: join(bundlePath, "runtime/node"), arguments: Object.freeze([join(bundlePath, "payload/node_modules/momobot/dist-server/index.js")] as const) });
    await writeFile(join(directory, "staging.json"), JSON.stringify({ schemaVersion: 1, activationAllowed: false, release, artifactSha256: release.sha256,
      manifestSha256: verified.manifestSha256, entrypoint }) + "\n", { flag: "wx", mode: 0o600 });
    requireValue(offline.sha256(await readFile(join(bundlePath, "manifest.json"))) === verified.manifestSha256, "invalid_bundle");
    const result = Object.freeze({ kind: "verified_offline_stage", activationAllowed: false, release, directory, bundlePath, manifestSha256: verified.manifestSha256, entrypoint, dispose } as const);
    issuedStages.set(result, confirm);
    return result;
  } catch (error) {
    try { await dispose(); } catch (cleanup) {
      throw new FleetOfflineReleaseError("stage_cleanup_unconfirmed", { stageDirectory: directory, cause: new AggregateError([error, cleanup]) });
    }
    throw error;
  }
}
