import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseFleetRegistryV2 } from "../../server/fleet-registry.ts";
import { createSyntheticFleetRecovery } from "./fleet-recovery.ts";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const scope = { backupSetId: "e1000000-0000-4000-8000-000000000001", quiescenceOperationId: "e1000000-0000-4000-8000-000000000002", cutoverWatermark: "1" };
const workspace = { id: "e1000000-0000-4000-8000-000000000003", slug: "recovery-test", createdAt: "2026-11-23T00:00:00.000Z" };
const release = Buffer.from(JSON.stringify({ version: "1.7.3", sourceCommit: "a".repeat(40), buildId: "fixture", architecture: "arm64",
  url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.7.3/momobot-1.7.3-linux-arm64.tar.gz", sha256: "b".repeat(64), bytes: 123, dataSchema: 1, readableSchemas: [1] }));

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "momo-synthetic-fleet-")));
  t.after(() => rm(root, { recursive: true }));
  return createSyntheticFleetRecovery({ root, workspace, release, releaseDescriptorSha256: hash(release) });
}

const retainedName = "var/lib/openmausbot/recovery-test/.openmausbot/retained.bin";

test("an isolated restore retains original Fleet metadata and bytes after removal of the source", async t => {
  const fleet = await fixture(t);
  const original = await readFile(join(fleet.source, retainedName));
  const saved = await fleet.capture(scope);
  await rm(fleet.source, { recursive: true });
  await assert.rejects(lstat(fleet.source), { code: "ENOENT" });
  const restored = await fleet.restore(scope, saved);
  assert.equal(restored.history, "successful_leaf");
  assert.equal(restored.retainedDataSha256, hash(original));
  assert.deepEqual(await readFile(join(fleet.destination, retainedName)), original);
  assert.deepEqual(await readFile(join(fleet.destination, "release.json")), release);
  assert.equal((await lstat(join(fleet.destination, retainedName))).mode & 0o777, 0o600);
  const registry = parseFleetRegistryV2(await readFile(join(fleet.destination, "etc/openmausbot/fleet.json"), "utf8"));
  assert.equal(registry.revision, 3);
  const row = registry.workspaces[workspace.slug]!;
  assert.equal(row.status, "retained");
  assert.deepEqual(row.reservation, { workspaceId: workspace.id, slug: workspace.slug, unixUser: "omb-recovery-test", uid: 51001, gid: 51001,
    home: "/var/lib/openmausbot/recovery-test", dataDir: "/var/lib/openmausbot/recovery-test/.openmausbot", port: 9320, webhookPort: 9321 });
  await assert.rejects(fleet.restore(scope, saved), { code: "EEXIST" });
});

test("missing, different-cutover, and changed Fleet archives leave the destination absent", async t => {
  const fleet = await fixture(t);
  const saved = await fleet.capture(scope);
  const moved = fleet.archivePath + ".removed";
  await rename(fleet.archivePath, moved);
  await assert.rejects(fleet.restore(scope, saved), { code: "ENOENT" });
  await rename(moved, fleet.archivePath);
  await assert.rejects(fleet.restore({ ...scope, cutoverWatermark: "2" }, saved), /does not match the coordinated cutover/u);
  const raw = await readFile(fleet.archivePath);
  raw[raw.length - 1]! ^= 1;
  await writeFile(fleet.archivePath, raw);
  await assert.rejects(fleet.restore(scope, saved), /Fleet archive does not match its receipt/u);
  await assert.rejects(lstat(fleet.destination), { code: "ENOENT" });
});

test("Fleet capture requires a complete private source snapshot", async t => {
  const fleet = await fixture(t);
  await chmod(join(fleet.source, retainedName), 0o644);
  await assert.rejects(fleet.capture(scope), /Unsafe Fleet fixture file/u);
  await chmod(join(fleet.source, retainedName), 0o600);
  await rm(join(fleet.source, retainedName));
  await assert.rejects(fleet.capture(scope), { code: "ENOENT" });
  await assert.rejects(lstat(fleet.archivePath), { code: "ENOENT" });
});

test("Fleet capture refuses an extra operation rather than omitting it from a closed checkpoint", async t => {
  const fleet = await fixture(t);
  const extra = join(fleet.source, "var/lib/openmausbot/.fleet/jobs/e1000000-0000-4000-8000-000000000004.json");
  await writeFile(extra, "{}", { mode: 0o600, flag: "wx" });
  await assert.rejects(fleet.capture(scope), /Unexpected Fleet fixture entries/u);
  await assert.rejects(lstat(fleet.archivePath), { code: "ENOENT" });
});
