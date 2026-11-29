import { randomUUID } from "node:crypto";
import { encodeFleetPendingObservation } from "../../packages/platform-contracts/src/fleet-pending-observation.ts";
import { encodeFleetRecoverySeedMetadata } from "../../packages/platform-contracts/src/fleet-recovery-seed.ts";
import { encodeFleetRegistration } from "../../packages/platform-contracts/src/fleet-registration.ts";
import { createFleetRecoveryCommand } from "../fleet-recovery-command.ts";
import { createFleetProvisionSourceContext } from "../fleet-source-context.ts";
import { fleetSourceContextFixture } from "./fleet-source-context-fixture.ts";

export function heldRecoveryFixture(buildId?: string) {
  const f = fleetSourceContextFixture(buildId), source = createFleetProvisionSourceContext(f.grant, f.seed, f.host, f.command);
  const workspaceId = source.seedMetadata.workspaceId, observation = encodeFleetPendingObservation({schemaVersion: 1, hostId: source.hostId, generation: source.generation,
    sourceOperationId: source.operationId, claimId: source.claimId, inputDigest: source.inputDigest, commandDigest: source.commandDigest, workspaceId,
    base: {revision: 1, sha256: "c".repeat(64)}, claim: {revision: 2, sha256: "d".repeat(64)}, sourcePublicationSha256: "e".repeat(64)}, source.credentialRevision)!;
  const binding = { sourceOperationId: source.operationId, sourceObservationSha256: observation.digest };
  const registration = encodeFleetRegistration({requestId: randomUUID(), action: "recover", hostId: source.hostId, expectedRevision: 2, workspaceIds: [workspaceId], ...binding})!;
  const grant = {...f.grant, claimId: randomUUID(), jobId: randomUUID(), input: registration.input, inputDigest: registration.digest};
  const accepted = {status:"observed" as const, observationSha256: observation.digest, claim: observation.input.claim, replay:false};
  const metadata = {schemaVersion:1 as const, hostId: source.hostId, generation: source.generation, credentialRevision:source.credentialRevision, jobId:grant.jobId, claimId:grant.claimId,
    inputDigest:grant.inputDigest, expectedRevision:2 as const, ...binding, sourceClaimId:source.claimId, sourceInputDigest:source.inputDigest, sourceCommandDigest:source.commandDigest,
    sourcePublicationSha256:observation.input.sourcePublicationSha256, provision:{...source.seedMetadata,bindingId:randomUUID(),credentialRef:randomUUID(),revision:2}};
  const seed = {status:"recovery_delivered" as const, metadata, materialSha256:encodeFleetRecoverySeedMetadata(metadata)!.digest, expiresAt:f.seed.expiresAt,
    token:"momo_runtime_"+Buffer.alloc(32,8).toString("base64url")};
  const command = createFleetRecoveryCommand(grant,seed,source,observation.input,accepted);
  const reservation = {workspaceId, slug:"alpha",unixUser:"omb-alpha",uid:50100,gid:50100,home:"/var/lib/openmausbot/alpha",dataDir:"/var/lib/openmausbot/alpha/.openmausbot",port:9130,webhookPort:9131};
  return { source, observation, accepted, grant, seed, command, reservation, request:{ ...binding, jobId:grant.jobId, claimId:grant.claimId }, platformOrigin:"https://platform.example.test" };
}
