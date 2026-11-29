import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { PlatformError } from "./errors.ts";

const fileLimit = 8192;
const invalid = () => new PlatformError(400, "database_file_required", "Provide a private database URL file owned by the current OS account (absolute path, mode 0600 or 0400).");
export async function operatorDatabaseFile(path: string): Promise<string> {
  try {
    if (!isAbsolute(path) || !process.getuid || constants.O_NOFOLLOW === undefined) throw invalid();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const bytes = Buffer.alloc(fileLimit + 1);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.uid !== BigInt(process.getuid()) || before.nlink !== 1n || ![0o400n, 0o600n].includes(before.mode & 0o7777n) || before.size > BigInt(fileLimit)) throw invalid();
      let length = 0;
      while (length < bytes.length) { const { bytesRead } = await file.read(bytes, length, bytes.length - length, null); if (!bytesRead) break; length += bytesRead; }
      const after = await file.stat({ bigint: true });
      if (length > fileLimit || before.size !== BigInt(length) || after.size !== before.size || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) throw invalid();
      const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)).trim();
      const url = URL.parse(value);
      if (!url?.hostname || !["postgresql:", "postgres:"].includes(url.protocol) || /\s/u.test(value)) throw invalid();
      return value;
    } finally { bytes.fill(0); await file.close(); }
  } catch { throw invalid(); }
}
