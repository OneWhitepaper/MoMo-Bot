import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sha256 } from "./files.ts";
import { restorePrivateMaterial, sealPrivateMaterial, type PrivateMaterialScope } from "./private-material.ts";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "momo-private-material-")));
  t.after(() => { rmSync(root, { recursive: true }); assert.equal(lstatSync(root, { throwIfNoEntry: false }), undefined); });
  const archiveDir = join(root, "backup"), keyDir = join(root, "key-custody"), target = join(root, "restore");
  for (const directory of [archiveDir, keyDir, target]) mkdirSync(directory, { mode: 0o700 });
  const archivePath = join(archiveDir, "private-material.enc"), keyPath = join(keyDir, "wrapping-key");
  writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: "wx" });
  const scope: PrivateMaterialScope = {
    backupSetId: randomUUID(), quiescenceOperationId: randomUUID(), cutoverWatermark: "9007199254740993", writerState: "stopped",
    binding: { sourceSha256: sha256("fixture source"), artifactSha256: sha256("fixture build"), schemaSha256: sha256("fixture schema") },
    keyReference: randomUUID(), requiredItems: ["runtime.model-key", "native.session"],
  };
  const input = { archivePath, keyPath, scope };
  const items = new Map(scope.requiredItems.map(name => [name, randomBytes(42)]));
  const seal = () => sealPrivateMaterial({ ...input, items });
  return { ...input, seal, items, root, keyDir, archiveDir, target };
}

