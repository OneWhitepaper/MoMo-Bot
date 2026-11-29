import { types } from "node:util";
import { canonicalFleetJSON } from "../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import { encodeFleetPendingObservation, fleetPendingObservationResultSchema } from "../packages/platform-contracts/src/fleet-pending-observation.ts";
import { encodeFleetRecoverySeedMetadata, fleetRecoverySeedDeliverySchema } from "../packages/platform-contracts/src/fleet-recovery-seed.ts";
import { createFleetCommandIdentity, type FleetHostCommand } from "./fleet-journal.ts";
import { fleetPlatformGrantSchema } from "./fleet-platform-client.ts";
import { parseFleetProvisionSourceContext, reconstructFleetProvisionSourceCommand } from "./fleet-source-context.ts";

export type FleetRecoveryCommand = Extract<FleetHostCommand, { action: "recover" }> & { sourceObservationSha256: string; recoverySeedRef: string; recoverySeedSha256: string };
function invalid(): never { throw new Error("Invalid Fleet recovery context"); }

function owned(input: unknown): unknown {
  const seen = new Set<object>();
  let nodes = 0;
  const copy = (value: unknown, depth: number): unknown => {
    if (++nodes > 10000 || depth > 12) invalid();
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
    if (!value || typeof value !== "object" || types.isProxy(value) || seen.has(value)) invalid();
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (prototype !== (array ? Array.prototype : Object.prototype) && (array || prototype !== null)) invalid();
    seen.add(value);
    const result: unknown[] | Record<string, unknown> = array ? [] : Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === "length") continue;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !field?.enumerable || !("value" in field)) invalid();
      if (array && (!/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= (value as unknown[]).length)) invalid();
      (result as Record<string, unknown>)[key] = copy(field.value, depth + 1);
    }
    if (array && ((result as unknown[]).length !== (value as unknown[]).length || Object.keys(result).length !== (value as unknown[]).length)) invalid();
    seen.delete(value);
    return result;
  };
  return copy(input, 0);
}

/** Binds authenticated public recovery material to an observed source; lease validity and held-owner admission are separate requirements. */
export function createFleetRecoveryCommand(grantInput: unknown, seedInput: unknown, sourceInput: unknown, observationInput: unknown, acceptedInput: unknown): FleetRecoveryCommand {
  try {
    const grant = fleetPlatformGrantSchema.parse(owned(grantInput)), seed = fleetRecoverySeedDeliverySchema.parse(owned(seedInput));
    const source = parseFleetProvisionSourceContext(Buffer.from(canonicalFleetJSON(owned(sourceInput)) + "\n"));
    const original = reconstructFleetProvisionSourceCommand(source), registration = encodeFleetRegistration(grant.input);
    const observation = encodeFleetPendingObservation(owned(observationInput), source.credentialRevision);
    const accepted = fleetPendingObservationResultSchema.parse(owned(acceptedInput));
    if (!registration || registration.digest !== grant.inputDigest || registration.input.action !== "recover"
      || registration.input.expectedRevision !== 2 || registration.input.workspaceIds.length !== 1
      || registration.input.hostId !== source.hostId || grant.generation !== source.generation
      || grant.credentialRevision !== source.credentialRevision || grant.jobId === source.operationId || !observation
      || accepted.status !== "observed" || accepted.observationSha256 !== observation.digest
      || canonicalFleetJSON(accepted.claim) !== canonicalFleetJSON(observation.input.claim)) invalid();
    const observed = observation.input, target = source.seedMetadata;
    if (observed.hostId !== source.hostId || observed.generation !== source.generation || observed.sourceOperationId !== source.operationId
      || observed.claimId !== source.claimId || observed.inputDigest !== source.inputDigest || observed.commandDigest !== source.commandDigest
      || observed.workspaceId !== target.workspaceId || registration.input.workspaceIds[0] !== target.workspaceId
      || registration.input.sourceOperationId !== source.operationId || registration.input.sourceObservationSha256 !== observation.digest) invalid();
    const provision = seed.metadata.provision, encoded = encodeFleetRecoverySeedMetadata(seed.metadata);
    const expectedMetadata = { schemaVersion: 1, hostId: source.hostId, generation: source.generation, credentialRevision: source.credentialRevision,
      jobId: grant.jobId, claimId: grant.claimId, inputDigest: grant.inputDigest, expectedRevision: 2, sourceOperationId: source.operationId,
      sourceObservationSha256: observation.digest, sourceClaimId: source.claimId, sourceInputDigest: source.inputDigest,
      sourceCommandDigest: source.commandDigest, sourcePublicationSha256: observed.sourcePublicationSha256,
      provision: { bindingId: provision.bindingId, workspaceId: target.workspaceId, workspaceSlug: target.workspaceSlug, publicOrigin: target.publicOrigin,
        credentialRef: provision.credentialRef, revision: provision.revision, createdAt: target.createdAt } };
    if (!encoded || encoded.digest !== seed.materialSha256 || canonicalFleetJSON(encoded.metadata) !== canonicalFleetJSON(expectedMetadata)
      || provision.bindingId === target.bindingId || provision.credentialRef === target.credentialRef
      || seed.materialSha256 === original.seedSha256 || new Date(seed.expiresAt).toISOString() !== seed.expiresAt
      || new Date(grant.expiresAt).toISOString() !== grant.expiresAt || seed.expiresAt > grant.expiresAt || provision.createdAt >= seed.expiresAt) invalid();
    return createFleetCommandIdentity({ version: 1, kind: "remote", action: "recover", operationId: grant.jobId, hostId: source.hostId,
      generation: source.generation, expectedRevision: 2, workspaceIds: [target.workspaceId], sourceOperationId: source.operationId,
      sourceObservationSha256: observation.digest, recoverySeedRef: provision.credentialRef, recoverySeedSha256: seed.materialSha256 }).command as FleetRecoveryCommand;
  } catch { invalid(); }
}
