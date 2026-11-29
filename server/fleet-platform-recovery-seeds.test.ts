import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { canonicalFleetJSON } from "../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { encodeFleetRecoverySeedMetadata, type FleetRecoverySeedMetadata } from "../packages/platform-contracts/src/fleet-recovery-seed.ts";
import { createFleetPlatformClient, fleetPlatformGrantSchema } from "./fleet-platform-client.ts";

const jobId = "91b45c18-79bb-4a06-8519-aa0116319eff", claimId = "41fdafdf-9e8c-47cb-a81c-332ccf20d02b";
const workspaceId = "b78af925-26e7-4384-bce5-991b8d9d5c20", bindingId = "85277fd2-d2c2-441e-8a49-eb27919bb76e";
const sourceId = "00f9e9f0-222d-4d3c-a966-c434be894031", hostId = "6eed9d2c-0294-4c3d-a0a5-468cce4489ce";
const input = { claimId, inputDigest: "a".repeat(64), workspaceId, sourceOperationId: sourceId, sourceObservationSha256: "b".repeat(64) };
const expected = { hostId, generation: hostId, credentialRevision: 7, leaseExpiresAt: "2026-11-23T01:05:03.004Z", sourceClaimId: sourceId,
  sourceInputDigest: "c".repeat(64), sourceCommandDigest: "d".repeat(64), sourcePublicationSha256: "e".repeat(64),
  workspaceSlug: "alpha", publicOrigin: "https://alpha.fleet.example", createdAt: "2026-11-23T01:02:03.004Z" };
const metadata: FleetRecoverySeedMetadata = { schemaVersion: 1, hostId, generation: hostId, credentialRevision: 7, jobId, claimId,
  inputDigest: input.inputDigest, expectedRevision: 2, sourceOperationId: sourceId, sourceObservationSha256: input.sourceObservationSha256,
  sourceClaimId: sourceId, sourceInputDigest: expected.sourceInputDigest, sourceCommandDigest: expected.sourceCommandDigest,
  sourcePublicationSha256: expected.sourcePublicationSha256, provision: { bindingId, workspaceId, credentialRef: bindingId, revision: 11,
    workspaceSlug: expected.workspaceSlug, publicOrigin: expected.publicOrigin, createdAt: expected.createdAt } };
const delivered = { status: "recovery_delivered", metadata, materialSha256: encodeFleetRecoverySeedMetadata(metadata)!.digest,
  token: `momo_runtime_${Buffer.alloc(32, 19).toString("base64url")}`, expiresAt: "2026-11-23T01:04:03.004Z" };

function fixture(response: unknown = delivered) {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(response));
  return { fetchImpl, client: createFleetPlatformClient({ platformOrigin: "https://platform.example",
    token: `momo_fleet_host_${Buffer.alloc(32, 7).toString("base64url")}`, fetchImpl }) };
}

