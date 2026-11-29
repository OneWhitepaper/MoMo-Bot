import assert from "node:assert/strict";
import { it } from "vitest";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import { encodeFleetPendingObservation } from "../packages/platform-contracts/src/fleet-pending-observation.ts";
import { encodeFleetRecoverySeedMetadata } from "../packages/platform-contracts/src/fleet-recovery-seed.ts";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { createFleetProvisionCommand } from "./fleet-provision-command.ts";
import { createFleetProvisionSourceContext } from "./fleet-source-context.ts";
import { createFleetRecoveryCommand } from "./fleet-recovery-command.ts";

const uuid = (n: number) => `00000000-1111-4111-8111-${String(n).padStart(12, "0")}`;
const host = { hostId: uuid(1), generation: uuid(2), domain: "example.test" };
const release = { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "momo_123", architecture: "arm64",
  url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz",
  sha256: "b".repeat(64), bytes: 1000, dataSchema: 1, readableSchemas: [1] };
const registration = encodeFleetRegistration({ requestId: uuid(3), hostId: host.hostId, action: "provision", workspaceIds: [uuid(4)], expectedRevision: 1, release })!;
const originalGrant = { status: "claimed", claimId: uuid(5), jobId: uuid(6), generation: host.generation, inputDigest: registration.digest,
  credentialRevision: 3, input: registration.input, expiresAt: "2099-11-23T11:00:00.000Z" };
const originalSeed = { status: "delivered", provision: { bindingId: uuid(7), workspaceId: uuid(4), workspaceSlug: "alpha", publicOrigin: "https://alpha.example.test",
  credentialRef: uuid(8), revision: 3, createdAt: "2026-11-23T01:02:03.004Z" }, token: `momo_runtime_${Buffer.alloc(32, 7).toString("base64url")}`,
  expiresAt: "2099-11-23T10:59:00.000Z" };
const originalCommand = createFleetProvisionCommand(originalGrant, originalSeed, host);
const source = createFleetProvisionSourceContext(originalGrant, originalSeed, host, originalCommand);
const observation = encodeFleetPendingObservation({ schemaVersion: 1, hostId: host.hostId, generation: host.generation,
  sourceOperationId: originalGrant.jobId, claimId: originalGrant.claimId, inputDigest: originalGrant.inputDigest, commandDigest: source.commandDigest,
  workspaceId: uuid(4), base: { revision: 1, sha256: "c".repeat(64) }, claim: { revision: 2, sha256: "d".repeat(64) }, sourcePublicationSha256: "e".repeat(64) }, 3)!;
const accepted = { status: "observed", observationSha256: observation.digest, claim: observation.input.claim, replay: false };
const recovery = encodeFleetRegistration({ requestId: uuid(9), hostId: host.hostId, action: "recover", workspaceIds: [uuid(4)], expectedRevision: 2,
  sourceOperationId: originalGrant.jobId, sourceObservationSha256: observation.digest })!;
const grant = { ...originalGrant, claimId: uuid(10), jobId: uuid(11), input: recovery.input, inputDigest: recovery.digest };
const metadata = { schemaVersion: 1, hostId: host.hostId, generation: host.generation, credentialRevision: 3, jobId: grant.jobId,
  claimId: grant.claimId, inputDigest: grant.inputDigest, expectedRevision: 2, sourceOperationId: originalGrant.jobId,
  sourceObservationSha256: observation.digest, sourceClaimId: originalGrant.claimId, sourceInputDigest: originalGrant.inputDigest,
  sourceCommandDigest: source.commandDigest, sourcePublicationSha256: observation.input.sourcePublicationSha256,
  provision: { ...originalSeed.provision, bindingId: uuid(12), credentialRef: uuid(13), revision: 4 } };
const seed = { status: "recovery_delivered", metadata, materialSha256: encodeFleetRecoverySeedMetadata(metadata)!.digest,
  token: `momo_runtime_${Buffer.alloc(32, 8).toString("base64url")}`, expiresAt: "2099-11-23T10:59:00.000Z" };

it("binds new recovery material to the command while preserving the original provision command", () => {
  const command = createFleetRecoveryCommand(grant, seed, source, observation.input, accepted);
  assert.deepEqual(command, { version: 1, kind: "remote", action: "recover", operationId: uuid(11), hostId: uuid(1), generation: uuid(2),
    expectedRevision: 2, workspaceIds: [uuid(4)], sourceOperationId: uuid(6), sourceObservationSha256: observation.digest,
    recoverySeedRef: uuid(13), recoverySeedSha256: seed.materialSha256 });
  assert.notEqual(seed.materialSha256, originalCommand.seedSha256);
  assert.equal(JSON.stringify(command).includes(seed.token), false);
  assert.deepEqual(createFleetProvisionCommand(originalGrant, originalSeed, host), originalCommand);
});

