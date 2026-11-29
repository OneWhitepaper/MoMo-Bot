import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "vitest";
import { createFleetEmptyBootstrap } from "./fleet-empty-bootstrap.ts";
import { createFleetRegistryMetadataClaim } from "./fleet-registry-claim.ts";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { analyzeFleetPublicationHistory } from "./fleet-publication-history.ts";
import { claimPreparedFleetPublication, createPreparedFleetPublication, serializeFleetPublication } from "./fleet-publication.ts";
import { adoptFleetStoreSession } from "./fleet-store-session.ts";

const operationId = "55555555-5555-4555-8555-555555555555";
const workspaceId = "11111111-1111-4111-8111-111111111111";
const at = "2026-11-23T01:02:03.004Z";
const release = { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "momo_123", architecture: "arm64" as const,
  url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz",
  sha256: "b".repeat(64), bytes: 1000, dataSchema: 1, readableSchemas: [1] };
function fixture() {
  const empty = createFleetEmptyBootstrap({ domain: "example.test", nextPort: 8800, nextUid: 50000 });
  const current = Buffer.from(empty.registry);
  const registry = JSON.parse(current.toString());
  const command = { version: 1, kind: "remote", action: "provision", operationId, hostId: registry.hostId,
    generation: registry.generation, expectedRevision: 1, workspaceIds: [workspaceId], workspaceSlug: "alpha", createdAt: at,
    release, seedRef: "seed_123", seedSha256: "c".repeat(64) };
  return { empty, current, registry, command };
}
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

it("reserves the first UUID, slug, numeric identity and both ports without activating any release", () => {
  const f = fixture(), claim = createFleetRegistryMetadataClaim(f.current.toString(), f.command);
  const row = claim.registry.workspaces.alpha!;
  assert.equal(claim.registry.revision, 2); assert.equal(claim.registry.recoveryRequiredJobId, operationId);
  assert.equal(claim.registry.nextUid, 50001); assert.equal(claim.registry.nextPort, 8810);
  assert.deepEqual(row, { slug: "alpha", host: "alpha.example.test", port: 8800, webhookPort: 8801, status: "provisioning", createdAt: at,
    accountCreated: false, reservation: { workspaceId, slug: "alpha", unixUser: "omb-alpha", uid: 50000, gid: 50000,
      home: "/var/lib/openmausbot/alpha", dataDir: "/var/lib/openmausbot/alpha/.openmausbot", port: 8800, webhookPort: 8801 },
    currentRelease: null, previousRelease: null, activeJobId: operationId });
  assert.equal(claim.base.sha256, digest(f.current)); assert.equal(claim.claim.sha256, digest(claim.bytes));
  assert.deepEqual(createFleetRegistryMetadataClaim(f.current.toString(), f.command), claim);
});

it("refuses malformed provision assignment and noncanonical timestamps", () => {
  const f = fixture();
  for (const workspaceSlug of ["x", "../alpha", "Alpha", "alpha_1", "a".repeat(32)])
    assert.throws(() => createFleetCommandIdentity({ ...f.command, workspaceSlug }));
  for (const createdAt of ["2026-11-23", "2026-11-23T01:02:03Z", "2026-02-30T01:02:03.004Z", "2026-11-23T09:02:03.004+08:00"])
    assert.throws(() => createFleetCommandIdentity({ ...f.command, createdAt }));
});

