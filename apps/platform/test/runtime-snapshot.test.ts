import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import type { RuntimeSnapshot, SettingsApplied, SoftwareFeature } from "@momo/platform-contracts";
import { transaction } from "../src/database.ts";
import { setModelAssignment } from "../src/model-access.ts";
import { replaceDesiredSettings } from "../src/runtime-settings.ts";
import { createRuntimeSnapshots } from "../src/runtime-snapshots.ts";
import { bindWorkspaceRuntime, replaceWorkspaceEntitlementSource, revokeWorkspaceAccess } from "../src/workspace-access.ts";
import { lockWorkspaceAuthority } from "../src/workspace-locks.ts";
import { createFixtureDatabase } from "./fixture.ts";

const operator = { kind: "operator", id: "runtime-snapshot-fixture" } as const;
const report = (snapshot: RuntimeSnapshot, installed: SettingsApplied["installed"] = { branding: "default", budget: "off", pricing: "unset" }): SettingsApplied =>
  ({ version: 1, snapshotRevision: snapshot.revision, settingsRevision: snapshot.settingsRevision, issuedAt: snapshot.issuedAt, receipt: snapshot.applyReceipt, installed });

test("runtime generations and application receipts are fenced by the current durable workspace state", { timeout: 120_000 }, async t => {
  const db = await createFixtureDatabase(t.signal);
  t.after(() => db.close());
  const { pool } = db;
  const origin = "http://127.0.0.1:1";
  const secretKey = randomBytes(32);
  let epoch = Date.now();
  const clock = () => new Date(epoch);
  const snapshots = () => createRuntimeSnapshots({ pool, secretKey, clock });
  const snapshotsA = snapshots();
  const snapshotsB = snapshots();

  async function setup() {
    const id = randomUUID(), organizationId = randomUUID();
    const slug = `rt-${id.slice(0, 20)}`;
    await transaction(pool, async client => {
      await client.query("INSERT INTO momo_organizations(id,name) VALUES ($1,'Snapshot fixture')", [organizationId]);
      await client.query("INSERT INTO momo_workspaces(id,organization_id,name,slug) VALUES ($1,$2,'Snapshot fixture',$3)", [id, organizationId, slug]);
    });
    const { bindingId, token } = await transaction(pool, client => bindWorkspaceRuntime(client, operator, id, origin));
    return { id, organizationId, slug, bindingId, token };
  }
  const replace = (id: string, expected: number, value: unknown) => transaction(pool, client => replaceDesiredSettings(client, id, expected, value, operator));
  const grant = (id: string, features: [SoftwareFeature, number][], replace = false, plan?: string) => transaction(pool, client =>
    replaceWorkspaceEntitlementSource(client, { workspaceId: id, actor: operator, now: clock(), sourceKind: plan ? "software_plan" : "direct_operator",
      previousSourceId: replace ? id : null, nextSource: features.length ? { id: plan ?? id, grants: features.map(([feature, expiry]) => ({ feature, expiresAt: new Date(expiry) })) } : null }));
  const head = async (id: string) => (await pool.query("SELECT revision::text,fingerprint,input_ids FROM momo_runtime_snapshot_heads WHERE workspace_id=$1", [id])).rows[0];
  const observation = async (id: string) => (await pool.query("SELECT * FROM momo_runtime_settings_observations WHERE binding_id=$1", [id])).rows[0];
  const applied = async (id: string) => (await pool.query("SELECT * FROM momo_runtime_applied_settings WHERE binding_id=$1", [id])).rows[0];

  await t.test("an omitted cap reports retention while only an explicit zero reports off", async () => {
    const target = await setup();
    await grant(target.id, [["budgets", epoch + 120_000]]);
    await replace(target.id, 0, { budgets: { monthlyUsd: 5 } });
    const capped = await snapshotsA.issue(target.token);
    assert.equal(await snapshotsA.acknowledge(target.token, report(capped, { branding: "default", budget: "configured", pricing: "unset" })), true);
    await replace(target.id, 1, { budgets: {} });
    const unspecified = await snapshotsA.issue(target.token);
    assert.equal(await snapshotsA.acknowledge(target.token, report(unspecified, { branding: "default", budget: "retained", pricing: "unset" })), true);
    await replace(target.id, 2, { budgets: { monthlyUsd: 0 } });
    const disabled = await snapshotsA.issue(target.token);
    assert.equal(await snapshotsA.acknowledge(target.token, report(disabled, { branding: "default", budget: "retained", pricing: "unset" })), false);
    assert.equal(await snapshotsA.acknowledge(target.token, report(disabled)), true);
  });

  await t.test("concurrent readers retain one generation, distinguish issued and applied, and reconcile an exact retry", async () => {
    const target = await setup(), other = await setup();
    const readings = await Promise.all([snapshotsA.issue(target.token), snapshotsB.issue(target.token)]);
    const [first, next] = readings.sort((a, b) => a.issuedAt - b.issuedAt);
    assert(first.issuedAt < next.issuedAt);
    assert.equal(first.revision, next.revision);
    assert.equal(first.accessState, "registered");
    assert.equal(first.publicOrigin, origin);
    assert.equal(first.workspaceId, target.id);
    assert.equal(first.bindingId, target.bindingId);
    assert.deepEqual(first.features, []);
    assert.equal(first.settingsRevision, 0);
    assert.equal(first.models, null);
    const issued = await observation(target.bindingId);
    assert.equal(Number(issued.last_issued_at_ms), next.issuedAt);
    assert.equal(await applied(target.bindingId), undefined);
    assert.equal(await snapshotsA.acknowledge(other.token, report(first)), false);
    assert.equal(await snapshotsA.acknowledge(target.token, { ...report(first), receipt: report(first).receipt.replace(".", ".A").slice(0, -1) }), false);
    assert.equal(await snapshotsB.acknowledge(target.token, report(first)), true);
    assert.equal(Number((await applied(target.bindingId)).issued_at_ms), first.issuedAt);
    assert.deepEqual(await observation(target.bindingId), issued);
    assert.equal(await snapshotsA.acknowledge(target.token, report(next)), true);
    const committed = await applied(target.bindingId);
    epoch = next.expiresAt + 1;
    assert.equal(await snapshots().acknowledge(target.token, report(next)), true);
    assert.equal(await snapshotsB.acknowledge(target.token, report(first)), false);
    assert.equal(await snapshotsA.acknowledge(target.token, report(next, { branding: "retained", budget: "off", pricing: "unset" })), false);
    assert.deepEqual(await applied(target.bindingId), committed);
    assert.deepEqual(await observation(target.bindingId), issued);
    assert.equal((await pool.query("SELECT status FROM momo_workspaces WHERE id=$1", [target.id])).rows[0].status, "registered");
    const stored = JSON.stringify({ head: await head(target.id), issued, committed });
    assert(!stored.includes(next.applyReceipt));
    assert(!stored.includes(target.token));
  });

  await t.test("versions advance through real source writes with no reads in between", async () => {
    const target = await setup();
    const initial = await snapshotsA.issue(target.token);
    assert.equal((await replace(target.id, 0, {})).revision, 0);
    assert.equal(Number((await head(target.id)).revision), initial.revision);
    const cutoff = epoch + 180_000;
    await grant(target.id, [["branding", cutoff], ["budgets", cutoff], ["pricing", cutoff]]);
    await grant(target.id, [], true);
    await grant(target.id, [["branding", cutoff], ["budgets", cutoff], ["pricing", cutoff]]);
    assert.equal(Number((await head(target.id)).revision), initial.revision + 3);
    await replace(target.id, 0, { brand: { name: "Snapshot fixture" }, budgets: { monthlyUsd: 0 }, billing: { prices: { fixture: { inputPerMillion: 1, outputPerMillion: 2 } } } });
    const sold = await snapshotsB.issue(target.token);
    assert.equal(sold.settingsRevision, 1);
    assert.equal(sold.revision, initial.revision + 4);
    assert.equal(sold.brand?.name, "Snapshot fixture");
    assert.equal(sold.budgets.monthlyUsd, 0);
    assert.equal(sold.billing.prices?.fixture.inputPerMillion, 1);
    assert.equal(await snapshotsA.acknowledge(target.token, report(sold, { branding: "configured", budget: "configured", pricing: "configured" })), false);
    assert.equal(await snapshotsA.acknowledge(target.token, report(sold, { branding: "configured", budget: "off", pricing: "configured" })), true);
    const models = (name: string) => ({ catalog: { anthropic: [], openai: [name], openrouter: [] }, credentialQuota: "500", credentialTtlSeconds: 300 });
    for (const name of ["fixture-a", "fixture-b", "fixture-a"]) await setModelAssignment(pool, { workspaceId: target.id }, models(name));
    const changed = await snapshotsA.issue(target.token);
    assert.equal(changed.revision, sold.revision + 3);
    assert.equal(changed.settingsRevision, 1);
    assert.equal(await snapshotsB.acknowledge(target.token, report(sold, { branding: "configured", budget: "off", pricing: "configured" })), false);
    assert.equal(changed.models, null);
    assert(!JSON.stringify(await head(target.id)).includes("fixture-a"));
  });

  await t.test("overlapping grants use the last expiry, and expiry wins before the first ACK", async () => {
    const target = await setup();
    await replace(target.id, 0, { budgets: { monthlyUsd: 25 } });
    const covered = epoch + 10_000, cutoff = epoch + 30_000;
    await grant(target.id, [["budgets", covered]]);
    await grant(target.id, [["budgets", cutoff]], false, randomUUID());
    const first = await snapshotsA.issue(target.token);
    assert.deepEqual(first.budgets, { monthlyUsd: 25 });
    assert.equal(first.expiresAt, cutoff);
    epoch = covered + 10;
    const second = await snapshotsB.issue(target.token);
    assert.equal(second.revision, first.revision);
    assert.equal(second.expiresAt, cutoff);
    epoch = cutoff;
    assert.equal(await snapshotsA.acknowledge(target.token, report(second, { branding: "default", budget: "configured", pricing: "unset" })), false);
    assert.equal(await applied(target.bindingId), undefined);
    const expired = await snapshotsA.issue(target.token);
    assert.equal(expired.revision, second.revision + 1);
    assert.deepEqual(expired.budgets, {});
    assert.equal(await snapshotsA.acknowledge(target.token, report(expired, { branding: "default", budget: "retained", pricing: "unset" })), true);
  });

  await t.test("expired first application and backwards clock are refused without updating observations", async () => {
    const target = await setup();
    const first = await snapshotsA.issue(target.token);
    const original = await observation(target.bindingId);
    epoch -= 5_001;
    await assert.rejects(snapshotsB.issue(target.token), { status: 503, code: "runtime_snapshot_unavailable" });
    assert.deepEqual(await observation(target.bindingId), original);
    epoch = first.expiresAt;
    assert.equal(await snapshotsA.acknowledge(target.token, report(first)), false);
    assert.equal(await applied(target.bindingId), undefined);
  });

  await t.test("a waiting ACK rechecks the committed writer; runtime rotation and suspension deny old tokens", async () => {
    const target = await setup();
    const first = await snapshotsA.issue(target.token);
    const writer = await pool.connect();
    let pending: Promise<boolean> | undefined;
    try {
      await writer.query("BEGIN");
      assert.equal(await lockWorkspaceAuthority(writer, target.id), target.organizationId);
      await replaceDesiredSettings(writer, target.id, 0, { budgets: { monthlyUsd: 30 } }, operator);
      pending = snapshotsB.acknowledge(target.token, report(first));
      const deadline = Date.now() + 2_000;
      while (!(await pool.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE 'SELECT id FROM momo_organizations%'")).rowCount) {
        if (Date.now() >= deadline) assert.fail("ACK did not wait on the organization writer lock");
        await new Promise<void>(resolve => setTimeout(resolve, 5));
      }
      await writer.query("COMMIT");
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
    assert.equal(await pending, false);
    const rotated = await transaction(pool, client => bindWorkspaceRuntime(client, operator, target.id, origin));
    await assert.rejects(snapshotsA.issue(target.token), { status: 401 });
    assert.equal(await snapshotsB.acknowledge(rotated.token, report(first)), false);
    const next = await snapshotsA.issue(rotated.token);
    assert.equal(next.bindingId, rotated.bindingId);
    assert.equal(next.revision, first.revision + 2);
    await transaction(pool, client => revokeWorkspaceAccess(client, target.id, "suspended"));
    await assert.rejects(snapshotsA.acknowledge(rotated.token, report(next)), { status: 401 });
  });
});
