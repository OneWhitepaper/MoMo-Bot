import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createFleetEmptyBootstrap } from "../fleet-empty-bootstrap.ts";
import { appendFleetPublicationCheckpoint, claimPreparedFleetPublication, createPreparedFleetPublication, serializeFleetPublication } from "../fleet-publication.ts";
import { measureFleetExistingSnapshot } from "./existing-measurement.ts";

const operationId = "55555555-5555-4555-8555-555555555555", workspaceId = "11111111-1111-4111-8111-111111111111";
const at = "2026-11-23T01:02:03.004Z";
const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
function fixture(pending = false, outcome?: "confirmed" | "unknown") {
  const empty = createFleetEmptyBootstrap({ domain: "example.test", nextPort: 8800, nextUid: 50000 });
  const registry = JSON.parse(empty.registry);
  const install = { hostId: registry.hostId, generation: registry.generation,
    registrySha256: digest(empty.registry), bootstrapSha256: digest(empty.committed) };
  const snapshot = { current: Buffer.from(empty.registry), bootstrap: Buffer.from(empty.committed), jobs: [] as { operationId: string; bytes: Buffer }[] };
  if (pending) {
    const command = { version: 1, kind: "remote", action: "provision", operationId, hostId: registry.hostId, generation: registry.generation,
      expectedRevision: 1, workspaceIds: [workspaceId], workspaceSlug: "alpha", createdAt: at, seedRef: "seed_123", seedSha256: "c".repeat(64),
      release: { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "momo_123", architecture: "arm64", bytes: 1000,
        url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz",
        sha256: "b".repeat(64), dataSchema: 1, readableSchemas: [1] } };
    const prepared = createPreparedFleetPublication(empty.registry, command);
    let claimed = claimPreparedFleetPublication(prepared.envelope);
    if (outcome) {
      claimed = appendFleetPublicationCheckpoint(claimed, { sequence: 1, workspaceId, phase: "provision_private_assets", outcome: "started", at });
      claimed = appendFleetPublicationCheckpoint(claimed, { sequence: 2, workspaceId, phase: "provision_private_assets", outcome, at });
    }
    snapshot.current = Buffer.from(prepared.claim.bytes);
    snapshot.jobs.push({ operationId, bytes: Buffer.from(serializeFleetPublication(claimed)) });
  }
  return { install, snapshot };
}

it("measures committed empty genesis without treating root input as mutable registry", () => {
  const f = fixture(), before = { current: Buffer.from(f.snapshot.current), bootstrap: Buffer.from(f.snapshot.bootstrap), jobs: [] };
  const result = measureFleetExistingSnapshot(f.snapshot, f.install);
  expect(result).toEqual({ schemaVersion: 1, hostId: f.install.hostId, generation: f.install.generation,
    classification: "empty", revision: 1, registrySha256: f.install.registrySha256, bootstrapSha256: f.install.bootstrapSha256,
    jobs: [], sourceOperationId: null });
  expect(f.snapshot).toEqual(before);
});

it("measures only the exact first claimed provision including confirmed or uncertain private assets", () => {
  for (const outcome of [undefined, "confirmed", "unknown"] as const) {
    const f = fixture(true, outcome), result = measureFleetExistingSnapshot(f.snapshot, f.install);
    expect(result.classification).toBe("pending-provision");
    expect(result.revision).toBe(2);
    expect(result.sourceOperationId).toBe(operationId);
    expect(result.registrySha256).toBe(digest(f.snapshot.current));
    expect(result.jobs).toEqual([{ operationId, sha256: digest(f.snapshot.jobs[0]!.bytes) }]);
    expect(Object.isFrozen(result.jobs[0])).toBe(true);
    expect(Object.keys(result).sort()).not.toContain("claim");
  }
});

it("rejects changed installation, source identity, extra jobs and altered pending registry", () => {
  const f = fixture(true, "unknown");
  for (const install of [{ ...f.install, registrySha256: "0".repeat(64) }, { ...f.install, bootstrapSha256: "0".repeat(64) },
    { ...f.install, generation: operationId }, { ...f.install, hostId: operationId }]) {
    expect(() => measureFleetExistingSnapshot(f.snapshot, install)).toThrow();
  }
  for (const snapshot of [{ ...f.snapshot, jobs: [...f.snapshot.jobs, ...f.snapshot.jobs] }, { ...f.snapshot, jobs: [] },
    { ...f.snapshot, jobs: [{ ...f.snapshot.jobs[0]!, operationId: workspaceId }] },
    { ...f.snapshot, current: Buffer.from(f.snapshot.current.toString().replace('"status":"provisioning"', '"status":"running"')) }]) {
    expect(() => measureFleetExistingSnapshot(snapshot, f.install)).toThrow();
  }
});

