import assert from "node:assert/strict";
import { test } from "node:test";
import { exerciseModelBridge } from "../../../scripts/platform-runtime/native-gateway-fixture.ts";

test("first SSE frame arrives before the upstream completes", { timeout: 120_000 }, async () => {
  const result = await exerciseModelBridge({ protocol: "responses", fixtureMode: "pause-after-first-frame" });
  assert.equal(result.firstFrameBeforeRelease, true);
  assert.equal(result.gatewayRequests, 1);
  assert.equal(result.nativeSettlementRows, 1);
  assert.equal(result.platformDebits, 0);
});

for (const protocol of ["messages", "responses", "chat"] as const) {
  test(`${protocol}: native tool cycles, long context, usage, cancellation and failover`, { timeout: 120_000 }, async () => {
    const result = await exerciseModelBridge({ protocol, fixtureMode: "suite" });
    assert.equal(result.platformDebits, 0);
    assert.equal(result.nativeFailovers, 1);
    assert.equal(result.providerNegativeControls, 3);
    assert.equal(result.upstreamAttempts, result.nativeSettlementRows + 1);
  });
}
