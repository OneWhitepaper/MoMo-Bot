import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { inspectNpmArchive } from "./npm-runtime-fixture.ts";

function archive(entries: Array<{ path: string; type?: string; body: string }>) {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512), body = Buffer.from(entry.body);
    header.write(entry.path, 0, 100);
    header.write("0000644\0", 100, 8);
    header.write(body.length.toString(8).padStart(11, "0") + "\0", 124, 12);
    header.fill(32, 148, 156);
    header.write(entry.type ?? "0", 156);
    header.write("ustar\0", 257);
    const sum = header.reduce((value, byte) => value + byte, 0);
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    chunks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

test("npm archive inspection binds regular contents and rejects traversal, links, duplicates and corrupt headers", () => {
  const safe = { path: "package/cli.js", body: "fixture CLI bytes" };
  assert.deepEqual(inspectNpmArchive(archive([safe])), [{ path: "cli.js", bytes: Buffer.byteLength(safe.body),
    sha256: createHash("sha256").update(safe.body).digest("hex") }]);
  for (const path of ["/outside.js", "package/../outside.js", "package//cli.js", "package/with\nline.js"]) {
    assert.throws(() => inspectNpmArchive(archive([{ ...safe, path }])), /Unsafe npm archive path/u);
  }
  assert.throws(() => inspectNpmArchive(archive([{ ...safe, type: "2" }])), /non-regular file/u);
  assert.throws(() => inspectNpmArchive(archive([safe, safe])), /Duplicate npm archive entry/u);
  const compressed = archive([safe]); compressed[compressed.length - 5]! ^= 1;
  assert.throws(() => inspectNpmArchive(compressed));
});