test("a fresh process recovers selected materials from the sealed archive and independent key", t => {
  const f = fixture(t);
  const component = f.seal();
  const encrypted = readFileSync(f.archivePath);
  assert.equal(lstatSync(f.archivePath).mode & 0o777, 0o600);
  assert.ok([...f.items.values()].every(value => !encrypted.includes(value)), "Archive exposed plaintext");
  assert.ok(f.scope.requiredItems.every(name => !encrypted.includes(name)), "Archive exposed inventory labels");
  assert.deepEqual(component, {
    name: "private_material", backupSetId: f.scope.backupSetId, quiescenceOperationId: f.scope.quiescenceOperationId,
    cutoverWatermark: f.scope.cutoverWatermark, writerState: "stopped", binding: f.scope.binding,
    archive: { bytes: encrypted.length, sha256: sha256(encrypted) },
    state: { encrypted: true, restricted: true, itemCount: 2, keyReferenceSha256: sha256(f.scope.keyReference) },
  });
  const challenge = randomUUID();
  const proof = (value: Buffer) => createHmac("sha256", value).update(challenge).digest("hex");
  const expected = [...f.items.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => proof(value));
  for (const value of f.items.values()) value.fill(0);
  f.items.clear();
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
    import { createHmac } from "node:crypto";
    import { restorePrivateMaterial } from ${JSON.stringify(new URL("./private-material.ts", import.meta.url).href)};
    const { scope, component, archivePath, keyPath, challenge, expected } = JSON.parse(process.argv[1]);
    const recovered = restorePrivateMaterial({ scope, archivePath, keyPath, expectedArchive: component.archive });
    const actual = [...recovered.items.values()].map(value => createHmac("sha256", value).update(challenge).digest("hex"));
    for (const value of recovered.items.values()) value.fill(0);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) process.exit(3);
    if (JSON.stringify(recovered.component) !== JSON.stringify(component)) process.exit(4);
  `, JSON.stringify({ scope: f.scope, component, archivePath: f.archivePath, keyPath: f.keyPath, challenge, expected })], {
    cwd: f.target, env: { HOME: f.target, TMPDIR: f.target, NODE_NO_WARNINGS: "1" }, encoding: "utf8", timeout: 5000,
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, "Independent restore failed");
  assert.equal(child.stdout + child.stderr, "");
});

test("sealing refuses omitted or unexpected private items before writing an archive", t => {
  const f = fixture(t);
  f.items.delete("runtime.model-key");
  assert.throws(f.seal, { code: "invalid_inventory" });
  f.items.set("unexpected.secret", randomBytes(32));
  assert.throws(f.seal, { code: "invalid_inventory" });
  assert.equal(lstatSync(f.archivePath, { throwIfNoEntry: false }), undefined);
});

test("restore refuses a missing archive or separately held key", t => {
  const f = fixture(t);
  const expectedArchive = f.seal().archive;
  assert.throws(() => restorePrivateMaterial({ ...f, archivePath: join(f.archiveDir, "omitted"), expectedArchive }), { code: "archive_unavailable" });
  rmSync(f.keyPath);
  assert.throws(() => restorePrivateMaterial({ ...f, expectedArchive }), { code: "key_unavailable" });
});

test("a valid archive cannot be substituted across sets, checkpoints, bindings or inventories", t => {
  const f = fixture(t), expectedArchive = f.seal().archive;
  for (const change of [
    { backupSetId: randomUUID() }, { quiescenceOperationId: randomUUID() }, { cutoverWatermark: "9007199254740994" },
    { writerState: "drained" }, { binding: { ...f.scope.binding, artifactSha256: sha256("different artifact") } },
    { keyReference: randomUUID() }, { requiredItems: ["runtime.model-key", "native.management"] },
  ] satisfies Array<Partial<PrivateMaterialScope>>) {
    assert.throws(() => restorePrivateMaterial({ ...f, scope: { ...f.scope, ...change }, expectedArchive }), { code: "archive_authentication_failed" });
  }
});

test("ciphertext tampering is refused even if the archive witness is replaced", t => {
  const f = fixture(t), expectedArchive = f.seal().archive;
  const bytes = readFileSync(f.archivePath);
  bytes[bytes.length - 1]! ^= 1;
  writeFileSync(f.archivePath, bytes, { mode: 0o600 });
  assert.throws(() => restorePrivateMaterial({ ...f, expectedArchive }), { code: "archive_mismatch" });
  assert.throws(() => restorePrivateMaterial({ ...f, expectedArchive: { bytes: bytes.length, sha256: sha256(bytes) } }), { code: "archive_authentication_failed" });
});

test("restore refuses the wrong key even with the correct key reference", t => {
  const f = fixture(t), expectedArchive = f.seal().archive;
  writeFileSync(f.keyPath, randomBytes(32), { mode: 0o600 });
  assert.throws(() => restorePrivateMaterial({ ...f, expectedArchive }), { code: "archive_authentication_failed" });
});

test("archive and key custody must use separate private directories and single-link files", t => {
  const f = fixture(t), expectedArchive = f.seal().archive;
  const collocated = join(f.archiveDir, "key");
  writeFileSync(collocated, randomBytes(32), { mode: 0o600 });
  assert.throws(() => restorePrivateMaterial({ ...f, keyPath: collocated, expectedArchive }), { code: "unsafe_path" });
  const nested = join(f.archiveDir, "nested");
  mkdirSync(nested, { mode: 0o700 });
  const nestedKey = join(nested, "key");
  writeFileSync(nestedKey, randomBytes(32), { mode: 0o600 });
  assert.throws(() => restorePrivateMaterial({ ...f, keyPath: nestedKey, expectedArchive }), { code: "unsafe_path" });
  const alias = join(f.keyDir, "alias");
  symlinkSync(f.keyPath, alias);
  assert.throws(() => restorePrivateMaterial({ ...f, keyPath: alias, expectedArchive }), { code: "key_unavailable" });
  chmodSync(f.keyDir, 0o755);
  assert.throws(() => restorePrivateMaterial({ ...f, expectedArchive }), { code: "unsafe_path" });
  chmodSync(f.keyDir, 0o700);
  chmodSync(f.archivePath, 0o644);
  assert.throws(() => restorePrivateMaterial({ ...f, expectedArchive }), { code: "archive_unavailable" });
  chmodSync(f.archivePath, 0o600);
  linkSync(f.archivePath, join(f.archiveDir, "linked"));
  assert.throws(() => restorePrivateMaterial({ ...f, expectedArchive }), { code: "archive_unavailable" });
});

test("archive publication never replaces an existing sealed file", t => {
  const f = fixture(t), prior = f.seal().archive;
  assert.throws(f.seal, { code: "archive_write_failed" });
  const saved = readFileSync(f.archivePath);
  assert.equal(sha256(saved), prior.sha256);
  assert.equal(saved.length, prior.bytes);
});
