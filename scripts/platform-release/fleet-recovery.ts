import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { parseFleetBootstrap, serializeFleetBootstrap } from "../../server/fleet-bootstrap.ts";
import { serializeFleetJournalRecord, transitionFleetJournal } from "../../server/fleet-journal-record.ts";
import { planFleetRetention } from "../../server/fleet-lifecycle.ts";
import { analyzeFleetPublicationHistory } from "../../server/fleet-publication-history.ts";
import { appendFleetPublicationCheckpoint, claimPreparedFleetPublication, createPreparedFleetPublication, parseFleetPublication, serializeFleetPublication } from "../../server/fleet-publication.ts";
import { assertSameReservation, migrateFleetRegistry, parseFleetRegistryV2 } from "../../server/fleet-registry.ts";
import { pinFleetRelease } from "../../server/fleet-release.ts";
import { assertSlug, fleetLayout, fleetUser, workspaceHome } from "../../server/fleet.ts";
import { stable } from "../platform-migration/files.ts";

const format = "momo-synthetic-fleet-recovery";
const version = 1;
const uid = () => process.getuid?.();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const text = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const fixtureFiles = ["etc/openmausbot/fleet.json", "var/lib/openmausbot/.fleet/bootstrap.json"] as const;
const maxArchive = 256 * 1024;
const maxReleaseDescriptor = 4096;

export type FleetRecoveryCutover = { backupSetId: string; quiescenceOperationId: string; cutoverWatermark: string };
type Source = { root: string; workspace: { id: string; slug: string; createdAt: string }; release: Buffer; releaseDescriptorSha256: string };

function ownedCutover({ backupSetId, quiescenceOperationId, cutoverWatermark }: FleetRecoveryCutover): FleetRecoveryCutover {
  assert.ok(uuid.test(backupSetId) && uuid.test(quiescenceOperationId) && /^(0|[1-9][0-9]{0,39})$/u.test(cutoverWatermark), "Invalid Fleet fixture cutover");
  return { backupSetId, quiescenceOperationId, cutoverWatermark };
}

async function readFleetFile(path: string, maximum: number, access: "private" | "release" = "private"): Promise<Buffer> {
  assert.equal(await realpath(path), path, "Unsafe Fleet fixture file");
  const before = await lstat(path, { bigint: true });
  assert.ok(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= BigInt(maximum), "Unsafe Fleet fixture file");
  if (access === "private") assert.ok(before.uid === BigInt(uid()!) && (before.mode & 0o7777n) === 0o600n, "Unsafe Fleet fixture file");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    assert.ok(stable(before, await file.stat({ bigint: true })), "Fleet fixture file changed before reading");
    const data = Buffer.alloc(Number(before.size));
    let bytes = 0;
    while (bytes < data.length) {
      const result = await file.read(data, bytes, data.length - bytes, bytes);
      assert.ok(result.bytesRead, "Fleet fixture file changed while reading");
      bytes += result.bytesRead;
    }
    assert.ok(stable(before, await file.stat({ bigint: true })) && stable(before, await lstat(path, { bigint: true })), "Fleet fixture file changed while reading");
    return data;
  } finally { await file.close(); }
}

export async function readFleetRecoveryRelease(path: string, expectedSha256: string) {
  const release = await readFleetFile(path, maxReleaseDescriptor, "release");
  assert.equal(hash(release), expectedSha256, "Fleet release descriptor digest changed");
  pinFleetRelease(JSON.parse(text(release)), "arm64");
  return release;
}

function directoryInventory(files: readonly string[]) {
  const directories = new Map([["", new Set<string>()]]);
  for (const file of files) {
    let parent = "";
    const parts = file.split("/");
    for (const name of parts.slice(0, -1)) {
      directories.get(parent)!.add(name);
      parent = join(parent, name);
      if (!directories.has(parent)) directories.set(parent, new Set());
    }
    directories.get(parent)!.add(parts.at(-1)!);
  }
  return directories;
}

async function assertPrivateDirectory(path: string) {
  const info = await lstat(path, { bigint: true });
  assert.ok(info.isDirectory() && info.uid === BigInt(uid()!) && (info.mode & 0o7777n) === 0o700n, "Fleet fixture directory is not private");
  return info;
}

async function writeFiles(root: string, files: readonly string[], bytes: readonly Buffer[]) {
  await mkdir(root, { mode: 0o700 });
  for (const [i, name] of files.entries()) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, bytes[i]!, { mode: 0o600, flag: "wx" });
  }
}

