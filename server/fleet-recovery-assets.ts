import { encodeFleetRecoverySeedMetadata, type FleetRecoverySeedDelivery } from "../packages/platform-contracts/src/fleet-recovery-seed.ts";
import { renderFleetColdTemplates } from "./fleet-provision-assets.ts";
import type { FleetRecoveryCommand } from "./fleet-recovery-command.ts";
import type { FleetReservation } from "./fleet-registry.ts";
import { reconstructFleetProvisionSourceCommand, type FleetProvisionSourceContext } from "./fleet-source-context.ts";

export interface FleetRecoveryAssetInput {
  reservation: FleetReservation;
  source: FleetProvisionSourceContext;
  command: FleetRecoveryCommand;
  seed: FleetRecoverySeedDelivery;
  platformOrigin: string;
}

export function renderFleetRecoveryAssets({ reservation, source, command, seed, platformOrigin }: FleetRecoveryAssetInput) {
  const original = reconstructFleetProvisionSourceCommand(source), material = seed.metadata, next = material.provision;
  if (command.recoverySeedSha256 !== encodeFleetRecoverySeedMetadata(material)?.digest || command.recoverySeedSha256 !== seed.materialSha256
    || next.credentialRef !== command.recoverySeedRef || command.operationId !== material.jobId || command.sourceOperationId !== source.operationId
    || command.sourceObservationSha256 !== material.sourceObservationSha256 || material.sourceCommandDigest !== source.commandDigest
    || next.workspaceSlug !== reservation.slug || next.workspaceId !== reservation.workspaceId || next.createdAt !== source.seedMetadata.createdAt
    || next.publicOrigin !== source.seedMetadata.publicOrigin || next.bindingId === source.seedMetadata.bindingId) throw new Error("Invalid Fleet recovery assets");
  return { previous: renderFleetColdTemplates(original, reservation, source.seedMetadata, platformOrigin),
    next: { ...renderFleetColdTemplates(original, reservation, next, platformOrigin), runtimeToken: seed.token + "\n" } };
}
