import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { PoolClient } from "pg";
import { transaction } from "../src/database.ts";
import { PlatformError } from "../src/errors.ts";
import { resolveModelSubject, setModelAssignment } from "../src/model-access.ts";
import { activeWorkspaceFeatures, databaseTime, hashWorkspaceSecret, replaceWorkspaceEntitlementSource, resolveRuntimeBinding, revokeWorkspaceAccess, setWorkspaceMember, workspaceRoleFor } from "../src/workspace-access.ts";
import { lockModelAssignments, lockWorkspaceAuthority, lockWorkspaceEntitlements } from "../src/workspace-locks.ts";
import { fixtureAccountWorkspace, fixtureHandoffReview, fixtureHandoffStart, fixtureJson, launchFixtureHostedRuntime, requestFixtureHandoff, startRuntimePlatformFixture, workspaceOperator } from "./runtime-fixture.ts";
import type { RuntimePlatformFixture } from "./runtime-fixture.ts";

const actor = { kind: "operator", id: "fixture-operator" } as const;
const assignment = { catalog: { anthropic: [], openai: ["fixture-model"], openrouter: [] }, credentialQuota: "42", credentialTtlSeconds: 600 };
function barrier<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const accessError = (code: string) => (error: unknown) => error instanceof PlatformError && error.code === code;

test("workspace membership is explicit, scoped and removed atomically with the organization grant", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    assert.deepEqual([...await activeWorkspaceFeatures(fixture.pool, randomUUID(), new Date())], []);
    const owner = await fixture.login("workspace-owner@example.test");
    const member = await fixture.login("workspace-member@example.test");
    const outsider = await fixture.login("workspace-outsider@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, owner.cookie);
    const other = await fixtureAccountWorkspace(fixture, outsider.cookie);
    const enrollment = () => fixture.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [workspace.organizationId, member.userId]);
    await enrollment();
    const change = (userId: string, by: string, target = workspace.id) => transaction(fixture.pool, db => setWorkspaceMember(db, { kind: "user", userId: by }, target, userId, "member"));
    assert.equal(await workspaceRoleFor(fixture.pool, owner.userId, workspace.id), null);
    assert.equal(await workspaceRoleFor(fixture.pool, member.userId, workspace.id), null);
    await assert.rejects(change(member.userId, member.userId), accessError("permission_denied"));
    await assert.rejects(change(owner.userId, outsider.userId), accessError("organization_not_found"));
    await assert.rejects(change(member.userId, owner.userId, other.id), accessError("organization_not_found"));
    await assert.rejects(change(outsider.userId, owner.userId), accessError("organization_not_found"));
    await change(member.userId, owner.userId);
    assert.equal(await workspaceRoleFor(fixture.pool, member.userId, workspace.id), "member");
    assert.equal(await workspaceRoleFor(fixture.pool, member.userId, other.id), null);
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    const overwrite = join(operator.home, "runtime-token");
    await assert.rejects(operator.run("bind", workspace.id, "--origin", "https://wrong.example.test", "--token-file", overwrite), { code: 1 });
    assert.equal((await resolveRuntimeBinding(fixture.pool, runtime.token))?.id, runtime.bindingId);
    await assert.rejects(operator.run("bind", workspace.id, "--origin", `${runtime.origin}/x`, "--token-file", join(operator.home, "new-token")), { code: 1 });
    await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
    await runtime.markRunning();
    const start = await requestFixtureHandoff(fixture, workspace.id);
    const { reviewProof } = await fixtureHandoffReview(fixture, start.endpoint, member.cookie);
    const approval = await fixture.request(`${start.endpoint}/complete`, fixtureJson({ reviewProof }, { cookie: member.cookie }));
    assert.equal(approval.status, 200);
    const code = new URL((await approval.json()).callback).searchParams.get("code") ?? "";
    const consumed = await start.consume(code);
    assert.equal(consumed.status, 200);
    const { grant } = await consumed.json();
    const result = await fixture.request(`/api/platform/v1/organizations/${workspace.organizationId}/members/${member.userId}`, { method: "DELETE", headers: { cookie: owner.cookie } });
    assert.equal(result.status, 204);
    assert.equal(await workspaceRoleFor(fixture.pool, member.userId, workspace.id), null);
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_workspace_members WHERE workspace_id=$1 AND user_id=$2", [workspace.id, member.userId])).rowCount, 0);
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_workspace_grants WHERE token_hash=$1 AND revoked_at IS NOT NULL", [hashWorkspaceSecret(grant)])).rowCount, 1);
    await enrollment();
    await change(member.userId, owner.userId);
    assert.equal((await fixture.request("/api/handoff/check", fixtureJson({ workspace: workspace.id, grant }))).status, 401);
    assert.equal((await resolveRuntimeBinding(fixture.pool, runtime.token))?.status, "running");
    const audit = await fixture.pool.query("SELECT action FROM momo_audit_events WHERE operator_id IS NOT NULL ORDER BY action");
    assert.deepEqual(audit.rows.map(row => row.action), ["workspace_entitlement.set", "workspace_runtime.bound"]);
    await fixture.recordEvidence({ event: "workspace_member_and_operator_boundaries_verified" });
  } finally { try { await runtime?.close(); } finally { try { await operator.close(); } finally { await fixture.close(); } } }
});

