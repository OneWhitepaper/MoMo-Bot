import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecoveryAdmission, qualifyCoordinatedRecovery } from "./coordinated-recovery-fixture.ts";

test("closed recovery admission waits for the admitted service operation and rejects new operations", async t => {
  const gate = await createRecoveryAdmission(); t.after(() => gate.close());
  gate.bindRuntime("http://127.0.0.1:1"); gate.bindGateway("http://127.0.0.1:1"); gate.openSource();
  let release!: () => void;
  const held = new Promise<void>(yes => { release = yes; });
  const admitted = gate.platform(() => held);
  let drained = false;
  const frozen = gate.freeze().then(() => { drained = true; });
  await assert.rejects(gate.platform(async () => assert.fail("Must not admit a second operation")), /admission is closed/u);
  assert.equal((await fetch(gate.origin + "/model/v1/chat/completions", { method: "POST" })).status, 503);
  assert.equal(drained, false);
  release(); await admitted; await frozen;
  gate.assertClosed(); assert.equal(drained, true);
});

test("one closed cutover restores both databases, the runtime, private material and the detached Fleet state", { timeout: 240_000 }, async () => {
  const candidate = process.env.MOMO_VERIFY_RECOVERY_CANDIDATE, binary = process.env.MOMO_VERIFY_PRICING_GATEWAY_BINARY;
  const tree = process.env.MOMO_VERIFY_RECOVERY_TREE, entry = process.env.MOMO_VERIFY_RECOVERY_ENTRY;
  const fleetRelease = process.env.MOMO_VERIFY_RECOVERY_FLEET_RELEASE, fleetReleaseSha256 = process.env.MOMO_VERIFY_RECOVERY_FLEET_RELEASE_SHA256;
  assert.ok(candidate && binary && tree && entry && fleetRelease && fleetReleaseSha256, "Explicit frozen runtime, M5 gateway and pinned Fleet release artifacts are required");
  const result = await qualifyCoordinatedRecovery({ candidate, binary, tree, entry, fleetRelease, fleetReleaseSha256 });
  assert.equal(result.status, "passed"); assert.equal(result.cleanupConfirmed, true);
  assert.deepEqual(result.restoredComponents, ["platform_database", "native_database", "runtime_state", "fleet_state", "private_material"]);
  assert.equal(result.privateMaterialReconciled, true);
  assert.equal(result.fleetStateReconciled, true);
  assert.equal(result.fleetHostEffectsExecuted, false);
  const pg = result.pgArchiveIntegrity;
  assert.equal(pg.damaged.bytes, pg.original.bytes);
  assert.notEqual(pg.damaged.sha256, pg.original.sha256);
  assert.equal(pg.damaged.restoreDispatches, 0);
  assert.equal(pg.damaged.destinationTableCount, 0);
  assert.equal(pg.damaged.userStatus, 503);
  assert.equal(pg.damaged.modelStatus, 503);
  assert.equal(pg.damaged.platformAdmission, "denied");
  assert.equal(pg.original.restoreDispatches, 1);
  const evidence = result.backupWitnesses;
  assert.equal(evidence.validation.status, "witnesses_match");
  assert.equal(evidence.validation.admission, "closed");
  assert.deepEqual(evidence.validation.counts, { source: 5, restored: 5 });
  assert.deepEqual(evidence.validation.uncheckedProductionGates, ["compatibility_policy", "pending_operation_inventory", "current_revocation_authority"]);
  assert.deepEqual(evidence.source, evidence.restored);
  assert.ok(evidence.platformMigrationCount > 0);
  assert.deepEqual(evidence.platformMigrationSources, {
    sourceSha256: evidence.source.find(row => row.name === "platform_database")!.binding.migrationReceiptsSha256,
    restoredSha256: evidence.restored.find(row => row.name === "platform_database")!.binding.migrationReceiptsSha256,
  });
  assert.match(evidence.source.find(row => row.name === "platform_database")!.binding.migrationReceiptsSha256!, /^[0-9a-f]{64}$/u);
  for (const key of ["configurationSha256", "usageSha256", "alertsSha256"]) {
    assert.match(String(evidence.source.find(row => row.name === "runtime_state")!.state[key]), /^[0-9a-f]{64}$/u);
  }
  assert.deepEqual(evidence.refusals.map(row => [row.changed, row.validation.reasonCodes]), [
    ["platform_migration_receipt", ["observed_binding_mismatch"]],
    ["workspace_archive", ["archive_mismatch"]],
    ["workspace_configuration", ["state_digest_mismatch"]],
    ["workspace_alerts", ["state_digest_mismatch"]],
  ]);
  for (const row of evidence.refusals) {
    assert.equal(row.validation.status, "operator_required"); assert.equal(row.validation.admission, "closed");
    assert.equal(row.userStatus, 503); assert.equal(row.modelStatus, 503); assert.equal(row.platformAdmission, "denied");
  }
  const revocations = result.revocationReplay;
  assert.ok(revocations, "Coordinated recovery must reconcile post-backup revocations before opening admission");
  assert.equal(revocations.authority.backupSetId, result.setId);
  assert.equal(revocations.authority.archiveSha256, pg.original.sha256);
  assert.equal(BigInt(revocations.authority.throughWatermark) - BigInt(revocations.authority.afterWatermark), 2n);
  assert.deepEqual(revocations.stale, { reason: "checkpoint_mismatch", admission: "closed", userStatus: 503, modelStatus: 503, platformAdmission: "denied", databaseUnchanged: true });
  assert.deepEqual(revocations.first, { applied: 2, alreadyApplied: 0 });
  assert.deepEqual(revocations.repeat, { applied: 0, alreadyApplied: 2 });
  assert.equal(revocations.repeatDatabaseUnchanged, true);
  assert.deepEqual(revocations.restoredAccess, { member: 404, installation: 401, owner: 200, unaffectedInstallation: 200 });
});
