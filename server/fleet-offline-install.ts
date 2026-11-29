import assert from "node:assert/strict";
import { constants, type BigIntStats } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { confirmFleetOfflineStage, type StagedFleetOfflineRelease } from "./fleet-offline-release.ts";
import { pinFleetRelease, type PinnedFleetRelease } from "./fleet-release.ts";

const offline: {
  readRegular(path: string, maximum: number): Promise<{ bytes: Buffer; mode: number }>;
  verifyBundle(path: string): Promise<{
    manifest: {
      metadata: { version: unknown; architecture: unknown; fleet?: unknown };
      directories: { path: string; mode: number }[];
      files: { path: string; bytes: number; mode: number; sha256: string }[];
    };
    manifestBytes: Buffer;
    manifestSha256: string;
  }>;
  sha256(bytes: Buffer): string;
} = createRequire(import.meta.url)("../scripts/platform-release/linux-offline-core.mjs");

const receiptName = ".fleet-installation.json", draftName = ".receipt.json";
const candidatePattern = /^\.candidate-[A-Za-z0-9]{6}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
type ErrorCode = "invalid_release" | "invalid_stage" | "unsafe_path" | "installation_conflict" | "publication_unconfirmed" | "cleanup_unconfirmed";
type Directory = { path: string; stat: BigIntStats };
type InstallPin = { releasesDir: string; manifestSha256: string; release: PinnedFleetRelease };
type Receipt = { schemaVersion: 1; complete: true; activationAllowed: false; candidate: string; release: PinnedFleetRelease; manifestSha256: string };

export class FleetPrivateInstallationError extends Error {
  readonly code: ErrorCode;
  readonly candidatePath?: string;
  constructor(code: ErrorCode, options?: ErrorOptions & { candidatePath?: string }) {
    super(`Fleet private installation refused: ${code}`, options);
    this.name = "FleetPrivateInstallationError";
    this.code = code;
    this.candidatePath = options?.candidatePath;
  }
}

export interface PrivateFleetInstallation {
  readonly kind: "verified_private_installation";
  readonly activationAllowed: false;
  readonly reused: boolean;
  readonly release: PinnedFleetRelease;
  readonly manifestSha256: string;
  readonly bundlePath: string;
  readonly receiptPath: string;
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function userId(): bigint {
  if (!process.getuid || process.getuid() === 0) throw new FleetPrivateInstallationError("unsafe_path");
  return BigInt(process.getuid());
}

function pinned(input: { releasesDir: string; release: unknown; manifestSha256: string }): InstallPin {
  const { releasesDir, manifestSha256, release } = input;
  if (typeof manifestSha256 !== "string" || !digestPattern.test(manifestSha256)) throw new FleetPrivateInstallationError("invalid_release");
  try { return { releasesDir, manifestSha256, release: pinFleetRelease(release, "arm64") }; }
  catch (cause) { throw new FleetPrivateInstallationError("invalid_release", { cause }); }
}

function sameDirectory(stat: BigIntStats, expected: BigIntStats): boolean {
  return stat.isDirectory() && stat.dev === expected.dev && stat.ino === expected.ino && stat.uid === expected.uid && stat.mode === expected.mode;
}

async function privateDirectory(path: string): Promise<Directory> {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path || path.length > 4096 || /[\p{Cc}\\]/u.test(path)) {
    throw new FleetPrivateInstallationError("unsafe_path");
  }
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== userId() || (stat.mode & 0o7777n) !== 0o700n || await realpath(path) !== path) {
    throw new FleetPrivateInstallationError("unsafe_path");
  }
  return { path, stat };
}

async function confirm(directory: Directory) {
  if (!sameDirectory((await privateDirectory(directory.path)).stat, directory.stat)) throw new FleetPrivateInstallationError("unsafe_path");
}

async function syncDirectory(path: string, expected?: BigIntStats) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (expected && !sameDirectory(await handle.stat({ bigint: true }), expected)) throw new FleetPrivateInstallationError("unsafe_path");
    await handle.sync();
  } finally { await handle.close(); }
}

async function writeDurable(path: string, bytes: Buffer, mode: number) {
  const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(mode);
    await handle.sync();
  } finally { await handle.close(); }
}

async function absent(path: string) {
  try { await lstat(path); return false; }
  catch (error) { if (hasCode(error, "ENOENT")) return true; throw error; }
}

function slotPath(pin: InstallPin) { return join(pin.releasesDir, `${pin.release.version}-${pin.release.sha256}`); }

function receipt(pin: InstallPin, candidate: string): Receipt {
  return { schemaVersion: 1, complete: true, activationAllowed: false, candidate, release: pin.release, manifestSha256: pin.manifestSha256 };
}

function receiptBytes(receipt: Receipt): Buffer { return Buffer.from(JSON.stringify(receipt) + "\n"); }

function sameReceipt(stat: BigIntStats, expected: BigIntStats) {
  return stat.isFile() && stat.uid === expected.uid && stat.mode === expected.mode && stat.nlink === expected.nlink && stat.size === expected.size
    && stat.dev === expected.dev && stat.ino === expected.ino && stat.mtimeNs === expected.mtimeNs && stat.ctimeNs === expected.ctimeNs;
}

