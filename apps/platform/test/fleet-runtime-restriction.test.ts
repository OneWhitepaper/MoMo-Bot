import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FleetAction } from "@momo/platform-contracts";
import { transaction } from "../src/database.ts";
import { enqueueFleetJob } from "../src/fleet-jobs.ts";
import { resolveModelSubject } from "../src/model-access.ts";
import { synchronizeRuntimeGeneration } from "../src/runtime-generation.ts";
import { bindWorkspaceRuntime, replaceWorkspaceEntitlementSource, resolveRuntimeBinding } from "../src/workspace-access.ts";
import { fixtureAccountWorkspace, startRuntimePlatformFixture, type RuntimePlatformFixture } from "./runtime-fixture.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const numericId = () => String(BigInt(`0x${randomBytes(6).toString("hex")}`) + 1n);
const claimPath = "/api/platform/v1/internal/fleet/claim";

async function scene(f: RuntimePlatformFixture, actor: { userId: string; cookie: string }, name: string, action: FleetAction = "suspend") {
  const workspace = await fixtureAccountWorkspace(f, actor.cookie, name);
  const hostId = randomUUID(), generation = randomUUID();
  const hostToken = `momo_fleet_host_${randomBytes(32).toString("base64url")}`;
  const modelToken = `omb_workspace_${randomBytes(32).toString("base64url")}`;
  const credentialId = randomUUID(), assignmentId = randomUUID(), requestId = randomUUID(), codeId = randomUUID();
  const bound = await transaction(f.pool, async db => {
    const bound = await bindWorkspaceRuntime(db, { kind: "operator", id: actor.userId }, workspace.id, `https://${workspace.slug}.example.test`);
    const now = new Date(Math.floor(Date.now() / 1000) * 1000), expires = new Date(now.getTime() + 3_600_000);
    await replaceWorkspaceEntitlementSource(db, { actor: { kind: "operator", id: actor.userId }, workspaceId: workspace.id,
      sourceKind: "direct_operator", previousSourceId: null, nextSource: { id: workspace.id,
        grants: ["hostedAccess", "managedModels"].map(feature => ({ feature: feature as "hostedAccess" | "managedModels", expiresAt: expires })) }, now });
    await db.query("INSERT INTO momo_workspace_members(workspace_id,user_id,role) VALUES($1,$2,'admin')", [workspace.id, actor.userId]);
    const account = (await db.query("SELECT id FROM momo_billing_accounts WHERE organization_id=$1", [workspace.organizationId])).rows[0].id;
    await db.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES($1,$2)", [account, numericId()]);
    await db.query(`INSERT INTO momo_model_assignments(id,organization_id,workspace_id,catalog,credential_quota,credential_ttl_seconds)
      VALUES($1,$2,$3,'{"anthropic":[],"openai":["fixture-model"],"openrouter":[]}',42,600)`, [assignmentId, workspace.organizationId, workspace.id]);
    await db.query(`INSERT INTO momo_runtime_credentials(id,account_id,organization_id,binding_id,assignment_revision,
      authorization_version,operation_id,gateway_key_id,sealed_key,expires_at,authority_expires_at,status)
      VALUES($1,$2,$3,$4,1,1,$5,$6,'fixture-native-ciphertext',$7,$7,'ready')`,
    [credentialId, account, workspace.organizationId, bound.bindingId, randomUUID(), numericId(), expires]);
    await db.query(`INSERT INTO momo_model_bearers(id,purpose,organization_id,binding_id,token_hash,sealed_value,expires_at,
      authority_expires_at,authorization_version,assignment_id,assignment_revision,credential_id)
      VALUES($1,'workspace_gateway',$2,$3,$4,'fixture-bearer-ciphertext',$5,$5,1,$6,1,$7)`,
    [randomUUID(), workspace.organizationId, bound.bindingId, hash(modelToken), expires, assignmentId, credentialId]);
    await db.query(`INSERT INTO momo_handoff_requests(id,workspace_id,binding_id,binding_version,source_hash,state,challenge,
      code_id,status,user_id,account_session_id,member_version,role,created_at,expires_at)
      VALUES($1,$2,$3,1,$4,$5,$6,$7,'approved',$8,'fixture-session',1,'admin',$9,$10)`,
    [requestId, workspace.id, bound.bindingId, hash(randomUUID()), "s".repeat(32), randomBytes(32).toString("base64url"), codeId, actor.userId, now, new Date(now.getTime() + 60_000)]);
    await db.query(`INSERT INTO momo_handoff_codes(id,request_id,workspace_id,binding_id,binding_version,user_id,
      account_session_id,member_version,role,token_hash,issued_at,expires_at,authority_expires_at)
      VALUES($1,$2,$3,$4,1,$5,'fixture-session',1,'admin',$6,$7,$8,$9)`,
    [codeId, requestId, workspace.id, bound.bindingId, actor.userId, hash(randomUUID()), now, new Date(now.getTime() + 60_000), expires]);
    await db.query(`INSERT INTO momo_workspace_grants(id,code_id,workspace_id,binding_id,binding_version,user_id,
      account_session_id,member_version,role,token_hash,issued_at,expires_at,authority_expires_at)
      VALUES($1,$2,$3,$4,1,$5,'fixture-session',1,'admin',$6,$7,$8,$8)`,
    [randomUUID(), codeId, workspace.id, bound.bindingId, actor.userId, hash(randomUUID()), now, expires]);
    await db.query("UPDATE momo_workspaces SET status=$2 WHERE id=$1", [workspace.id, action === "purge" ? "retained" : "running"]);
    await synchronizeRuntimeGeneration(db, workspace.id);
    await db.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
      VALUES($1,$2,$3,$4,'arm64',$5)`, [hostId, generation, name, `${workspace.slug}.example.test`, hash(hostToken)]);
    await db.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)", [workspace.id, workspace.organizationId, hostId, workspace.slug]);
    return bound;
  });
  const input = { requestId: randomUUID(), hostId, expectedRevision: 1, action, workspaceIds: [workspace.id],
    ...(action === "upgrade" && { release: { version: "0.1.174", sourceCommit: "a".repeat(40), buildId: "fixture-fleet-runtime",
      url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.1.174/momobot-0.1.174-linux-arm64.tar.gz",
      architecture: "arm64", sha256: "b".repeat(64), bytes: 1024, dataSchema: 1, readableSchemas: [1] } }) };
  const job = await enqueueFleetJob(f.pool, actor.userId, input);
  const claimId = randomUUID();
  const claim = async (id = claimId) => {
    const response = await fetch(f.platformOrigin + claimPath, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${hostToken}` },
      body: JSON.stringify({ claimId: id }), signal: AbortSignal.timeout(8_000) });
    return { status: response.status, body: await response.json() };
  };
  return { ...workspace, ...bound, hostId, credentialId, modelToken, claim, job };
}