it("includes both public recovery material fields in canonical identity and refuses partial bindings", () => {
  const base = { version: 1, kind: "remote", action: "recover", operationId: uuid(11), hostId: uuid(1), generation: uuid(2),
    expectedRevision: 2, workspaceIds: [uuid(4)], sourceOperationId: uuid(6), sourceObservationSha256: observation.digest };
  const original = createFleetCommandIdentity(base), bound = createFleetCommandIdentity({ ...base, recoverySeedRef: uuid(13), recoverySeedSha256: seed.materialSha256 });
  assert.notEqual(bound.inputSha256, original.inputSha256);
  assert.notEqual(createFleetCommandIdentity({ ...bound.command, recoverySeedSha256: "f".repeat(64) }).inputSha256, bound.inputSha256);
  assert.notEqual(createFleetCommandIdentity({ ...bound.command, recoverySeedRef: uuid(14) }).inputSha256, bound.inputSha256);
  for (const value of [{ ...base, recoverySeedRef: uuid(13) }, { ...base, recoverySeedSha256: seed.materialSha256 },
    { ...base, sourceObservationSha256: undefined, recoverySeedRef: uuid(13), recoverySeedSha256: seed.materialSha256 },
    { ...base, expectedRevision: 3, recoverySeedRef: uuid(13), recoverySeedSha256: seed.materialSha256 },
    { ...base, workspaceIds: [uuid(4), uuid(15)], recoverySeedRef: uuid(13), recoverySeedSha256: seed.materialSha256 }]) assert.throws(() => createFleetCommandIdentity(value));
});

it("refuses grant, source, observation and accepted-result drift", () => {
  const badGrant = [{ ...grant, jobId: uuid(6) }, { ...grant, claimId: uuid(16) }, { ...grant, generation: uuid(17) },
    { ...grant, inputDigest: "0".repeat(64) }, { ...grant, credentialRevision: 4 }, { ...grant, credentialRevision: undefined },
    { ...grant, expiresAt: "2099-11-23T10:58:00.000Z" }];
  for (const value of badGrant) assert.throws(() => createFleetRecoveryCommand(value, seed, source, observation.input, accepted));
  for (const value of [{ ...observation.input, claimId: uuid(18) }, { ...observation.input, commandDigest: "0".repeat(64) },
    { ...observation.input, sourcePublicationSha256: "0".repeat(64) }, { ...observation.input, workspaceId: uuid(19) }])
    assert.throws(() => createFleetRecoveryCommand(grant, seed, source, value, accepted));
  assert.throws(() => createFleetRecoveryCommand(grant, seed, { ...source, commandDigest: "0".repeat(64) }, observation.input, accepted));
  for (const value of [{ ...accepted, observationSha256: "0".repeat(64) }, { ...accepted, claim: { ...accepted.claim, sha256: "0".repeat(64) } },
    { status: "blocked", reason: "operator_required" }]) assert.throws(() => createFleetRecoveryCommand(grant, seed, source, observation.input, value));
});

it("refuses self-consistent new metadata when it changes the source identity or reuses old credentials", () => {
  for (const field of ["jobId", "claimId", "sourceOperationId", "sourceClaimId"]) {
    const changed = { ...metadata, [field]: uuid(20) };
    assert.throws(() => createFleetRecoveryCommand(grant, { ...seed, metadata: changed, materialSha256: encodeFleetRecoverySeedMetadata(changed)!.digest }, source, observation.input, accepted));
  }
  for (const provision of [{ ...metadata.provision, bindingId: originalSeed.provision.bindingId },
    { ...metadata.provision, credentialRef: originalSeed.provision.credentialRef }, { ...metadata.provision, workspaceSlug: "beta" },
    { ...metadata.provision, publicOrigin: "https://alpha.attacker.test" }, { ...metadata.provision, createdAt: "2026-11-23T01:02:03.005Z" }]) {
    const changed = { ...metadata, provision };
    assert.throws(() => createFleetRecoveryCommand(grant, { ...seed, metadata: changed, materialSha256: encodeFleetRecoverySeedMetadata(changed)!.digest }, source, observation.input, accepted));
  }
  assert.throws(() => createFleetRecoveryCommand(grant, { ...seed, materialSha256: originalCommand.seedSha256 }, source, observation.input, accepted));
});

it("owns caller data and refuses proxies or accessors without running caller code", () => {
  let calls = 0;
  const trap = () => { calls++; throw new Error("caller code"); };
  assert.throws(() => createFleetRecoveryCommand(new Proxy(grant, { getPrototypeOf: trap }), seed, source, observation.input, accepted));
  assert.throws(() => createFleetRecoveryCommand(grant, { ...seed, get metadata() { return trap(); } }, source, observation.input, accepted));
  assert.equal(calls, 0);
  const result = createFleetRecoveryCommand(grant, seed, source, observation.input, accepted);
  const previous = createFleetCommandIdentity(result).inputSha256;
  grant.input.workspaceIds[0] = uuid(21);
  try { assert.equal(createFleetCommandIdentity(result).inputSha256, previous); }
  finally { grant.input.workspaceIds[0] = uuid(4); }
});

it("refuses non-index array data properties instead of discarding them", () => {
  const workspaceIds = [uuid(4)];
  Object.defineProperty(workspaceIds, "__proto__", { value: "unexpected data", enumerable: true });
  assert.throws(() => createFleetRecoveryCommand({ ...grant, input: { ...grant.input, workspaceIds } }, seed, source, observation.input, accepted));
});