async function readReceipt(path: string, pin: InstallPin) {
  let before: BigIntStats;
  try { before = await lstat(path, { bigint: true }); }
  catch (error) { if (hasCode(error, "ENOENT")) return null; throw error; }
  assert.ok(before.isFile() && before.uid === userId() && (before.mode & 0o7777n) === 0o400n && before.nlink === 2n && before.size > 0n && before.size <= 8192n);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    assert.ok(sameReceipt(await handle.stat({ bigint: true }), before));
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      assert.ok(bytesRead > 0); offset += bytesRead;
    }
    assert.ok(sameReceipt(await handle.stat({ bigint: true }), before));
    const candidate: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))?.candidate;
    assert.ok(typeof candidate === "string" && candidatePattern.test(candidate));
    assert.deepEqual(bytes, receiptBytes(receipt(pin, candidate)));
    return { candidate, stat: before };
  } finally { await handle.close(); }
}

async function verifyPrivateBundle(path: string, pin: InstallPin) {
  const root = await privateDirectory(path);
  assert.ok(await absent(join(path, ".installed.json")) && await absent(join(path, ".installing")));
  const verified = await offline.verifyBundle(path);
  assert.equal(verified.manifestSha256, pin.manifestSha256);
  const { metadata, directories, files } = verified.manifest;
  const { version, architecture, sourceCommit, buildId, dataSchema, readableSchemas } = pin.release;
  assert.equal(metadata.version, version); assert.equal(metadata.architecture, architecture);
  assert.deepEqual(metadata.fleet, { sourceCommit, buildId, dataSchema, readableSchemas: [...readableSchemas] });
  for (const entry of directories) {
    const full = join(path, entry.path), stat = await lstat(full, { bigint: true });
    assert.ok(stat.isDirectory() && stat.uid === root.stat.uid && (stat.mode & 0o7777n) === BigInt(entry.mode) && await realpath(full) === full);
  }
  for (const entry of [...files, { path: "manifest.json", mode: 0o644 }]) {
    const stat = await lstat(join(path, entry.path), { bigint: true });
    assert.ok(stat.isFile() && stat.uid === root.stat.uid && stat.nlink === 1n && (stat.mode & 0o7777n) === BigInt(entry.mode));
  }
  await confirm(root);
  return verified;
}

async function readInstallation(pin: InstallPin, parent: Directory, slot: Directory): Promise<PrivateFleetInstallation | null> {
  await confirm(parent); await confirm(slot);
  const receiptPath = join(slot.path, receiptName);
  let row: Awaited<ReturnType<typeof readReceipt>>;
  let candidate: Directory, bundlePath: string;
  try {
    row = await readReceipt(receiptPath, pin);
    if (!row) { await confirm(slot); return null; }
    candidate = await privateDirectory(join(slot.path, row.candidate));
    bundlePath = join(candidate.path, "bundle");
    await verifyPrivateBundle(bundlePath, pin);
    assert.ok(sameReceipt(await lstat(join(candidate.path, draftName), { bigint: true }), row.stat));
    assert.ok(sameReceipt(await lstat(receiptPath, { bigint: true }), row.stat));
    await confirm(candidate); await confirm(slot); await confirm(parent);
  } catch (cause) { throw new FleetPrivateInstallationError("installation_conflict", { cause }); }
  try { await syncDirectory(slot.path, slot.stat); await syncDirectory(parent.path, parent.stat); }
  catch (cause) { throw new FleetPrivateInstallationError("publication_unconfirmed", { candidatePath: candidate.path, cause }); }
  return Object.freeze({ kind: "verified_private_installation", activationAllowed: false, reused: true, release: pin.release,
    manifestSha256: pin.manifestSha256, bundlePath, receiptPath });
}

async function findSlot(pin: InstallPin, parent: Directory) {
  const path = slotPath(pin);
  await confirm(parent);
  if (await absent(path)) return null;
  try { return await privateDirectory(path); }
  catch (cause) { throw new FleetPrivateInstallationError("installation_conflict", { cause }); }
}

/** Reopens only a private release that matches both the external release record and the expected manifest digest. */
export async function reopenPrivateFleetInstallation(input: { releasesDir: string; release: unknown; manifestSha256: string }): Promise<PrivateFleetInstallation | null> {
  userId();
  const pin = pinned(input), parent = await privateDirectory(pin.releasesDir);
  const slot = await findSlot(pin, parent);
  return slot ? readInstallation(pin, parent, slot) : null;
}