async function seedModelRows(db: PoolClient, target: { workspaceId: string; organizationId: string; bindingId: string }, input: { cutoff: Date; nativeState: "pending" | "ready"; gatewayKeyId?: string }) {
  const wallet = (await db.query<{ id: string }>("SELECT id FROM momo_billing_accounts WHERE organization_id = $1", [target.organizationId])).rows[0].id;
  const assignmentId = (await db.query<{ id: string }>("SELECT id FROM momo_model_assignments WHERE workspace_id = $1", [target.workspaceId])).rows[0].id;
  const credentialId = randomUUID(), bearerId = randomUUID(), token = `omb_workspace_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + 1_800_000);
  await db.query(`INSERT INTO momo_runtime_credentials(id,account_id,organization_id,binding_id,assignment_revision,authorization_version,
      operation_id,gateway_key_id,sealed_key,expires_at,authority_expires_at,status)
    VALUES($1,$2,$3,$4,1,1,$5,CASE WHEN $8='ready' THEN $9::text END,CASE WHEN $8='ready' THEN 'fixture-native-ciphertext' END,$6,$7,$8)`,
    [credentialId, wallet, target.organizationId, target.bindingId, randomUUID(), expiresAt, input.cutoff, input.nativeState, input.gatewayKeyId ?? "818"]);
  await db.query(`INSERT INTO momo_model_bearers(id,purpose,organization_id,binding_id,token_hash,sealed_value,expires_at,authority_expires_at,
      authorization_version,assignment_id,assignment_revision,credential_id)
    VALUES($1,'workspace_gateway',$2,$3,$4,'fixture-bearer-ciphertext',$5,$6,1,$7,1,$8)`,
    [bearerId, target.organizationId, target.bindingId, hashWorkspaceSecret(token), expiresAt, input.cutoff, assignmentId, credentialId]);
  return { wallet, credentialId, bearerId, token, expiresAt };
}

async function cutoffFor(fixture: RuntimePlatformFixture, rows: { credentialId: string; bearerId: string }) {
  return (await fixture.pool.query<{ native: Date; bearer: Date; expires_at: Date; bearer_expiry: Date; status: string; revoked_at: Date | null }>(`SELECT
    c.authority_expires_at AS native, b.authority_expires_at AS bearer, c.expires_at, b.expires_at AS bearer_expiry, c.status, b.revoked_at
    FROM momo_runtime_credentials c CROSS JOIN momo_model_bearers b WHERE c.id=$1 AND b.id=$2`, [rows.credentialId, rows.bearerId])).rows[0];
}

test("source union preserves overlap and immutable credential expiry, then fails closed through a gap before the worker", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    const account = await fixture.login("sources@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, account.cookie);
    const other = await fixtureAccountWorkspace(fixture, account.cookie, "Isolated other workspace");
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    await fixture.pool.query("UPDATE momo_workspaces SET status='provisioning' WHERE id=$1", [workspace.id]);
    await setModelAssignment(fixture.pool, { workspaceId: workspace.id }, assignment);
    const far = new Date(Date.now() + 3_600_000), direct = new Date(Date.now() + 60_000), softwareId = randomUUID(), replacement = randomUUID(), final = randomUUID();
    const replace = (previousSourceId: string | null, sourceId: string | null, expiry: Date, workspaceId = workspace.id) => transaction(fixture.pool, async db => replaceWorkspaceEntitlementSource(db, {
      workspaceId, sourceKind: "software_plan", previousSourceId, nextSource: sourceId ? { id: sourceId, grants: [{ feature: "managedModels", expiresAt: expiry }, { feature: "hostedAccess", expiresAt: expiry }] } : null,
      actor, now: await databaseTime(db),
    }));
    await operator.run("grant", workspace.id, "--features", "managedModels,hostedAccess", "--expires-at", direct.toISOString());
    await replace(null, softwareId, far);
    await assert.rejects(replace(softwareId, null, far, other.id), accessError("entitlement_source_conflict"));
    await assert.rejects(replace(null, softwareId, far, other.id), accessError("entitlement_source_conflict"));
    const rows = await transaction(fixture.pool, db => seedModelRows(db, { workspaceId: workspace.id, organizationId: workspace.organizationId, bindingId: runtime!.bindingId }, { cutoff: far, nativeState: "ready" }));
    await fixture.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES($1,'981')", [rows.wallet]);
    const subject = () => resolveModelSubject(fixture.pool, rows.token, { kind: "workspace", slug: workspace.slug });
    await assert.rejects(subject(), accessError("invalid_model_bearer"));
    await runtime.markRunning();
    assert.equal((await subject()).credentialId, rows.credentialId);
    await operator.run("revoke", workspace.id);
    await replace(softwareId, replacement, far);
    const kept = await cutoffFor(fixture, rows);
    assert.equal(kept.native.getTime(), far.getTime());
    assert.equal(kept.bearer.getTime(), far.getTime());
    assert.equal(kept.revoked_at, null);
    assert.equal((await activeWorkspaceFeatures(fixture.pool, workspace.id, new Date())).get("managedModels")?.getTime(), far.getTime());
    await assert.rejects(replace(null, softwareId, far), accessError("entitlement_source_conflict"));
    const near = new Date(Date.now() + 2_000);
    await replace(replacement, final, near);
    const shortened = await cutoffFor(fixture, rows);
    assert.equal(shortened.native.getTime(), near.getTime());
    assert.equal(shortened.bearer.getTime(), near.getTime());
    assert.equal(shortened.expires_at.getTime(), rows.expiresAt.getTime());
    assert.equal(shortened.bearer_expiry.getTime(), rows.expiresAt.getTime());
    assert.equal((await subject()).credentialId, rows.credentialId);
    assert.equal((await activeWorkspaceFeatures(fixture.pool, workspace.id, near)).has("hostedAccess"), false);
    await delay(Math.max(0, near.getTime() - Date.now() + 50));
    await replace(final, randomUUID(), far);
    await assert.rejects(subject(), accessError("invalid_model_bearer"));
    const stayed = await cutoffFor(fixture, rows);
    assert.equal(stayed.native.getTime(), near.getTime());
    assert.equal(stayed.status, "ready");
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_runtime_jobs WHERE credential_id=$1", [rows.credentialId])).rowCount, 0);
    const currentId = (await fixture.pool.query<{ id: string }>("SELECT id FROM momo_product_entitlement_sources WHERE workspace_id=$1 AND kind='software_plan' AND revoked_at IS NULL", [workspace.id])).rows[0].id;
    await replace(currentId, null, far);
    const lost = await cutoffFor(fixture, rows);
    assert.equal(lost.status, "revoking");
    assert.ok(lost.revoked_at);
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_runtime_jobs WHERE credential_id=$1 AND kind='revoke'", [rows.credentialId])).rowCount, 1);
    assert.equal((await fixture.pool.query("SELECT status FROM momo_workspaces WHERE id=$1", [workspace.id])).rows[0].status, "running");
    await fixture.recordEvidence({ event: "overlapping_sources_and_non_resurrecting_model_cutoff_verified" });
  } finally { try { await runtime?.close(); } finally { try { await operator.close(); } finally { await fixture.close(); } } }
});

test("separate model completion and entitlement mutation serialize on tenant locks in both orders", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    const account = await fixture.login("barrier@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, account.cookie);
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    const sourceId = randomUUID(), nextId = randomUUID(), cutoff = new Date(Date.now() + 3_600_000), shorter = new Date(Date.now() + 600_000);
    const change = async (db: PoolClient, previousSourceId: string | null, id: string | null, expiresAt = cutoff) => replaceWorkspaceEntitlementSource(db, {
      workspaceId: workspace.id, sourceKind: "software_plan", previousSourceId, nextSource: id ? { id, grants: [{ feature: "managedModels", expiresAt }] } : null,
      actor, now: await databaseTime(db),
    });
    await transaction(fixture.pool, db => change(db, null, sourceId));
    await setModelAssignment(fixture.pool, { workspaceId: workspace.id }, assignment);
    const rows = await transaction(fixture.pool, db => seedModelRows(db, { workspaceId: workspace.id, organizationId: workspace.organizationId, bindingId: runtime!.bindingId }, { cutoff, nativeState: "pending" }));
    const acquireCompletionLocks = async (db: PoolClient) => {
      assert.equal(await lockWorkspaceAuthority(db, workspace.id), workspace.organizationId);
      await lockModelAssignments(db, workspace.organizationId, workspace.id);
      await lockWorkspaceEntitlements(db, workspace.id);
    };
    async function demonstrateBarrier(first: (db: PoolClient) => Promise<void>, second: (db: PoolClient) => Promise<void>) {
      const held = barrier<void>();
      const release = barrier<void>();
      const waiter = barrier<number>();
      const lead = transaction(fixture.pool, async db => {
        await db.query("SET LOCAL lock_timeout = '4s'");
        await first(db);
        held.resolve();
        await release.promise;
      });
      const follow = transaction(fixture.pool, async db => {
        await held.promise;
        await db.query("SET LOCAL lock_timeout = '4s'");
        waiter.resolve((await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid);
        await second(db);
      });
      try {
        const observedPid = await Promise.race([waiter.promise, delay(2_000).then(() => { throw new Error("Second writer did not reach barrier."); })]);
        const until = Date.now() + 2_000;
        let waiting = false;
        while (Date.now() < until) {
          waiting = (await fixture.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event_type='Lock' AND query LIKE '%momo_organizations%'", [observedPid])).rowCount === 1;
          if (waiting) break;
          await delay(15);
        }
        assert.ok(waiting, "independent backend waited at the organization row before descendant locks");
      } finally {
        release.resolve();
        await Promise.allSettled([lead, follow]);
      }
      await Promise.all([lead, follow]);
    }
    await demonstrateBarrier(async db => {
      await acquireCompletionLocks(db);
      assert.equal((await activeWorkspaceFeatures(db, workspace.id, await databaseTime(db))).get("managedModels")?.getTime(), cutoff.getTime());
      await db.query("SELECT id FROM momo_model_bearers WHERE id=$1 FOR UPDATE", [rows.bearerId]);
      await db.query("SELECT id FROM momo_runtime_credentials WHERE id=$1 FOR UPDATE", [rows.credentialId]);
      await db.query("UPDATE momo_runtime_credentials SET status='ready',gateway_key_id='819',sealed_key='fixture-completion-ciphertext' WHERE id=$1", [rows.credentialId]);
    }, db => change(db, sourceId, nextId, shorter));
    assert.equal((await cutoffFor(fixture, rows)).native.getTime(), shorter.getTime());
    await demonstrateBarrier(db => change(db, nextId, null), async db => {
      await acquireCompletionLocks(db);
      assert.equal((await activeWorkspaceFeatures(db, workspace.id, await databaseTime(db))).has("managedModels"), false);
      const row = (await db.query("SELECT status FROM momo_runtime_credentials WHERE id=$1", [rows.credentialId])).rows[0];
      assert.equal(row.status, "revoking");
    });
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_runtime_jobs WHERE credential_id=$1 AND kind='revoke'", [rows.credentialId])).rowCount, 1);
    await transaction(fixture.pool, db => revokeWorkspaceAccess(db, workspace.id, "deleted"));
    assert.equal(await resolveRuntimeBinding(fixture.pool, runtime.token), null);
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_runtime_jobs WHERE credential_id=$1 AND kind='revoke'", [rows.credentialId])).rowCount, 1);
    await fixture.recordEvidence({ event: "two_order_postgresql_lock_barrier_verified" });
  } finally { try { await runtime?.close(); } finally { try { await operator.close(); } finally { await fixture.close(); } } }
});


test("a replacement binding admits neither hosted access nor model use until its own readiness", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  let replacement: typeof runtime;
  try {
    const account = await fixture.login("replace-runtime@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, account.cookie);
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    const cutoff = new Date(Date.now() + 3_600_000);
    await operator.run("member", workspace.id, "--user", account.userId, "--role", "member");
    await operator.run("grant", workspace.id, "--features", "hostedAccess,managedModels", "--expires-at", cutoff.toISOString());
    await setModelAssignment(fixture.pool, { workspaceId: workspace.id }, assignment);
    const seed = (bindingId: string, gatewayKeyId: string) => transaction(fixture.pool, db => seedModelRows(db, { workspaceId: workspace.id, organizationId: workspace.organizationId, bindingId }, { cutoff, nativeState: "ready", gatewayKeyId }));
    const old = await seed(runtime.bindingId, "818");
    await fixture.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES($1,'982')", [old.wallet]);
    const resolve = (token: string) => resolveModelSubject(fixture.pool, token, { kind: "workspace", slug: workspace.slug });
    await runtime.markRunning();
    assert.equal((await resolve(old.token)).credentialId, old.credentialId);
    const flow = await requestFixtureHandoff(fixture, workspace.id);
    const { reviewProof } = await fixtureHandoffReview(fixture, flow.endpoint, account.cookie);
    const decision = await fixture.request(`${flow.endpoint}/complete`, fixtureJson({ reviewProof }, { cookie: account.cookie }));
    assert.equal(decision.status, 200);
    const code = new URL((await decision.json()).callback).searchParams.get("code")!;
    replacement = await launchFixtureHostedRuntime(fixture, workspace, operator, "replacement");
    assert.notEqual(replacement.bindingId, runtime.bindingId);
    assert.equal((await fixture.request(fixtureHandoffStart(fixture, workspace.id).path)).status, 410);
    assert.equal((await resolveRuntimeBinding(fixture.pool, replacement.token))?.status, "provisioning");
    assert.equal(await resolveRuntimeBinding(fixture.pool, runtime.token), null);
    assert.equal((await flow.consume(code)).status, 401);
    const revoked = (await fixture.pool.query("SELECT revoked_at IS NOT NULL AS revoked, consumed_at IS NULL AS unconsumed FROM momo_handoff_codes WHERE request_id = $1", [flow.requestId])).rows[0];
    assert.deepEqual(revoked, { revoked: true, unconsumed: true });
    await assert.rejects(resolve(old.token), accessError("invalid_model_bearer"));
    const oldModel = await cutoffFor(fixture, old);
    assert.equal(oldModel.status, "revoking");
    assert.ok(oldModel.revoked_at);
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_runtime_jobs WHERE credential_id=$1 AND kind='revoke'", [old.credentialId])).rowCount, 1);
    const next = await seed(replacement.bindingId, "819");
    await assert.rejects(resolve(next.token), accessError("invalid_model_bearer"));
    await replacement.markRunning();
    await requestFixtureHandoff(fixture, workspace.id);
    assert.equal((await resolve(next.token)).credentialId, next.credentialId);
    assert.equal((await flow.consume(code)).status, 401);
    await fixture.recordEvidence({ event: "replacement_runtime_readiness_new_handoff_new_model_and_unconsumed_old_code_verified" });
  } finally { try { await replacement?.close(); } finally { try { await runtime?.close(); } finally { try { await operator.close(); } finally { await fixture.close(); } } } }
});
