import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const unsafeName = /^(?:\.env(?:\..*)?|\.git|enterprise|\.superpowers)$/iu;
export const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

async function fileDigest(path: string, size: number) {
  const hash = createHash("sha256");
  let read = 0;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      read += chunk.length;
      assert.ok(read <= size, "Snapshot file grew while reading");
      hash.update(chunk);
    }
  } finally { await file.close(); }
  assert.equal(read, size, "Snapshot file shrank while reading");
  return hash.digest("hex");
}

export async function ingressServicesSnapshot(directory: string) {
  assert.ok(isAbsolute(directory));
  const base = await realpath(directory);
  assert.equal(base, directory, "Snapshot root must not be an alias");
  assert.ok((await lstat(base)).isDirectory());
  const entries: Array<{ path: string; kind: "directory" | "symlink" | "file"; sha256?: string; target?: string }> = [];
  let bytes = 0;
  async function walk(dir: string) {
    for (const name of (await readdir(dir)).sort()) {
      assert.ok(!unsafeName.test(name) && [...name].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127), "Unexpected private or invalid snapshot path");
      assert.ok(entries.length < 80_000, "Fixture snapshot entry limit exceeded");
      const path = resolve(dir, name), suffix = relative(base, path).split(sep).join("/");
      const entry = await lstat(path);
      if (entry.isSymbolicLink()) {
        const target = await readlink(path);
        assert.ok(!isAbsolute(target), "Snapshot link is absolute");
        const dest = relative(base, await realpath(path));
        assert.ok(dest !== ".." && !dest.startsWith(`..${sep}`) && !dest.split(sep).some(part => unsafeName.test(part)), "Snapshot link escapes its root");
        entries.push({ path: suffix, kind: "symlink", target });
      } else if (entry.isDirectory()) {
        entries.push({ path: suffix, kind: "directory" });
        await walk(path);
      } else {
        assert.ok(entry.isFile() && entry.size <= 128 * 1024 * 1024, "Unexpected snapshot file");
        bytes += entry.size;
        assert.ok(bytes <= 768 * 1024 * 1024, "Fixture snapshot size limit exceeded");
        entries.push({ path: suffix, kind: "file", sha256: await fileDigest(path, entry.size) });
      }
    }
  }
  await walk(base);
  return { entries, bytes, sha256: digest(JSON.stringify(entries)) };
}
