import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, opendirSync, readSync, realpathSync, writeFileSync, writeSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export type FileErrorCode = "unsafe_entry" | "limit_exceeded" | "source_changed";

export class FileError extends Error {
  readonly code: FileErrorCode;
  constructor(code: FileErrorCode) {
    super(code);
    this.code = code;
  }
}

const uid = () => BigInt(process.getuid?.() ?? -1);
export const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const inode = (left: BigIntStats, right: BigIntStats) => left.dev === right.dev && left.ino === right.ino;
export const stable = (left: BigIntStats, right: BigIntStats) => inode(left, right) && left.mode === right.mode && left.uid === right.uid && left.gid === right.gid &&
  left.nlink === right.nlink && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

export function canonicalAbsolute(path: string): void {
  if (!isAbsolute(path) || resolve(path) !== path || path === sep || path.includes("\0")) throw new FileError("unsafe_entry");
}

export function contains(root: string, path: string): boolean {
  const tail = relative(root, path);
  return tail === "" || (!tail.startsWith(`..${sep}`) && tail !== ".." && !isAbsolute(tail));
}

export function physicalDirectory(path: string): void {
  if (realpathSync(path) !== path || !lstatSync(path, { bigint: true }).isDirectory()) throw new FileError("unsafe_entry");
}

export function privateDirectory(path: string): BigIntStats {
  physicalDirectory(path);
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.uid !== uid() || stat.mode & 0o077n) throw new FileError("unsafe_entry");
  return stat;
}

export function verifyDirectory(path: string, before: BigIntStats): void {
  if (!stable(before, privateDirectory(path))) throw new FileError("source_changed");
}

export function names(path: string, max: number): string[] {
  const dir = opendirSync(path, { bufferSize: 32 });
  const out: string[] = [];
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
      if (out.length === max) throw new FileError("limit_exceeded");
      out.push(entry.name);
    }
  } finally { dir.closeSync(); }
  return out.sort();
}

function privateRegular(stat: BigIntStats, links = 1n): boolean {
  return stat.isFile() && stat.uid === uid() && stat.nlink === links && (stat.mode & 0o7177n) === 0n;
}

export function inspectFile(path: string): BigIntStats {
  physicalDirectory(dirname(path));
  const stat = lstatSync(path, { bigint: true });
  if (!privateRegular(stat)) throw new FileError("unsafe_entry");
  return stat;
}

export function readHeader(path: string, length: number, expected: BigIntStats): Buffer {
  if (!privateRegular(expected)) throw new FileError("unsafe_entry");
  physicalDirectory(dirname(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!stable(expected, fstatSync(fd, { bigint: true }))) throw new FileError("source_changed");
    const header = Buffer.alloc(length);
    const read = readSync(fd, header, 0, length, 0);
    if (!stable(expected, fstatSync(fd, { bigint: true })) || !stable(expected, lstatSync(path, { bigint: true }))) throw new FileError("source_changed");
    return header.subarray(0, read);
  } finally { closeSync(fd); }
}

export function readBoundFile(path: string, maxBytes: number, retain: boolean, expected = inspectFile(path),
  options: { stagedLink?: boolean; onChunk?: (chunk: Buffer) => void } = {}): { digest: string; data: Buffer } {
  if (!privateRegular(expected) && !(options.stagedLink && privateRegular(expected, 2n))) throw new FileError("unsafe_entry");
  if (expected.size > BigInt(maxBytes)) throw new FileError("limit_exceeded");
  physicalDirectory(dirname(path));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!stable(expected, fstatSync(fd, { bigint: true }))) throw new FileError("source_changed");
    const hash = createHash("sha256");
    const data = Buffer.alloc(retain ? Number(expected.size) : 0);
    const chunk = Buffer.alloc(65_536);
    let offset = 0;
    while (offset < Number(expected.size)) {
      const read = readSync(fd, chunk, 0, Math.min(chunk.length, Number(expected.size) - offset), offset);
      if (!read) throw new FileError("source_changed");
      const bytes = chunk.subarray(0, read);
      if (retain) bytes.copy(data, offset);
      hash.update(bytes);
      options.onChunk?.(bytes);
      offset += read;
    }
    if (!stable(expected, fstatSync(fd, { bigint: true })) || !stable(expected, lstatSync(path, { bigint: true }))) throw new FileError("source_changed");
    return { digest: hash.digest("hex"), data };
  } finally { closeSync(fd); }
}

export function syncPrivateFile(path: string): void {
  const before = inspectFile(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!stable(before, fstatSync(fd, { bigint: true }))) throw new FileError("source_changed");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function syncDirectory(path: string): void {
  const before = privateDirectory(path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (!stable(before, fstatSync(fd, { bigint: true }))) throw new FileError("source_changed");
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function writeNewReport(path: string, contents: string | Buffer): void {
  const parent = dirname(path);
  privateDirectory(parent);
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, contents); fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(parent);
}

export function copyNewPrivate(source: string, target: string, maxBytes: number, digest: string): void {
  privateDirectory(dirname(target));
  const sourceStat = inspectFile(source);
  const fd = openSync(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, Number(sourceStat.mode & 0o600n));
  try {
    const copied = readBoundFile(source, maxBytes, false, sourceStat, { onChunk(chunk) {
      let written = 0;
      while (written < chunk.length) {
        const count = writeSync(fd, chunk, written, chunk.length - written);
        if (!count) throw new FileError("source_changed");
        written += count;
      }
    } });
    if (copied.digest !== digest) throw new FileError("source_changed");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  syncDirectory(dirname(target));
}

export function matches(expected: BigIntStats, path: string): boolean {
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return current !== undefined && inode(expected, current);
}