async function prepareBundle(stage: StagedFleetOfflineRelease, verified: Awaited<ReturnType<typeof verifyPrivateBundle>>, candidate: Directory, pin: InstallPin) {
  const bundle = join(candidate.path, "bundle");
  await mkdir(bundle, { mode: 0o700 }); await chmod(bundle, 0o700);
  const directories = verified.manifest.directories.map(({ path }) => path).sort();
  for (const path of directories) { const directory = join(bundle, path); await mkdir(directory, { mode: 0o755 }); await chmod(directory, 0o755); }
  for (const entry of verified.manifest.files) {
    let file: Awaited<ReturnType<typeof offline.readRegular>>;
    try {
      file = await offline.readRegular(join(stage.bundlePath, entry.path), entry.bytes);
      assert.ok(file.bytes.length === entry.bytes && file.mode === entry.mode && offline.sha256(file.bytes) === entry.sha256);
    } catch (cause) { throw new FleetPrivateInstallationError("invalid_stage", { cause }); }
    await writeDurable(join(bundle, entry.path), file.bytes, file.mode);
  }
  try { await confirmFleetOfflineStage(stage); }
  catch (cause) { throw new FleetPrivateInstallationError("invalid_stage", { cause }); }
  await writeDurable(join(bundle, "manifest.json"), verified.manifestBytes, 0o644);
  await verifyPrivateBundle(bundle, pin);
  for (const path of directories.reverse()) await syncDirectory(join(bundle, path));
  await syncDirectory(bundle);
}

async function removeCandidate(parent: Directory, slot: Directory, candidate: Directory) {
  await confirm(parent); await confirm(slot); await confirm(candidate);
  await rm(candidate.path, { recursive: true });
  await syncDirectory(slot.path, slot.stat);
}

/** Copies an issued offline stage into a private user store. The receipt gives no authority to launch or select a release. */
export async function installPrivateFleetRelease(input: { stage: StagedFleetOfflineRelease; releasesDir: string }): Promise<PrivateFleetInstallation> {
  userId();
  const { stage, releasesDir } = input;
  try { await confirmFleetOfflineStage(stage); }
  catch (cause) { throw new FleetPrivateInstallationError("invalid_stage", { cause }); }
  const pin = pinned({ releasesDir, release: stage.release, manifestSha256: stage.manifestSha256 }), parent = await privateDirectory(releasesDir);
  const location = slotPath(pin);
  if (parent.path === stage.directory || parent.path.startsWith(stage.directory + sep) || stage.directory.startsWith(location + sep)) {
    throw new FleetPrivateInstallationError("unsafe_path");
  }
  let slot = await findSlot(pin, parent);
  if (slot) { const existing = await readInstallation(pin, parent, slot); if (existing) return existing; }
  let verified: Awaited<ReturnType<typeof verifyPrivateBundle>>;
  try { verified = await verifyPrivateBundle(stage.bundlePath, pin); }
  catch (cause) { throw new FleetPrivateInstallationError("invalid_stage", { cause }); }
  await confirm(parent);
  if (!slot) {
    try { await mkdir(location, { mode: 0o700 }); }
    catch (error) { if (!hasCode(error, "EEXIST")) throw error; }
    slot = await privateDirectory(location);
  }
  await syncDirectory(parent.path, parent.stat);
  await confirm(slot);
  const candidatePath = await mkdtemp(join(slot.path, ".candidate-"));
  let candidate: Directory;
  try { candidate = await privateDirectory(candidatePath); }
  catch (cause) { throw new FleetPrivateInstallationError("cleanup_unconfirmed", { candidatePath, cause }); }
  const draft = join(candidate.path, draftName), final = join(slot.path, receiptName);
  let removeOnFailure = true;
  try {
    await prepareBundle(stage, verified, candidate, pin);
    await writeDurable(draft, receiptBytes(receipt(pin, basename(candidate.path))), 0o400);
    await syncDirectory(candidate.path, candidate.stat);
    await syncDirectory(slot.path, slot.stat);
    await confirm(parent); await confirm(slot); await confirm(candidate);
    // Both receipt names stay linked so a retry can verify the publishing candidate after a lost acknowledgement.
    removeOnFailure = false;
    let published = false;
    try { await link(draft, final); published = true; }
    catch (cause) {
      if (!hasCode(cause, "EEXIST")) throw new FleetPrivateInstallationError("publication_unconfirmed", { candidatePath, cause });
      removeOnFailure = true;
    }
    let observed: PrivateFleetInstallation | null;
    try { observed = await readInstallation(pin, parent, slot); }
    catch (cause) {
      if (published) throw new FleetPrivateInstallationError("publication_unconfirmed", { candidatePath, cause });
      throw cause;
    }
    if (!observed || (published && observed.bundlePath !== join(candidate.path, "bundle"))) {
      throw new FleetPrivateInstallationError(published ? "publication_unconfirmed" : "installation_conflict", { candidatePath });
    }
    if (!published && observed.bundlePath !== join(candidate.path, "bundle")) {
      removeOnFailure = false;
      try { await removeCandidate(parent, slot, candidate); }
      catch (cause) { throw new FleetPrivateInstallationError("cleanup_unconfirmed", { candidatePath, cause }); }
    }
    return published ? Object.freeze({ ...observed, reused: false }) : observed;
  } catch (error) {
    if (removeOnFailure) {
      try { await removeCandidate(parent, slot, candidate); }
      catch (cleanup) { throw new FleetPrivateInstallationError("cleanup_unconfirmed", { candidatePath, cause: new AggregateError([error, cleanup]) }); }
    }
    throw error;
  }
}
