import assert from "node:assert/strict";
import { test } from "node:test";
import { exerciseCredentialRecovery } from "./runtime-fixture.ts";

for (const failAfter of ["create-response", "create-commit", "deliver", "persist-ciphertext", "acknowledge", "acknowledge-commit", "expired-delivery"] as const) {
  test(`runtime credential recovers ${failAfter} with one stable operation`, { timeout: 120_000 }, async () => {
    const phases: string[] = [];
    const result = await exerciseCredentialRecovery({ failAfter, phases });
    assert.equal(result.status, "ready");
    assert.equal(result.nativeKeys, failAfter === "expired-delivery" ? 2 : 1);
    assert.equal(result.activeKeys, 1);
    assert.deepEqual([...new Set(phases)], ["create-or-reconcile", "deliver", "persist-ciphertext", "acknowledge", "ready"]);
    assert.ok(result.encrypted && result.deliveryAcknowledged);
  });
}
