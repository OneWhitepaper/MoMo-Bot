import { randomUUID } from "node:crypto";
import { encodeFleetRegistration } from "../../packages/platform-contracts/src/fleet-registration.ts";
import { createFleetProvisionCommand } from "../fleet-provision-command.ts";

export function fleetSourceContextFixture(buildId = "momo_123") {
  const host = { hostId: randomUUID(), generation: randomUUID(), domain: "fleet.example.test" };
  const release = { version: "1.2.3", sourceCommit: "a".repeat(40), buildId, architecture: "arm64" as const, bytes: 1000,
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz",
    sha256: "b".repeat(64), dataSchema: 1, readableSchemas: [1] };
  const registration = encodeFleetRegistration({ requestId: randomUUID(), hostId: host.hostId, action: "provision", workspaceIds: [randomUUID()], expectedRevision: 1, release })!;
  const grant = { status: "claimed" as const, claimId: randomUUID(), jobId: randomUUID(), generation: host.generation,
    inputDigest: registration.digest, credentialRevision: 3, input: registration.input, expiresAt: "2099-11-23T05:01:00.000Z" };
  const seed = { status: "delivered" as const, provision: { bindingId: randomUUID(), workspaceId: registration.input.workspaceIds[0]!, workspaceSlug: "alpha",
    publicOrigin: "https://alpha.fleet.example.test", credentialRef: randomUUID(), revision: 1, createdAt: "2026-11-23T05:00:00.000Z" },
    token: "momo_runtime_" + Buffer.alloc(32, 7).toString("base64url"), expiresAt: "2099-11-23T05:00:30.000Z" };
  const command = createFleetProvisionCommand(grant, seed, host);
  return { host, registration, grant, seed, command };
}