it("never reuses active or tombstoned UUIDs, slugs, numeric identities and ports", () => {
  const f = fixture(), reserved = createFleetRegistryMetadataClaim(f.current.toString(), f.command).registry.workspaces.alpha!;
  for (const status of ["running", "suspended", "provisioning", "error", "retained"] as const) {
    const base = structuredClone(f.registry); base.workspaces.alpha = { ...reserved, status, activeJobId: null };
    assert.throws(() => createFleetRegistryMetadataClaim(JSON.stringify(base), f.command), /conflict/);
  }
  const base = structuredClone(f.registry);
  base.tombstones = [{ reservation: reserved.reservation, purgedAt: at, jobId: operationId }];
  assert.throws(() => createFleetRegistryMetadataClaim(JSON.stringify(base), f.command), /conflict/);
  const command = { ...f.command, workspaceSlug: "beta", workspaceIds: ["22222222-2222-4222-8222-222222222222"] };
  const result = createFleetRegistryMetadataClaim(JSON.stringify(base), command).registry;
  assert.equal(result.workspaces.beta!.reservation.uid, 50001);
  assert.equal(result.workspaces.beta!.port, 8810);
  assert.equal(result.nextUid, 50002); assert.equal(result.nextPort, 8820);
});

it("refuses exhausted allocation ranges without changing the input", () => {
  const f = fixture();
  for (const [field, value] of [["nextUid", 4294967295], ["nextPort", 65536], ["nextPort", 65535]] as const) {
    const base = { ...f.registry, [field]: value }, before = JSON.stringify(base);
    assert.throws(() => createFleetRegistryMetadataClaim(before, f.command), /conflict/);
    assert.equal(JSON.stringify(base), before);
  }
});

it("recognizes only the exact pending first-provision registry and never treats it as creation success", () => {
  const f = fixture(), prepared = createPreparedFleetPublication(f.current.toString(), f.command);
  const claimed = claimPreparedFleetPublication(prepared.envelope);
  const input = { genesis: f.current, current: Buffer.from(prepared.claim.bytes), jobs: [{ operationId, bytes: Buffer.from(serializeFleetPublication(claimed)) }] };
  assert.equal(analyzeFleetPublicationHistory(input).classification, "unresolved");
  assert.equal(analyzeFleetPublicationHistory({ ...input, current: f.current }).classification, "blocked");
  for (const status of ["running", "suspended", "retained"] as const) {
    const forged = structuredClone(prepared.claim.registry); forged.workspaces.alpha!.status = status;
    assert.equal(analyzeFleetPublicationHistory({ ...input, current: Buffer.from(JSON.stringify(forged)) }).classification, "blocked");
  }
});

it("publishes a durable claim once, exposes only the held matching reservation and refuses normal reentry", () => {
  const f = fixture(), operations: string[] = [], jobs = new Map<string, Buffer>();
  let current = f.current, closed = false;
  const native = { snapshot: () => ({ current, bootstrap: Buffer.from(f.empty.committed), jobs: [...jobs].map(([operationId, bytes]) => ({ operationId, bytes })) }),
    synchronize() {}, replaceRegistry(expected: Buffer, next: Buffer) { assert.deepEqual(current, expected); current = Buffer.from(next); operations.push("registry"); },
    replaceJob(id: string, expected: Buffer | null, next: Buffer) { assert.deepEqual(jobs.get(id) ?? null, expected); jobs.set(id, Buffer.from(next)); operations.push(`job:${JSON.parse(next.toString()).publication.phase}`); },
    close() { closed = true; } };
  const session = adoptFleetStoreSession(native), claimed = session.claim(f.command);
  assert.deepEqual(operations, ["job:prepared", "registry", "job:claimed"]);
  assert.deepEqual(session.claim(f.command), claimed); assert.equal(operations.length, 3);
  const result = session.reservationFor(operationId);
  assert.equal(result.reservation.workspaceId, workspaceId); assert.deepEqual(result.base, claimed.publication.base); assert.deepEqual(result.claim, claimed.publication.claim);
  result.reservation.uid = 42; assert.equal(session.reservationFor(operationId).reservation.uid, 50000);
  assert.throws(() => session.claim({ ...f.command, workspaceSlug: "beta" }), { code: "operation_conflict" });
  session.close(); assert.equal(closed, true);
  assert.throws(() => session.reservationFor(operationId), { code: "session_closed" });
  assert.throws(() => adoptFleetStoreSession(native), { code: "recovery_required" });
});
