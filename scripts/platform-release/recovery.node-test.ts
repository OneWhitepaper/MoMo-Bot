import assert from "node:assert/strict";
import { test } from "node:test";
import { qualifyPlatformRestore } from "./recovery-fixture.ts";

test("a quiesced platform archive preserves older revocations and replays later ones before admission on two fresh restores", { timeout: 120_000 }, async () => {
  const result = await qualifyPlatformRestore();
  assert.equal(result.status, "passed");
  assert.ok(result.tableCount > 20);
  assert.equal(result.cleanupConfirmed, true);
  assert.equal(result.revocationReplay.admissionDuringReplay, "closed");
  assert.equal(result.revocationReplay.failedAdmissionAttempt, "refused_before_listen");
  assert.equal(result.revocationReplay.authority, "signed_fixture_source");
  assert.deepEqual(result.revocationReplay.restores.map(item => [item.applied, item.alreadyApplied, item.memberStatus, item.deviceStatus, item.unaffectedStatus]),
    [[2, 2, 404, 401, 200], [2, 2, 404, 401, 200]]);
  assert.equal(new Set(result.revocationReplay.restores.map(item => item.containerId)).size, 2);
});
