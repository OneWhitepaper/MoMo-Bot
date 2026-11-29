import { constants, type Stats } from "node:fs";
import { access, lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isUsageRow, type UsageRow } from "../usage-ledger.ts";

export class WorkspaceUsageError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; }
}
export const usageUnavailable = () => new WorkspaceUsageError(503, "runtime_usage_unavailable");
export const usageTooLarge = () => new WorkspaceUsageError(422, "runtime_usage_too_large");
export const usageInvalid = () => new WorkspaceUsageError(400, "invalid_runtime_usage_request");
const sameFile = (left: Stats, right: Stats) => left.dev === right.dev && left.ino === right.ino;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const tokenCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const label = (value: unknown): value is string => typeof value === "string" && value.length <= 510 && [...value].length <= 255;

export function validUsageMonth(value: string, now: number): boolean {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/u.exec(value);
  if (!match) return false;
  const date = new Date(now), current = date.getUTCFullYear() * 12 + date.getUTCMonth();
  const requested = Number(match[1]) * 12 + Number(match[2]) - 1;
  return requested <= current && requested >= current - 11;
}

function ledgerRow(input: unknown, month: string): UsageRow {
  if (!isUsageRow(input) || !label(input.driverKind) || !label(input.model) || !tokenCount(input.input) || !tokenCount(input.output) ||
      (input.cachedInput !== undefined && !tokenCount(input.cachedInput)) || input.at.length > 30 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(input.at) ||
      !Number.isFinite(Date.parse(input.at)) || new Date(input.at).toISOString() !== input.at || !input.at.startsWith(`${month}-`) ||
      (input.costUsd !== null && (typeof input.costUsd !== "number" || !Number.isFinite(input.costUsd) || input.costUsd < 0)) ||
      (input.costSource !== undefined && input.costSource !== "estimated" && input.costSource !== "reported")) throw usageUnavailable();
  return input;
}

export async function scanWorkspaceUsage(options: {
  dataDir: string; month: string; signal?: AbortSignal; visit: (row: UsageRow) => void;
}): Promise<void> {
  const { dataDir, month, signal, visit } = options;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(month)) throw usageInvalid();
  const deadline = performance.now() + 2_000;
  const check = () => { if (signal?.aborted || performance.now() >= deadline) throw usageUnavailable(); };
  const held: Array<{ path: string; stat: Stats; handle: FileHandle }> = [];
  async function openChecked(path: string, directory: boolean): Promise<FileHandle> {
    check();
    const before = await lstat(path);
    if (directory ? !before.isDirectory() : !before.isFile()) throw usageUnavailable();
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (directory ? constants.O_DIRECTORY : 0));
    try {
      const stat = await handle.stat();
      if (!sameFile(before, stat) || (directory ? !stat.isDirectory() : !stat.isFile())) throw usageUnavailable();
      held.push({ path, stat, handle });
      check();
      return handle;
    } catch (error) { if (!held.some(item => item.handle === handle)) await handle.close(); throw error; }
  }
  async function unchanged() {
    for (const item of held) {
      const current = await lstat(item.path);
      if (current.isSymbolicLink() || !sameFile(current, item.stat) || current.isFile() && current.size < item.stat.size) throw usageUnavailable();
    }
    check();
  }
  try {
    await openChecked(dataDir, true);
    const directory = join(dataDir, "usage");
    try { await openChecked(directory, true); }
    catch (error) {
      if (!missing(error)) throw error;
      await access(dataDir, constants.R_OK | constants.X_OK); await unchanged(); return;
    }
    let file: FileHandle;
    try { file = await openChecked(join(directory, `${month}.jsonl`), false); }
    catch (error) {
      if (!missing(error)) throw error;
      await access(directory, constants.R_OK | constants.X_OK); await unchanged(); return;
    }
    const size = held.at(-1)!.stat.size;
    if (!Number.isSafeInteger(size) || size > 32 * 1024 * 1024) throw usageTooLarge();
    const chunk = Buffer.alloc(64 * 1024), decoder = new TextDecoder("utf-8", { fatal: true });
    let offset = 0, pending = Buffer.alloc(0), count = 0;
    while (offset < size) {
      check();
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, size - offset), offset);
      if (!bytesRead) throw usageUnavailable();
      offset += bytesRead;
      const bytes = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      let begin = 0, end: number;
      while ((end = bytes.indexOf(10, begin)) !== -1) {
        check();
        if (end - begin > 128 * 1024 || ++count > 100_000) throw usageTooLarge();
        if (end === begin) throw usageUnavailable();
        visit(ledgerRow(JSON.parse(decoder.decode(bytes.subarray(begin, end))), month));
        begin = end + 1;
      }
      pending = Buffer.from(bytes.subarray(begin));
      if (pending.length > 128 * 1024) throw usageTooLarge();
      await setImmediate();
    }
    if (pending.length) throw usageUnavailable();
    if ((await file.stat()).size < size) throw usageUnavailable();
    await unchanged();
  } catch (error) {
    throw error instanceof WorkspaceUsageError ? error : usageUnavailable();
  } finally {
    await Promise.all(held.map(item => item.handle.close()));
  }
}
