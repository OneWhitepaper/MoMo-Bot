import assert from "node:assert/strict";
import { test } from "node:test";
import type { RuntimeSnapshot, SettingsApplied } from "@momo/platform-contracts";
import { transaction } from "../src/database.ts";
import { setModelAssignment } from "../src/model-access.ts";
import { createRuntimeJobWorker } from "../src/runtime-jobs.ts";
import { createRuntimeSnapshots } from "../src/runtime-snapshots.ts";
import { bindWorkspaceRuntime, replaceWorkspaceEntitlementSource } from "../src/workspace-access.ts";
import { createRuntimeCredentialFixture } from "./runtime-fixture.ts";

const report = (snapshot: RuntimeSnapshot): SettingsApplied => ({ version: 1, snapshotRevision: snapshot.revision, settingsRevision: snapshot.settingsRevision,
  issuedAt: snapshot.issuedAt, receipt: snapshot.applyReceipt, installed: { branding: "default", budget: "off", pricing: "unset" } });

test("snapshot models follow real native key preparation, assignment changes, expiry and runtime rotation", { timeout: 120_000 }, async t => {
  const fixture = await createRuntimeCredentialFixture();
  t.after(() => fixture.close());
  const { pool, gateway, secretKey, subject, workspace, runtimeBinding } = fixture;
  const snapshots = createRuntimeSnapshots({ pool, gateway, secretKey });
  const worker = createRuntimeJobWorker({ pool, gateway, secretKey });
  const initial = await snapshots.issue(runtimeBinding.token);
  assert.equal(initial.models, null);
  assert.equal(initial.accessState, "registered");
  let ready: RuntimeSnapshot = initial;
  for (let count = 0; count < 8 && !ready.models; count++) { await worker.runOnce(); ready = await snapshots.issue(runtimeBinding.token); }
  assert(ready.models);
  assert.match(ready.models.token, /^omb_workspace_/u);
  assert.deepEqual(ready.models.catalog, { anthropic: [], openai: [fixture.native.modelId], openrouter: [] });
  assert(ready.revision > initial.revision);
  assert.equal(ready.settingsRevision, initial.settingsRevision);
  assert.equal(await snapshots.acknowledge(runtimeBinding.token, report(initial)), false);
  assert.equal(await snapshots.acknowledge(runtimeBinding.token, report(ready)), true);
  const identity = await pool.query("SELECT c.status,c.gateway_key_id,b.id FROM momo_model_bearers b JOIN momo_runtime_credentials c ON c.id=b.credential_id WHERE b.binding_id=$1 AND b.revoked_at IS NULL", [subject.bindingId]);
  assert.equal(identity.rows.length, 1);
  assert.equal(identity.rows[0].status, "ready");
  const keys = await gateway.listKeys(fixture.accountId, { limit: 100 });
  assert(keys.items.some(key => key.keyId === identity.rows[0].gateway_key_id));
  const unchanged = await snapshots.issue(runtimeBinding.token);
  assert.equal(unchanged.revision, ready.revision);
  assert.equal(unchanged.models?.token, ready.models.token);
  const atExpiry = createRuntimeSnapshots({ pool, secretKey, clock: () => new Date(unchanged.expiresAt) });
  assert.equal(await atExpiry.acknowledge(runtimeBinding.token, report(unchanged)), false);
  await setModelAssignment(pool, { workspaceId: workspace.id }, { catalog: { anthropic: [], openai: [fixture.native.modelId], openrouter: [] }, credentialQuota: "9000", credentialTtlSeconds: 300 });
  assert.equal(await snapshots.acknowledge(runtimeBinding.token, report(ready)), false);
  const reassigning = await snapshots.issue(runtimeBinding.token);
  assert.equal(reassigning.models, null);
  assert(reassigning.revision > ready.revision);
  ready = reassigning;
  for (let count = 0; count < 8 && !ready.models; count++) {
    await worker.runOnce(); ready = await snapshots.issue(runtimeBinding.token);
    if (ready.models) break;
    if (count === 7) assert.fail("native credential preparation did not complete");
  }
  assert(ready.models);
  assert.notEqual(ready.models.token, unchanged.models?.token);
  await transaction(pool, db => replaceWorkspaceEntitlementSource(db, { workspaceId: workspace.id, sourceKind: "direct_operator",
    previousSourceId: workspace.id, nextSource: null, actor: { kind: "operator", id: "snapshot-model-fixture" }, now: new Date() }));
  const revoked = await snapshots.issue(runtimeBinding.token);
  assert.equal(revoked.models, null);
  assert(!revoked.features.includes("managedModels"));
  assert.equal(await snapshots.acknowledge(runtimeBinding.token, report(ready)), false);
  const rotated = await transaction(pool, db => bindWorkspaceRuntime(db, { kind: "operator", id: "snapshot-model-fixture" }, workspace.id, "https://runtime.example.test"));
  await assert.rejects(snapshots.issue(runtimeBinding.token), { status: 401 });
  assert.equal(await snapshots.acknowledge(rotated.token, report(revoked)), false);
  assert.equal((await snapshots.issue(rotated.token)).bindingId, rotated.bindingId);
});
