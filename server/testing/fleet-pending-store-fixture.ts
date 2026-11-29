import { createHash, randomUUID } from "node:crypto";
import { encodeFleetRegistration } from "../../packages/platform-contracts/src/fleet-registration.ts";
import { createFleetEmptyBootstrap } from "../fleet-empty-bootstrap.ts";
import { appendFleetPublicationCheckpoint, claimPreparedFleetPublication, createPreparedFleetPublication, serializeFleetPublication } from "../fleet-publication.ts";

export function fleetPendingStoreFixture(outcome: "none" | "started" | "confirmed" | "unknown" = "unknown") {
  const empty = createFleetEmptyBootstrap({ domain: "fleet.example.test", nextPort: 9120, nextUid: 50000 });
  const registry = JSON.parse(empty.registry), operationId = randomUUID(), workspaceId = randomUUID();
  const release = { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "momo_123", architecture: "arm64" as const, bytes: 1000,
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz",
    sha256: "b".repeat(64), dataSchema: 1, readableSchemas: [1] };
  const registration = { requestId: randomUUID(), hostId: registry.hostId, action: "provision" as const, workspaceIds: [workspaceId], expectedRevision: 1, release };
  const command = { version: 1 as const, kind: "remote" as const, action: "provision" as const, operationId,
    hostId: registry.hostId, generation: registry.generation, expectedRevision: 1, workspaceIds: [workspaceId], release,
    workspaceSlug: "alpha", createdAt: "2026-11-23T01:02:03.004Z", seedRef: "seed_123", seedSha256: "c".repeat(64) };
  const prepared = createPreparedFleetPublication(empty.registry, command);
  let source = claimPreparedFleetPublication(prepared.envelope);
  if (outcome !== "none") {
    source = appendFleetPublicationCheckpoint(source, { sequence: 1, workspaceId, phase: "provision_private_assets", outcome: "started", at: command.createdAt });
    if (outcome !== "started") source = appendFleetPublicationCheckpoint(source, { sequence: 2, workspaceId, phase: "provision_private_assets", outcome, at: command.createdAt });
  }
  const digest = (input: Uint8Array | string) => createHash("sha256").update(input).digest("hex");
  const context = { claimId: randomUUID(), inputDigest: encodeFleetRegistration(registration)!.digest, registration, credentialRevision: 1 };
  const image = { current: Buffer.from(prepared.claim.bytes), bootstrap: Buffer.from(empty.committed),
    jobs: [{ operationId, bytes: Buffer.from(serializeFleetPublication(source)) }] as { operationId: string; bytes: Buffer }[] };
  const installation = { hostId: registry.hostId, generation: registry.generation,
    registrySha256: digest(empty.registry), bootstrapSha256: digest(empty.committed) };
  const recover = (sourceObservationSha256: string) => ({ version: 1 as const, kind: "remote" as const, action: "recover" as const,
    operationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", hostId: registry.hostId, generation: registry.generation, expectedRevision: 2,
    workspaceIds: [workspaceId], sourceOperationId: operationId, sourceObservationSha256 });
  return { image, installation, context, source, command, recover };
}