function seedFleetData(workspace: Source["workspace"], release: Buffer, operationId: string): Buffer[] {
  const { id, slug, createdAt } = workspace;
  const hostId = randomUUID(), generation = randomUUID(), nextUid = 51002;
  const base = { version: 1, domain: "fleet-recovery.example.test", nextPort: 9330,
    workspaces: { [slug]: { slug, host: `${slug}.fleet-recovery.example.test`, port: 9320, webhookPort: 9321, status: "running", createdAt } } };
  const legacy = JSON.stringify(base);
  const initial = migrateFleetRegistry({ raw: legacy, hostId, generation, nextUid, workspaceIds: { [slug]: id },
    accounts: [{ name: fleetUser(slug), uid: 51001, gid: 51001, home: workspaceHome(fleetLayout(), slug) }] });
  const genesis = JSON.stringify(initial);
  const command = { version: 1, kind: "remote", action: "retain", operationId, hostId, generation, expectedRevision: 1, workspaceIds: [id] };
  const prepared = createPreparedFleetPublication(genesis, command);
  const retention = planFleetRetention(genesis, command);
  let publication = claimPreparedFleetPublication(prepared.envelope), sequence = 0;
  for (const { phase, workspaceId } of retention.steps) {
    for (const outcome of ["started", "confirmed"]) {
      publication = appendFleetPublicationCheckpoint(publication, { sequence: ++sequence, phase, workspaceId, outcome, at: createdAt });
    }
  }
  const final = prepared.claim.registry;
  final.revision++; final.recoveryRequiredJobId = null;
  final.workspaces[slug]!.status = "retained"; final.workspaces[slug]!.activeJobId = null;
  const current = Buffer.from(JSON.stringify(final));
  const record = transitionFleetJournal(publication.record, "succeeded", null);
  const journal = serializeFleetPublication({ ...publication, record,
    publication: { ...publication.publication, phase: "committed", final: { revision: final.revision, sha256: hash(current) }, outcome: "succeeded" } });
  const bootstrap = serializeFleetBootstrap({ format: "openmausbot.fleet.bootstrap", version: 1, bootstrapId: randomUUID(), phase: "committed",
    origin: { kind: "legacy-v1", original: Buffer.from(legacy) }, genesis: Buffer.from(genesis) });
  return [current, Buffer.from(bootstrap), Buffer.from(journal), Buffer.from(release), randomBytes(128)];
}

function observeFleetData(workspace: Source["workspace"], operationId: string, descriptorSha256: string, data: readonly Buffer[]) {
  const [current, bootstrapBytes, journal, release, retained] = data;
  assert.ok(current && bootstrapBytes && journal && release && retained?.length);
  const bootstrap = parseFleetBootstrap(bootstrapBytes);
  assert.equal(bootstrap.phase, "committed");
  const history = analyzeFleetPublicationHistory({ current, genesis: bootstrap.genesis, jobs: [{ operationId, bytes: journal }] });
  assert.equal(history.classification, "closed"); assert.equal(history.reason, "successful_leaf");
  const currentText = text(current), registry = parseFleetRegistryV2(currentText);
  const { record } = parseFleetPublication(journal);
  const initial = parseFleetRegistryV2(text(bootstrap.genesis));
  const row = registry.workspaces[workspace.slug]!;
  assert.deepEqual(Object.keys(registry.workspaces), [workspace.slug]);
  assert.equal(row.status, "retained"); assert.equal(row.reservation.workspaceId, workspace.id);
  assertSameReservation(initial.workspaces[workspace.slug]!.reservation, row.reservation);
  const retention = planFleetRetention(text(bootstrap.genesis), record.command);
  const { decision, progress } = retention.observe(serializeFleetJournalRecord(record), null);
  assert.equal(decision.kind, "complete"); retention.assertCompleted(currentText, progress);
  assert.equal(hash(release), descriptorSha256, "Fleet release descriptor digest changed");
  const pinned = pinFleetRelease(JSON.parse(text(release)), "arm64");
  return { history: history.reason, operationId, files: data.length, revision: registry.revision, bootstrapSha256: hash(bootstrapBytes),
    registrySha256: hash(current), retainedDataSha256: hash(retained), retainedDataBytes: retained.length, checkpoints: record.checkpoints.length,
    state: { reservationsSha256: hash(JSON.stringify({ reservations: [row.reservation], tombstones: registry.tombstones, nextPort: registry.nextPort, nextUid: registry.nextUid })),
      journalSha256: hash(journal), releaseSha256: hash(release) },
    fixedRelease: { version: pinned.version, archiveSha256: pinned.sha256, architecture: pinned.architecture } };
}