describe("Fleet recovery seed contract and client", () => {
  it("hashes an owned exact public preimage without reusing the provision domain", () => {
    const encoded = encodeFleetRecoverySeedMetadata(metadata)!;
    expect(encoded.payload).toBe(canonicalFleetJSON(metadata));
    expect(encoded.digest).toBe(createHash("sha256").update("momo.fleet.recovery-seed.v1\n").update(canonicalFleetJSON(metadata)).digest("hex"));
    const changed = structuredClone(metadata); changed.provision.bindingId = sourceId;
    expect(encodeFleetRecoverySeedMetadata(changed)?.digest).not.toBe(encoded.digest);
    expect(encodeFleetRecoverySeedMetadata({ ...metadata, token: delivered.token })).toBeNull();
    expect(encodeFleetRecoverySeedMetadata({ ...metadata, expectedRevision: 3 })).toBeNull();
  });

  it("posts only the narrow recovery request and binds all original and new public identities", async () => {
    const f = fixture();
    await expect(f.client.deliverRecoverySeed(jobId, input, expected)).resolves.toEqual(delivered);
    const [url, init] = f.fetchImpl.mock.calls[0]!;
    expect(url).toBe(`https://platform.example/api/platform/v1/internal/fleet/jobs/${jobId}/seed`);
    expect(init).toMatchObject({ redirect: "manual", credentials: "omit", cache: "no-store", method: "POST",
      body: JSON.stringify({ ...input, kind: "recover_deliver" }) });
    expect(init?.body).not.toContain(delivered.token);
    expect(init?.body).not.toContain(expected.sourceCommandDigest);
  });

  it.each(["hostId", "generation", "credentialRevision", "sourceClaimId", "sourceInputDigest", "sourceCommandDigest", "sourcePublicationSha256"] as const)
    ("rejects a self-consistently hashed response with different %s", async key => {
      const changed = structuredClone(metadata);
      if (key === "credentialRevision") changed[key] = 8;
      else changed[key] = key.includes("Digest") || key.includes("Sha256") ? "f".repeat(64) : bindingId;
      const f = fixture({ ...delivered, metadata: changed, materialSha256: encodeFleetRecoverySeedMetadata(changed)!.digest });
      await expect(f.client.deliverRecoverySeed(jobId, input, expected)).rejects.toMatchObject({ code: "invalid_response" });
    });

  it.each(["jobId", "claimId", "inputDigest", "sourceOperationId", "sourceObservationSha256"] as const)
    ("rejects a response for different request %s", async key => {
      const changed = { ...metadata, [key]: key.includes("Digest") || key.includes("Sha256") ? "f".repeat(64) : bindingId };
      const f = fixture({ ...delivered, metadata: changed, materialSha256: encodeFleetRecoverySeedMetadata(changed)!.digest });
      await expect(f.client.deliverRecoverySeed(jobId, input, expected)).rejects.toMatchObject({ code: "invalid_response" });
    });

  it("refuses a replacement source timestamp, changed material hash, extra fields and lease-overlong delivery", async () => {
    const changed = structuredClone(metadata); changed.provision.createdAt = "2026-11-23T01:03:03.004Z";
    for (const response of [{ ...delivered, metadata: changed, materialSha256: encodeFleetRecoverySeedMetadata(changed)!.digest },
      { ...delivered, materialSha256: "f".repeat(64) }, { ...delivered, unexpected: true },
      { ...delivered, expiresAt: "2026-11-23T01:06:03.004Z" }, { status: "delivered", provision: metadata.provision, token: delivered.token, expiresAt: delivered.expiresAt }]) {
      const f = fixture(response);
      await expect(f.client.deliverRecoverySeed(jobId, input, expected)).rejects.toMatchObject({ code: "invalid_response" });
    }
  });

  it("rejects missing trusted credential revision, extras, proxies and accessors without network or getter execution", async () => {
    const f = fixture(); let touched = 0;
    const accessor = { ...expected }; Object.defineProperty(accessor, "credentialRevision", { enumerable: true, get() { touched++; return 7; } });
    for (const identity of [{ ...expected, credentialRevision: undefined }, { ...expected, credentialRevision: 0 }, { ...expected, token: delivered.token },
      accessor, new Proxy(expected, { ownKeys() { touched++; return []; } })]) {
      await expect(f.client.deliverRecoverySeed(jobId, input, identity as typeof expected)).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(f.client.deliverRecoverySeed(jobId, { ...input, kind: "recover_deliver" }, expected)).rejects.toMatchObject({ code: "invalid_request" });
    expect(touched).toBe(0); expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps legacy grants readable and validates authenticated grant credential revision without a default", () => {
    const grant = { status: "claimed", claimId, jobId, generation: hostId, inputDigest: input.inputDigest, input: {}, expiresAt: delivered.expiresAt };
    expect(fleetPlatformGrantSchema.parse(grant)).not.toHaveProperty("credentialRevision");
    expect(fleetPlatformGrantSchema.parse({ ...grant, credentialRevision: 7 }).credentialRevision).toBe(7);
    for (const value of [0, -1, 0.5, 2_147_483_648, "7"]) expect(fleetPlatformGrantSchema.safeParse({ ...grant, credentialRevision: value }).success).toBe(false);
  });
});