async function state(f: RuntimePlatformFixture, workspaceId: string) {
  return (await f.pool.query(`SELECT
    (SELECT to_jsonb(w) FROM momo_workspaces w WHERE w.id=$1) AS workspace,
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM momo_runtime_bindings b WHERE b.workspace_id=$1) AS bindings,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.user_id) FROM momo_workspace_members m WHERE m.workspace_id=$1) AS members,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.feature) FROM momo_product_entitlements e WHERE e.workspace_id=$1) AS entitlements,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM momo_handoff_requests r WHERE r.workspace_id=$1) AS requests,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM momo_handoff_codes c WHERE c.workspace_id=$1) AS codes,
    (SELECT jsonb_agg(to_jsonb(g) ORDER BY g.id) FROM momo_workspace_grants g WHERE g.workspace_id=$1) AS grants,
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM momo_model_bearers b JOIN momo_runtime_bindings r ON r.id=b.binding_id WHERE r.workspace_id=$1) AS bearers,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM momo_runtime_credentials c JOIN momo_runtime_bindings r ON r.id=c.binding_id WHERE r.workspace_id=$1) AS credentials,
    (SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id) FROM momo_runtime_jobs j JOIN momo_runtime_credentials c ON c.id=j.credential_id JOIN momo_runtime_bindings r ON r.id=c.binding_id WHERE r.workspace_id=$1) AS revocations,
    (SELECT to_jsonb(h) FROM momo_runtime_snapshot_heads h WHERE h.workspace_id=$1) AS head,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM momo_audit_events a WHERE a.organization_id=(SELECT organization_id FROM momo_workspaces WHERE id=$1)) AS audit`, [workspaceId])).rows[0];
}