type FleetObservation = ReturnType<typeof observeFleetData>;
type FleetReceipt = FleetObservation & FleetRecoveryCutover & { name: "fleet_state"; writerState: "stopped"; archive: { bytes: number; sha256: string } };

export async function createSyntheticFleetRecovery({ root, workspace, release, releaseDescriptorSha256 }: Source) {
  assert.ok(isAbsolute(root) && await realpath(root) === root && uid() !== undefined);
  await assertPrivateDirectory(root);
  assertSlug(workspace.slug); assert.ok(uuid.test(workspace.id));
  assert.ok(release.length > 0 && release.length <= maxReleaseDescriptor);
  workspace = { ...workspace };
  const operationId = randomUUID();
  const base = join(root, "synthetic-fleet"), source = join(base, "source"), destination = join(base, "destination"), archivePath = join(base, "fleet-checkpoint.json");
  const files = [...fixtureFiles, `var/lib/openmausbot/.fleet/jobs/${operationId}.json`, "release.json", `var/lib/openmausbot/${workspace.slug}/.openmausbot/retained.bin`];
  const limits = [16 * 1024, 64 * 1024, 16 * 1024, maxReleaseDescriptor, 4096];
  const seed = seedFleetData(workspace, release, operationId);
  observeFleetData(workspace, operationId, releaseDescriptorSha256, seed);
  await mkdir(base, { mode: 0o700 }); await writeFiles(source, files, seed);

  const inventory = directoryInventory(files);
  const read = async (location: string) => {
    const inspected = [];
    for (const [name, expected] of inventory) {
      const directory = join(location, name);
      const before = await assertPrivateDirectory(directory);
      inspected.push({ directory, before });
      const entries = await opendir(directory);
      for await (const entry of entries) assert.ok(expected.has(entry.name), "Unexpected Fleet fixture entries");
    }
    const bytes = await Promise.all(files.map((name, i) => readFleetFile(join(location, name), limits[i]!)));
    for (const { directory, before } of inspected) assert.ok(stable(before, await assertPrivateDirectory(directory)), "Fleet fixture directory changed while reading");
    return bytes;
  };
  const observe = (bytes: Buffer[]) => observeFleetData(workspace, operationId, releaseDescriptorSha256, bytes);
  return { source, destination, archivePath,
    async capture(cutover: FleetRecoveryCutover): Promise<FleetReceipt> {
      const scope = ownedCutover(cutover), bytes = await read(source), observation = observe(bytes);
      const encoded = Buffer.from(JSON.stringify({ format, version, scope, files: bytes.map(file => file.toString("base64")) }));
      assert.ok(encoded.length <= maxArchive);
      await writeFile(archivePath, encoded, { mode: 0o600, flag: "wx" });
      return { name: "fleet_state", writerState: "stopped", ...scope, archive: { bytes: encoded.length, sha256: hash(encoded) }, ...observation };
    },
    async restore(cutover: FleetRecoveryCutover, receipt: FleetReceipt): Promise<FleetObservation> {
      const scope = ownedCutover(cutover), encoded = await readFleetFile(archivePath, maxArchive);
      assert.ok(encoded.length === receipt.archive.bytes && hash(encoded) === receipt.archive.sha256, "Fleet archive does not match its receipt");
      const document = JSON.parse(text(encoded));
      assert.deepEqual(document.scope, scope, "Fleet archive does not match the coordinated cutover");
      const { files: parts } = document;
      assert.ok(document.format === format && document.version === version && Array.isArray(parts) && parts.length === files.length, "Invalid Fleet fixture archive");
      const bytes = parts.map((part: unknown, i: number) => {
        assert.equal(typeof part, "string");
        const buffer = Buffer.from(part as string, "base64");
        assert.ok(buffer.length > 0 && buffer.length <= limits[i]! && buffer.toString("base64") === part, "Invalid Fleet archive payload");
        return buffer;
      });
      const validation = observe(bytes);
      assert.deepEqual(receipt, { name: "fleet_state", writerState: "stopped", ...scope, archive: { bytes: encoded.length, sha256: hash(encoded) }, ...validation });
      await writeFiles(destination, files, bytes);
      const observed = observe(await read(destination));
      assert.deepEqual(observed, validation);
      return observed;
    },
  };
}
