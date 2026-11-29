import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

const limit = 256 * 1024;
const bearer = /momo_fleet_host_[A-Za-z0-9_-]{43}/u;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const tempFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const unavailable = () => new Error("Fleet connector checkpoint is unavailable.");
const identityMatches = (left: BigIntStats, right: BigIntStats) => left.dev === right.dev && left.ino === right.ino;

async function metadataAt(path: string): Promise<BigIntStats | null> {
  try { return await lstat(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

async function checkAncestors(directory: string, uid: bigint): Promise<void> {
  for (let path = dirname(directory);; path = dirname(path)) {
    const metadata = await lstat(path, { bigint: true });
    if (!metadata.isDirectory() || (metadata.uid !== 0n && metadata.uid !== uid)
      || ((metadata.mode & 0o022n) !== 0n && (metadata.mode & 0o1000n) === 0n)) throw unavailable();
    if (dirname(path) === path) return;
  }
}

function privateDirectory(metadata: BigIntStats, uid: bigint): boolean {
  return metadata.isDirectory() && metadata.uid === uid && (metadata.mode & 0o7777n) === 0o700n;
}

function privateFile(metadata: BigIntStats, uid: bigint): boolean {
  return metadata.isFile() && metadata.uid === uid && metadata.nlink === 1n && (metadata.mode & 0o7777n) === 0o600n;
}

function sameSnapshot(left: BigIntStats, right: BigIntStats): boolean {
  return identityMatches(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function checkpointValue(key: string, value: unknown): unknown {
  if (bearer.test(key) || (typeof value === "string" && bearer.test(value)) || (typeof value === "number" && !Number.isFinite(value))
    || value === undefined || typeof value === "function" || typeof value === "symbol") throw unavailable();
  return value;
}

function decode(bytes: Buffer): unknown {
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), checkpointValue);
  if (value === null) throw unavailable();
  return value;
}

function encode(value: unknown): Buffer {
  const text = JSON.stringify(value, checkpointValue);
  if (text === undefined || text === "null" || Buffer.byteLength(text) > limit) throw unavailable();
  return Buffer.from(text);
}

async function readBounded(file: FileHandle, size: bigint): Promise<Buffer> {
  const expected = Number(size);
  const buffer = Buffer.allocUnsafe(expected + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset !== expected) throw unavailable();
  return buffer.subarray(0, offset);
}

/** Requires one writer in a precreated private directory on a POSIX filesystem with directory fsync. Only an absent checkpoint returns null. */
export async function openFleetConnectorStore(directory: string): Promise<{ read(): Promise<unknown | null>; write(value: unknown): Promise<void> }> {
  let uid: bigint;
  let opened: BigIntStats;

  async function directoryMetadata(): Promise<BigIntStats> {
    if (await realpath(directory) !== directory) throw unavailable();
    await checkAncestors(directory, uid);
    const metadata = await lstat(directory, { bigint: true });
    if (!privateDirectory(metadata, uid)) throw unavailable();
    return metadata;
  }

  try {
    if (typeof process.geteuid !== "function" || !constants.O_DIRECTORY || !constants.O_NOFOLLOW || !constants.O_NONBLOCK
      || typeof directory !== "string" || !isAbsolute(directory) || resolve(directory) !== directory) throw unavailable();
    uid = BigInt(process.geteuid());
    opened = await directoryMetadata();
    const handle = await open(directory, readFlags | constants.O_DIRECTORY);
    try {
      await checkDirectory(handle);
      await handle.sync();
    } finally { await handle.close(); }
  } catch { throw unavailable(); }

  const checkpoint = join(directory, "dispatch.json");

  async function checkDirectory(handle: FileHandle): Promise<void> {
    const held = await handle.stat({ bigint: true });
    if (!privateDirectory(held, uid) || !identityMatches(opened, held) || !identityMatches(opened, await directoryMetadata())) throw unavailable();
  }

  async function withDirectory<T>(action: (handle: FileHandle) => Promise<T>): Promise<T> {
    const handle = await open(directory, readFlags | constants.O_DIRECTORY);
    try {
      await checkDirectory(handle);
      return await action(handle);
    } finally { await handle.close(); }
  }

  async function checkCheckpoint(expected: BigIntStats | null): Promise<void> {
    const present = await metadataAt(checkpoint);
    if (expected === null ? present !== null : !present || !privateFile(present, uid) || !sameSnapshot(expected, present)) throw unavailable();
  }

  async function loadCheckpoint(): Promise<{ value: unknown; metadata: BigIntStats } | null> {
    const before = await metadataAt(checkpoint);
    if (!before) return null;
    if (!privateFile(before, uid) || before.size < 1n || before.size > BigInt(limit)) throw unavailable();
    const file = await open(checkpoint, readFlags);
    try {
      const held = await file.stat({ bigint: true });
      if (!privateFile(held, uid) || !sameSnapshot(before, held)) throw unavailable();
      const value = decode(await readBounded(file, held.size));
      const after = await file.stat({ bigint: true });
      if (!privateFile(after, uid) || !sameSnapshot(held, after)) throw unavailable();
      await checkCheckpoint(after);
      return { value, metadata: after };
    } finally { await file.close(); }
  }

  async function saveCheckpoint(handle: FileHandle, data: Buffer): Promise<void> {
    const previous = await loadCheckpoint();
    await checkDirectory(handle);
    const tempPath = join(directory, `.dispatch-${randomUUID()}.tmp`);
    const file = await open(tempPath, tempFlags, 0o600);
    let owned: BigIntStats | undefined;
    let published = false;
    try {
      const initial = await file.stat({ bigint: true });
      if (!initial.isFile() || initial.uid !== uid || initial.nlink !== 1n) throw unavailable();
      owned = initial;
      await file.chmod(0o600);
      await file.writeFile(data);
      await file.sync();
      const written = await file.stat({ bigint: true });
      if (!privateFile(written, uid) || !identityMatches(initial, written) || written.size !== BigInt(data.length)) throw unavailable();
      await checkDirectory(handle);
      const staged = await metadataAt(tempPath);
      if (!staged || !privateFile(staged, uid) || !sameSnapshot(staged, written)) throw unavailable();
      await checkCheckpoint(previous?.metadata ?? null);
      await rename(tempPath, checkpoint);
      published = true;
      await handle.sync();
      await checkDirectory(handle);
      const final = await file.stat({ bigint: true });
      if (!privateFile(final, uid) || !identityMatches(written, final) || final.size !== written.size || final.mtimeNs !== written.mtimeNs) throw unavailable();
      await checkCheckpoint(final);
    } finally {
      try {
        if (!published && owned) {
          await checkDirectory(handle);
          const staged = await metadataAt(tempPath);
          if (staged && staged.isFile() && staged.uid === uid && staged.nlink === 1n && identityMatches(owned, staged)) await unlink(tempPath);
        }
      } finally { await file.close(); }
    }
  }

  return {
    async read() {
      try {
        return await withDirectory(async handle => {
          const snapshot = await loadCheckpoint();
          await checkDirectory(handle);
          await checkCheckpoint(snapshot?.metadata ?? null);
          return snapshot?.value ?? null;
        });
      } catch { throw unavailable(); }
    },
    async write(value) {
      try {
        const data = encode(value);
        await withDirectory(handle => saveCheckpoint(handle, data));
      } catch { throw unavailable(); }
    },
  };
}
