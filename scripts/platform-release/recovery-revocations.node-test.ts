import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { test } from "node:test";
import { validateFixtureRevocations } from "./recovery-revocations.ts";

function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = { publicKey, backupSetId: randomUUID(), archiveSha256: createHash("sha256").update("archive").digest("hex"),
    authorityId: randomUUID(), epoch: randomUUID(), afterWatermark: "9007199254740992", throughWatermark: "9007199254740994" };
  const { publicKey: _publicKey, ...scope } = trust;
  const journal = { kind: "momo-fixture-revocations", version: 1, ...scope,
    events: [
      { kind: "organization_member_removed", watermark: "9007199254740993", auditId: randomUUID(), actorId: randomUUID(),
        organizationId: randomUUID(), userId: randomUUID(), authorizationVersion: 5 },
      { kind: "installation_revoked", watermark: "9007199254740994", auditId: randomUUID(), actorId: randomUUID(), installationId: randomUUID() },
    ] };
  function read(value: unknown = journal, binding = trust, key = privateKey) {
    const payload = Buffer.from(JSON.stringify(value));
    return validateFixtureRevocations(payload, sign(null, payload, key), binding);
  }
  return { trust, privateKey, journal, read };
}

function denied(result: ReturnType<typeof validateFixtureRevocations>, reason: string) {
  assert.deepEqual(result, { status: "operator_required", reason, admission: "closed" });
}

test("a signed complete journal matches a separately bound checkpoint without opening admission", () => {
  const f = fixture();
  const result = f.read();
  assert.equal(result.status, "ready_for_fixture_replay");
  assert.equal(result.admission, "closed");
  assert.deepEqual(result.events, f.journal.events);
});

test("tampered bytes and a different signing key do not establish authority", () => {
  const f = fixture(), payload = Buffer.from(JSON.stringify(f.journal));
  const signature = sign(null, payload, f.privateKey);
  payload[payload.length - 2] ^= 1;
  denied(validateFixtureRevocations(payload, signature, f.trust), "invalid_signature");
  denied(f.read(f.journal, f.trust, generateKeyPairSync("ed25519").privateKey), "invalid_signature");
});

test("authentic journals for another archive, set, authority or epoch are refused", () => {
  const f = fixture();
  for (const key of ["backupSetId", "archiveSha256", "authorityId", "epoch"] as const) {
    const other = key === "archiveSha256" ? "f".repeat(64) : randomUUID();
    denied(f.read({ ...f.journal, [key]: other }), "scope_mismatch");
  }
});

test("a signed earlier head or different backup checkpoint remains fenced", () => {
  const f = fixture();
  denied(f.read({ ...f.journal, throughWatermark: f.journal.events[0].watermark, events: f.journal.events.slice(0, 1) }), "checkpoint_mismatch");
  denied(f.read({ ...f.journal, afterWatermark: "0" }), "checkpoint_mismatch");
});

test("gaps, reordered events, repeated target and repeated audit IDs are refused", () => {
  const f = fixture(), [first, second] = f.journal.events;
  denied(f.read({ ...f.journal, events: [second] }), "incomplete_journal");
  denied(f.read({ ...f.journal, events: [second, first] }), "incomplete_journal");
  denied(f.read({ ...f.journal, events: [first, { ...first, auditId: randomUUID(), watermark: second.watermark }] }), "incomplete_journal");
  denied(f.read({ ...f.journal, events: [first, { ...second, auditId: first.auditId }] }), "incomplete_journal");
});

test("only bounded canonical envelopes and supported revocation records are admitted to the plan", () => {
  const f = fixture();
  const [first, second] = f.journal.events;
  denied(f.read({ ...f.journal, admission: "open" }), "invalid_journal");
  denied(f.read({ ...f.journal, afterWatermark: "00" }), "invalid_journal");
  denied(f.read({ ...f.journal, events: [{ ...first, authorizationVersion: 0 }, second] }), "invalid_journal");
  denied(f.read({ ...f.journal, events: [first, { ...second, kind: "rotate_installation" }] }), "invalid_journal");
  denied(f.read({ ...f.journal, events: [first, { ...second, url: "https://example.test" }] }), "invalid_journal");
  const oversized = Buffer.alloc(65_537);
  denied(validateFixtureRevocations(oversized, sign(null, oversized, f.privateKey), f.trust), "invalid_journal");
  const duplicate = Buffer.from(JSON.stringify(f.journal).replace('"version":1', '"version":2,"version":1'));
  denied(validateFixtureRevocations(duplicate, sign(null, duplicate, f.privateKey), f.trust), "invalid_journal");
});