test("Fleet restrictive grants commit access revocation before allowing host execution", { timeout: 75_000 }, async t => {
  const f = await startRuntimePlatformFixture({ fleetDispatchEnabled: true });
  t.after(() => f.close());
  t.diagnostic(`owned HTTP fixture evidence ${f.evidenceDirectory}`);
  const actor = await f.login("fleet-runtime-operator@example.test");
  await f.pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [actor.userId]);

  await t.test("suspension cuts off existing authority once while preserving membership, entitlements and measured lifecycle", async () => {
    const a = await scene(f, actor, "Suspend alpha"), b = await scene(f, actor, "Unchanged beta");
    const before = await state(f, a.id), other = await state(f, b.id);
    assert.equal((await resolveRuntimeBinding(f.pool, a.token))?.id, a.bindingId);
    assert.equal((await resolveModelSubject(f.pool, a.modelToken, { kind: "workspace", slug: a.slug })).credentialId, a.credentialId);
    const first = await a.claim();
    assert.equal(first.status, 200);
    assert.equal(first.body.status, "claimed");
    assert.equal(await resolveRuntimeBinding(f.pool, a.token), null);
    await assert.rejects(resolveModelSubject(f.pool, a.modelToken, { kind: "workspace", slug: a.slug }), { code: "invalid_model_bearer" });
    const after = await state(f, a.id);
    assert.deepEqual(after.workspace, before.workspace);
    assert.deepEqual(after.members, before.members);
    assert.deepEqual(after.entitlements, before.entitlements);
    assert.ok(after.bindings[0].revoked_at);
    assert.equal(after.requests[0].status, "revoked");
    for (const key of ["codes", "grants", "bearers"]) assert.ok(after[key][0].revoked_at);
    assert.equal(after.credentials[0].status, "revoking");
    assert.equal(after.revocations.length, 1);
    assert.equal(after.revocations[0].kind, "revoke");
    assert.equal(after.head.revision, before.head.revision + 1);
    assert.deepEqual(await Promise.all([a.claim(), a.claim()]), [first, first]);
    assert.deepEqual(await state(f, a.id), after);
    assert.deepEqual(await state(f, b.id), other);
    assert.equal((await b.claim()).body.status, "claimed");
    await f.recordEvidence({ event: "fleet_suspend_access_revoked_before_grant", replayUnchanged: true, otherWorkspaceUnchanged: true,
      workspaceLifecycle: after.workspace.status, runtimeRevocationJobs: after.revocations.length });
  });

  await t.test("retention and purge retire the old access without claiming OS completion", async () => {
    for (const action of ["retain", "purge"] as const) {
      const a = await scene(f, actor, `Retire ${action}`, action), before = await state(f, a.id);
      assert.equal((await a.claim()).body.status, "claimed");
      const after = await state(f, a.id);
      assert.deepEqual(after.workspace, before.workspace);
      assert.equal(after.members, null);
      assert.ok(after.entitlements.every((item: { revoked_at: string | null }) => item.revoked_at));
      assert.equal(await resolveRuntimeBinding(f.pool, a.token), null);
      assert.equal(after.credentials[0].status, "revoking");
      assert.equal(after.revocations.length, 1);
      await f.recordEvidence({ event: "fleet_deleted_access_revoked_before_grant", action, workspaceLifecycle: after.workspace.status });
    }
  });

  await t.test("a failed revocation transaction grants nothing and retries the same claim after repair", async () => {
    const a = await scene(f, actor, "Atomic refusal"), before = await state(f, a.id);
    await f.pool.query(`CREATE FUNCTION fleet_fixture_refuse_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture revocation failure'; END; $$;
      CREATE TRIGGER fixture_refuse_revocation BEFORE INSERT ON momo_audit_events
      FOR EACH ROW WHEN (NEW.action='workspace_access.suspended') EXECUTE FUNCTION fleet_fixture_refuse_revocation()`);
    try {
      assert.equal((await a.claim()).status, 500);
      assert.deepEqual(await state(f, a.id), before);
      assert.deepEqual((await f.pool.query("SELECT status,phase FROM momo_fleet_jobs WHERE id=$1", [a.job.id])).rows, [{ status: "queued", phase: "queued" }]);
      assert.deepEqual((await f.pool.query("SELECT state FROM momo_fleet_claims WHERE job_id=$1", [a.job.id])).rows, [{ state: "pending" }]);
    } finally { await f.pool.query("DROP TRIGGER fixture_refuse_revocation ON momo_audit_events"); }
    assert.equal((await a.claim()).body.status, "claimed");
    assert.equal(await resolveRuntimeBinding(f.pool, a.token), null);
    await f.recordEvidence({ event: "fleet_revocation_atomic_rollback_and_same_claim_retry" });
  });

  await t.test("reservation expiry during revocation rolls back authority and execution changes", async () => {
    const a = await scene(f, actor, "Expiry during revocation"), before = await state(f, a.id), claimId = randomUUID();
    await f.pool.query(`INSERT INTO momo_fleet_claims(host_id,generation,claim_id,credential_revision,job_id,expires_at)
      SELECT id,generation,$2,credential_revision,$3,clock_timestamp()+interval '1 second' FROM momo_fleet_hosts WHERE id=$1`, [a.hostId, claimId, a.job.id]);
    await f.pool.query(`CREATE FUNCTION fleet_fixture_delay_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(1.25); RETURN NEW; END; $$;
      CREATE TRIGGER fixture_delay_revocation BEFORE INSERT ON momo_audit_events
      FOR EACH ROW WHEN (NEW.action='workspace_access.suspended') EXECUTE FUNCTION fleet_fixture_delay_revocation()`);
    try {
      const denied = await a.claim(claimId);
      assert.deepEqual(denied, { status: 200, body: { status: "blocked", reason: "queue_changed" } });
      assert.deepEqual(await state(f, a.id), before);
      assert.deepEqual((await f.pool.query("SELECT state,rejection,expires_at<=clock_timestamp() AS expired FROM momo_fleet_claims WHERE claim_id=$1", [claimId])).rows,
        [{ state: "rejected", rejection: "queue_changed", expired: true }]);
      assert.deepEqual((await f.pool.query("SELECT status,phase,attempt_count,lease_owner FROM momo_fleet_jobs WHERE id=$1", [a.job.id])).rows,
        [{ status: "queued", phase: "queued", attempt_count: 0, lease_owner: null }]);
      assert.deepEqual(await a.claim(claimId), denied);
    } finally { await f.pool.query("DROP TRIGGER fixture_delay_revocation ON momo_audit_events"); }
    assert.equal((await a.claim()).body.status, "claimed");
    assert.equal(await resolveRuntimeBinding(f.pool, a.token), null);
    await f.recordEvidence({ event: "fleet_expired_during_revocation_rolls_back_before_rejection", rejectedClaimReplayed: true });
  });

  await t.test("binding and retained entitlement locks precede the host lock", async () => {
    for (const action of ["suspend", "retain"] as const) {
      const a = await scene(f, actor, `Tenant locks ${action}`, action), barrier = await f.pool.connect();
      let pending: ReturnType<typeof a.claim> | undefined;
      try {
        await barrier.query("BEGIN");
        const pid = (await barrier.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const fragment = action === "suspend" ? "SELECT id FROM momo_runtime_bindings" : "SELECT id FROM momo_product_entitlement_sources";
        if (action === "suspend") await barrier.query("SELECT id FROM momo_runtime_bindings WHERE id=$1 FOR UPDATE", [a.bindingId]);
        else await barrier.query("SELECT id FROM momo_product_entitlement_sources WHERE workspace_id=$1 FOR UPDATE", [a.id]);
        pending = a.claim();
        void pending.catch(() => {});
        let waiting = false;
        const deadline = Date.now() + 1_000;
        while (Date.now() < deadline) {
          const result = await f.pool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock'
            AND $1::integer=ANY(pg_blocking_pids(pid)) AND strpos(query,$2)>0`, [pid, fragment]);
          if (result.rowCount) { waiting = true; break; }
          await delay(10);
        }
        assert.equal(waiting, true, "Claim did not reach the tenant authority barrier");
        await transaction(f.pool, db => db.query("SELECT id FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE NOWAIT", [a.hostId]));
        await barrier.query("ROLLBACK");
        assert.equal((await pending).body.status, "claimed");
        await f.recordEvidence({ event: "fleet_tenant_authority_locked_before_host", action });
      } finally {
        try { await barrier.query("ROLLBACK"); } finally { barrier.release(); await pending?.catch(() => {}); }
      }
    }
  });

  await t.test("nonrestrictive upgrades and rejected operators leave existing authority intact", async () => {
    const upgrade = await scene(f, actor, "Upgrade keeps authority", "upgrade"), before = await state(f, upgrade.id);
    assert.equal((await upgrade.claim()).body.status, "claimed");
    assert.deepEqual(await state(f, upgrade.id), before);
    const denied = await scene(f, actor, "Revoked operator"), deniedBefore = await state(f, denied.id);
    await f.pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [actor.userId]);
    assert.equal((await denied.claim()).body.reason, "operator_required");
    assert.deepEqual(await state(f, denied.id), deniedBefore);
    assert.equal((await resolveRuntimeBinding(f.pool, denied.token))?.id, denied.bindingId);
    await f.recordEvidence({ event: "fleet_nonrestrictive_and_rejected_grants_preserve_authority" });
  });
});