it("never evaluates accessors or proxies from a supplied native snapshot", () => {
  const f = fixture(); let evaluated = false;
  const accessor = { ...f.snapshot };
  Object.defineProperty(accessor, "current", { enumerable: true, get() { evaluated = true; throw new Error("must not run"); } });
  expect(() => measureFleetExistingSnapshot(accessor, f.install)).toThrow();
  expect(evaluated).toBe(false);
  const proxy = new Proxy(f.snapshot, { get() { evaluated = true; throw new Error("must not run"); } });
  expect(() => measureFleetExistingSnapshot(proxy, f.install)).toThrow();
  expect(evaluated).toBe(false);
});

it("rejects a source publication whose storage bytes differ from its canonical serialization", () => {
  const f = fixture(true, "unknown");
  for (const content of [Buffer.concat([f.snapshot.jobs[0]!.bytes, Buffer.from(" ")]),
    Buffer.from(JSON.stringify(JSON.parse(f.snapshot.jobs[0]!.bytes.toString()), null, 2) + "\n")]) {
    expect(() => measureFleetExistingSnapshot({ ...f.snapshot, jobs: [{ operationId, bytes: content }] }, f.install)).toThrow();
  }
});

it("rejects canonical operator-blocked journal states outside the supported checkpoint transition", () => {
  for (const outcome of [undefined, "confirmed"] as const) {
    const f = fixture(true, outcome);
    const source = JSON.parse(f.snapshot.jobs[0]!.bytes.toString());
    const prefixes = outcome === undefined ? [[], [{ sequence: 1, workspaceId, phase: "provision_private_assets", outcome: "started", at }]] : [source.record.checkpoints];
    for (const checkpoints of prefixes) {
      for (const errorCode of ["operator_required", "identity_conflict", "input_conflict", "artifact_invalid", "backup_restore_required", "effect_unknown"] as const) {
        const bytes = Buffer.from(serializeFleetPublication({ ...source, record: { ...source.record, checkpoints, status: "recovering", errorCode } }));
        expect(() => measureFleetExistingSnapshot({ ...f.snapshot, jobs: [{ operationId, bytes }] }, f.install)).toThrow();
      }
    }
  }
});

it("accepts the exact running-null started-only prefix", () => {
  const f = fixture(true), source = JSON.parse(f.snapshot.jobs[0]!.bytes.toString());
  const bytes = Buffer.from(serializeFleetPublication(appendFleetPublicationCheckpoint(source,
    { sequence: 1, workspaceId, phase: "provision_private_assets", outcome: "started", at })));
  expect(measureFleetExistingSnapshot({ ...f.snapshot, jobs: [{ operationId, bytes }] }, f.install).revision).toBe(2);
});

it("admits only exact material-bound direct recovery child cuts from genesis and measures both byte strings", async () => {
  const { createPreparedFleetPendingRecoveryPublication, claimPreparedFleetPendingRecoveryPublication } = await import("../fleet-publication.ts");
  const f = fixture(true, "unknown"), src = f.snapshot.jobs[0]!, observation = "f".repeat(64);
  const childId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const command = { version: 1, kind: "remote", action: "recover", operationId: childId, hostId: f.install.hostId, generation: f.install.generation,
    expectedRevision: 2, workspaceIds: [workspaceId], sourceOperationId: operationId, sourceObservationSha256: observation,
    recoverySeedRef: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1", recoverySeedSha256: "a".repeat(64) };
  const prep = createPreparedFleetPendingRecoveryPublication(f.snapshot.current.toString(), src.bytes, command, observation);
  const prepared = Buffer.from(serializeFleetPublication(prep.envelope)), claimed = Buffer.from(serializeFleetPublication(claimPreparedFleetPendingRecoveryPublication(prep.envelope)));
  const check = (current: Buffer, bytes: Buffer, source = src) => measureFleetExistingSnapshot({ ...f.snapshot, current, jobs: [{ operationId: childId, bytes }, source] }, f.install);
  for (const [revision, current, bytes] of [[2, f.snapshot.current, prepared], [3, Buffer.from(prep.claim.bytes), prepared], [3, Buffer.from(prep.claim.bytes), claimed]] as const) {
    expect(check(current, bytes)).toMatchObject({ classification: "pending-recovery", revision, sourceOperationId: operationId, registrySha256: digest(current),
      jobs: [{ operationId, sha256: digest(src.bytes) }, { operationId: childId, sha256: digest(bytes) }] });
    expect(() => check(current, Buffer.concat([Buffer.from(" "), bytes]))).toThrow();
  }
  expect(() => check(f.snapshot.current, claimed)).toThrow();
  expect(() => check(Buffer.from(prep.claim.bytes), claimed, { ...src, bytes: Buffer.concat([Buffer.from(" "), src.bytes]) })).toThrow();
  const { recoverySeedRef: _ref, recoverySeedSha256: _sha, ...legacy } = command;
  const unsupported = createPreparedFleetPendingRecoveryPublication(f.snapshot.current.toString(), src.bytes, legacy, observation);
  expect(() => check(f.snapshot.current, Buffer.from(serializeFleetPublication(unsupported.envelope)))).toThrow();
});
