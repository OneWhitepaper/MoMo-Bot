import assert from "node:assert/strict";
import { it } from "vitest";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import { createFleetProvisionCommand } from "./fleet-provision-command.ts";

const uuid = (n: number) => `00000000-1111-4111-8111-${String(n).padStart(12, "0")}`;
const host = { hostId: uuid(1), generation: uuid(2), domain: "example.test" };
const release = { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "momo_123", architecture: "arm64",
  url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz",
  sha256: "b".repeat(64), bytes: 1000, dataSchema: 1, readableSchemas: [1] };
const encoded = encodeFleetRegistration({ requestId: uuid(3), hostId: host.hostId, action: "provision", workspaceIds: [uuid(4)], expectedRevision: 1, release })!;
const grant = { status: "claimed", claimId: uuid(5), jobId: uuid(6), generation: host.generation, inputDigest: encoded.digest,
  input: encoded.input, expiresAt: "2026-11-23T11:00:00.000Z" };
const seed = { status: "delivered", provision: { bindingId: uuid(7), workspaceId: uuid(4), workspaceSlug: "alpha", publicOrigin: "https://alpha.example.test",
  credentialRef: uuid(8), revision: 3, createdAt: "2026-11-23T01:02:03.004Z" }, token: `momo_runtime_${Buffer.alloc(32, 7).toString("base64url")}`,
  expiresAt: "2026-11-23T10:59:00.000Z" };

it("binds the host provision command to exact registration and canonical public seed metadata without storing the token", () => {
  const result = createFleetProvisionCommand(grant, seed, host);
  assert.equal(result.operationId, grant.jobId); assert.equal(result.workspaceSlug, "alpha"); assert.equal(result.createdAt, seed.provision.createdAt);
  assert.equal(result.seedRef, seed.provision.credentialRef); assert.equal(result.seedSha256, "d44d4a43202e92fd1185352c6064c2aaab671f2fd60e093180e30df76debaaa2");
  assert.equal(JSON.stringify(result).includes(seed.token), false);
  const changed = createFleetProvisionCommand(grant, { ...seed, token: `momo_runtime_${Buffer.alloc(32, 8).toString("base64url")}` }, host);
  assert.deepEqual(changed, result);
  assert.notEqual(createFleetProvisionCommand(grant, { ...seed, provision: { ...seed.provision, revision: 4 } }, host).seedSha256, result.seedSha256);
});

it("refuses identity, digest, action, assignment, origin and seed metadata conflicts", () => {
  for (const bad of [{ ...grant, generation: uuid(9) }, { ...grant, inputDigest: "0".repeat(64) },
    { ...grant, input: { ...grant.input, hostId: uuid(9) } }, { ...grant, input: { ...grant.input, action: "resume" } },
    { ...grant, input: { ...grant.input, workspaceSlug: "alpha" } }, { ...grant, shell: "ignored" }])
    assert.throws(() => createFleetProvisionCommand(bad, seed, host), /Invalid Fleet provision context/);
  for (const provision of [{ ...seed.provision, workspaceId: uuid(9) }, { ...seed.provision, publicOrigin: "https://alpha.attacker.test" },
    { ...seed.provision, workspaceSlug: "beta" }, { ...seed.provision, createdAt: "2026-02-30T01:02:03.004Z" },
    { ...seed.provision, token: seed.token }, { ...seed.provision, revision: 0 }])
    assert.throws(() => createFleetProvisionCommand(grant, { ...seed, provision }, host));
  assert.throws(() => createFleetProvisionCommand(grant, seed, { ...host, domain: "EXAMPLE.test" }));
});

it("refuses proxies and getters before executing caller code", () => {
  let calls = 0;
  const trap = () => { calls++; throw new Error("caller code"); };
  assert.throws(() => createFleetProvisionCommand(new Proxy(grant, { getPrototypeOf: trap }), seed, host));
  assert.throws(() => createFleetProvisionCommand(grant, { ...seed, get provision() { return trap(); } }, host));
  assert.equal(calls, 0);
});
