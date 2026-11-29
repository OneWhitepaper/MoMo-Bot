import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { encodeFleetRecoverySeedMetadata } from "../packages/platform-contracts/src/fleet-recovery-seed.ts";
import { renderFleetRecoveryAssets } from "./fleet-recovery-assets.ts";
import { createFleetProvisionSourceContext } from "./fleet-source-context.ts";
import { fleetSourceContextFixture } from "./testing/fleet-source-context-fixture.ts";

it("renders old and new public binding templates without inventing old private material", () => {
  const f = fleetSourceContextFixture(), source = createFleetProvisionSourceContext(f.grant, f.seed, f.host, f.command), jobId = randomUUID();
  const metadata = { schemaVersion: 1 as const, hostId: source.hostId, generation: source.generation, credentialRevision: source.credentialRevision, jobId, claimId: randomUUID(),
    inputDigest: "1".repeat(64), expectedRevision: 2 as const, sourceOperationId: source.operationId, sourceObservationSha256: "2".repeat(64), sourceCommandDigest: source.commandDigest,
    sourcePublicationSha256: "3".repeat(64), sourceClaimId: source.claimId, sourceInputDigest: source.inputDigest,
    provision: { ...source.seedMetadata, bindingId: randomUUID(), credentialRef: randomUUID(), revision: 2 } };
  const seed = { status: "recovery_delivered" as const, metadata, materialSha256: encodeFleetRecoverySeedMetadata(metadata)!.digest, expiresAt: f.seed.expiresAt, token: "momo_runtime_" + Buffer.alloc(32, 8).toString("base64url") };
  const command = { version: 1 as const, kind: "remote" as const, action: "recover" as const, operationId: jobId, hostId: source.hostId, generation: source.generation, expectedRevision: 2,
    workspaceIds: [metadata.provision.workspaceId], sourceOperationId: source.operationId, sourceObservationSha256: metadata.sourceObservationSha256, recoverySeedRef: metadata.provision.credentialRef, recoverySeedSha256: seed.materialSha256 };
  const input = { command, seed, source, platformOrigin: "https://platform.example.test", reservation: { workspaceId: metadata.provision.workspaceId, slug: "alpha", unixUser: "omb-alpha", uid: 50100, gid: 50100,
    home: "/var/lib/openmausbot/alpha", dataDir: "/var/lib/openmausbot/alpha/.openmausbot", port: 9130, webhookPort: 9131 } };
  const { previous, next } = renderFleetRecoveryAssets(input);
  expect(next.runtimeToken).toBe(seed.token + "\n"); expect(previous).not.toHaveProperty("runtimeToken");
  expect(previous.environment).toContain(source.seedMetadata.bindingId); expect(next.environment).toContain(metadata.provision.bindingId);
  expect(next.selection).toBe(previous.selection); expect(next.site).toBe(previous.site);
  for (const edit of [{ command: { ...command, recoverySeedSha256: f.command.seedSha256 } }, { seed: { ...seed, metadata: { ...metadata, sourceOperationId: randomUUID() } } }]) {
    expect(() => renderFleetRecoveryAssets({ ...input, ...edit })).toThrow();
  }
});
