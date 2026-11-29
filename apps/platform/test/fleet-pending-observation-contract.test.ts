import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { encodeFleetPendingObservation } from "../../../packages/platform-contracts/src/fleet-pending-observation.ts";

const input = {
  schemaVersion: 1, hostId: "11111111-1111-4111-8111-111111111111", generation: "22222222-2222-4222-8222-222222222222",
  sourceOperationId: "33333333-3333-4333-8333-333333333333", claimId: "44444444-4444-4444-8444-444444444444",
  workspaceId: "55555555-5555-4555-8555-555555555555", inputDigest: "a".repeat(64), commandDigest: "b".repeat(64),
  base: { revision: 1, sha256: "c".repeat(64) }, claim: { revision: 2, sha256: "d".repeat(64) }, sourcePublicationSha256: "e".repeat(64),
};

test("pending observation digest binds the original operation, complete vertices and credential revision", () => {
  const encoded = encodeFleetPendingObservation(input, 1);
  assert.ok(encoded);
  const literal = '{"credentialRevision":1,"input":{"base":{"revision":1,"sha256":"' + "c".repeat(64)
    + '"},"claim":{"revision":2,"sha256":"' + "d".repeat(64) + '"},"claimId":"44444444-4444-4444-8444-444444444444","commandDigest":"'
    + "b".repeat(64) + '","generation":"22222222-2222-4222-8222-222222222222","hostId":"11111111-1111-4111-8111-111111111111","inputDigest":"'
    + "a".repeat(64) + '","schemaVersion":1,"sourceOperationId":"33333333-3333-4333-8333-333333333333","sourcePublicationSha256":"'
    + "e".repeat(64) + '","workspaceId":"55555555-5555-4555-8555-555555555555"}}';
  assert.equal(encoded.payload, literal);
  assert.equal(encoded.digest, createHash("sha256").update("momo.fleet.pending-observation.v1\n").update(literal).digest("hex"));
  assert.notEqual(encodeFleetPendingObservation(input, 2)?.digest, encoded.digest);
  const reordered = Object.fromEntries(Object.entries(input).reverse());
  assert.equal(encodeFleetPendingObservation(reordered, 1)?.digest, encoded.digest);
  const owned = structuredClone(input);
  const prior = encodeFleetPendingObservation(owned, 1)!;
  owned.claim.sha256 = "f".repeat(64);
  assert.equal(prior.input.claim.sha256, "d".repeat(64));
});

test("pending observation admits only an exact first provision claim and no extra authority fields", () => {
  for (const value of [
    { ...input, token: "secret" }, { ...input, session: {} }, { ...input, sourceOperationId: "invalid" },
    { ...input, base: { revision: 2, sha256: "c".repeat(64) }, claim: { revision: 3, sha256: "d".repeat(64) } },
    { ...input, claim: { revision: 1, sha256: "d".repeat(64) } },
    { ...input, base: { revision: 1, sha256: "c".repeat(64), path: "/etc/openmausbot/fleet.json" } },
    { ...input, sourcePublicationSha256: "E".repeat(64) },
  ]) assert.equal(encodeFleetPendingObservation(value, 1), null);
  for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER, undefined]) assert.equal(encodeFleetPendingObservation(input, revision), null);
});

test("pending observation rejects proxies and accessors without executing them", () => {
  let touched = 0;
  const accessor = { ...input };
  Object.defineProperty(accessor, "claim", { enumerable: true, get() { touched++; return input.claim; } });
  assert.equal(encodeFleetPendingObservation(accessor, 1), null);
  assert.equal(encodeFleetPendingObservation(new Proxy(input, { ownKeys() { touched++; return []; } }), 1), null);
  assert.equal(touched, 0);
});
