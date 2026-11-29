import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool, PoolClient } from "pg";
import { createFleetCommandIdentity } from "../../../server/fleet-journal.ts";
import { transaction } from "../src/database.ts";
import { enqueueFleetJob } from "../src/fleet-jobs.ts";
import { createFixtureDatabase } from "./fixture.ts";

async function scene(pool: Pool, name: string) {
  const host = { id: randomUUID(), generation: randomUUID(), credentialRevision: 1 };
  const actor = `fixture-${randomUUID()}`;
  const organizationId = randomUUID();
  const workspaceId = randomUUID();
  const slug = `${name}-room`;
  await transaction(pool, async db => {
    await db.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())', [actor, `${actor}@example.test`]);
    await db.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [actor]);
    await db.query("INSERT INTO momo_organizations(id,name) VALUES($1,$2)", [organizationId, name]);
    await db.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,$3,$3,'running')", [workspaceId, organizationId, slug]);
    await db.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
      VALUES($1,$2,$3,$4,'x64',$5)`, [host.id, host.generation, name, `${name}.example.test`, createHash("sha256").update(randomUUID()).digest("hex")]);
    await db.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)", [workspaceId, organizationId, host.id, slug]);
  });
  const enqueue = ({ sourceOperationId, expectedRevision = 1 }: { sourceOperationId?: string; expectedRevision?: number } = {}) => enqueueFleetJob(pool, actor, {
    requestId: randomUUID(), hostId: host.id, expectedRevision, workspaceIds: [workspaceId],
    ...(sourceOperationId ? { action: "recover", sourceOperationId } : { action: "suspend" }),
  });
  return { host, actor, organizationId, workspaceId, enqueue };
}

type Scene = Awaited<ReturnType<typeof scene>>;

function expectedCommand(grant: { jobId: string; generation: string; input: { hostId: string; workspaceIds: string[]; expectedRevision: number; action: string } }) {
  const { hostId, workspaceIds, expectedRevision, action } = grant.input;
  return createFleetCommandIdentity({ version: 1, kind: "remote", operationId: grant.jobId, generation: grant.generation, hostId,
    workspaceIds, expectedRevision, action }).inputSha256;
}

async function snapshot(pool: Pool, host: Scene["host"]) {
  const { rows: [state] } = await pool.query<Record<string, unknown>>(`SELECT
    (SELECT jsonb_agg(to_jsonb(j) ORDER BY j.created_at,j.id) FROM momo_fleet_jobs j WHERE j.host_id=h.id) AS jobs,
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.job_id) FROM momo_fleet_outbox o JOIN momo_fleet_jobs j ON j.id=o.job_id WHERE j.host_id=h.id) AS outbox,
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY w.id) FROM momo_workspaces w JOIN momo_fleet_assignments a ON a.workspace_id=w.id WHERE a.host_id=h.id) AS workspaces,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.sequence) FROM momo_fleet_events e WHERE e.host_id=h.id) AS events,
    h.recovery_job_id
    FROM momo_fleet_hosts h WHERE h.id=$1`, [host.id]);
  return state;
}

async function markRunning(pool: Pool, jobId: string, workspaceId: string, leaseSeconds: number) {
  await pool.query(`UPDATE momo_fleet_jobs SET status='running',phase='test_checkpoint',current_workspace_id=$2,
    checkpoint='{"fixture":"paused"}',attempt_count=1,lease_owner=$3,
    lease_expires_at=clock_timestamp()+make_interval(secs => $4::integer)
    WHERE id=$1`, [jobId, workspaceId, randomUUID(), leaseSeconds]);
}

async function waitForBlockingQuery(pool: Pool, blocker: number, fragment: string) {
  const deadline = Date.now() + 4_000;
  do {
    const query = await pool.query(`SELECT 1 FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock' AND $1::integer=ANY(pg_blocking_pids(pid))
      AND strpos(query,$2)>0`, [blocker, fragment]);
    if (query.rowCount) return;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail(`Fleet review did not reach the ${fragment} lock.`);
}

async function lockedQueueReview<T>(pool: Pool, lock: (db: PoolClient) => Promise<unknown>, review: () => Promise<T>,
  afterWait: (db: PoolClient, pid: number) => Promise<unknown>): Promise<T> {
  let pending: Promise<T> | undefined;
  try {
    await transaction(pool, async db => {
      await db.query("SET LOCAL lock_timeout='3s'");
      const { rows: [{ pid }] } = await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await lock(db);
      pending = review();
      void pending.catch(() => {});
      await afterWait(db, pid);
    });
  } catch (err) {
    await Promise.allSettled(pending ? [pending] : []);
    throw err;
  }
  assert.ok(pending);
  return pending;
}

test("Fleet queue admission is detached from host execution", { timeout: 60_000 }, async t => {
  const f = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  t.diagnostic(`owned PostgreSQL fixture ${f.containerId}`);
  t.after(() => f.close());
  const { pool } = f;
  const { reviewFleetQueue } = await import("../src/fleet-dispatch.ts");

  await t.test("isolates host queues and observes only a due, unchanged registration", async () => {
    const a = await scene(pool, "isolated-a"), b = await scene(pool, "isolated-b");
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "empty" });
    const first = await a.enqueue(), second = await a.enqueue(), remote = await b.enqueue();
    await pool.query("UPDATE momo_fleet_outbox SET available_at='infinity' WHERE job_id=$1", [first.id]);
    await pool.query("UPDATE momo_fleet_hosts SET last_seen_at=clock_timestamp() WHERE id=$1", [b.host.id]);
    const baseline = await snapshot(pool, a.host), remoteBaseline = await snapshot(pool, b.host);
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "preflight_passed", jobId: second.id });
    assert.deepEqual(await reviewFleetQueue(pool, b.host), { status: "preflight_passed", jobId: remote.id });
    assert.deepEqual(await reviewFleetQueue(pool, { ...a.host, id: randomUUID() }), { status: "blocked", reason: "identity_conflict" });
    assert.deepEqual(await snapshot(pool, a.host), baseline);
    assert.deepEqual(await snapshot(pool, b.host), remoteBaseline);
  });

  await t.test("refuses a revoked operator even when revocation commits while eligibility is waiting", async () => {
    const a = await scene(pool, "operator-revoked");
    await a.enqueue();
    const baseline = await snapshot(pool, a.host);
    const revoke = (db: PoolClient) => db.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [a.actor]);
    assert.deepEqual(await lockedQueueReview(pool, revoke, () => reviewFleetQueue(pool, a.host),
      (_db, pid) => waitForBlockingQuery(pool, pid, "momo_platform_operators")), { status: "blocked", reason: "operator_required" });
    assert.deepEqual(await snapshot(pool, a.host), baseline);
  });

  await t.test("rechecks lifecycle and permits tenant-first changes while waiting for the organization lock", async () => {
    const a = await scene(pool, "lifecycle-late");
    await a.enqueue();
    const baseline = await snapshot(pool, a.host);
    const lockOrg = (db: PoolClient) => db.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [a.organizationId]);
    const result = await lockedQueueReview(pool, lockOrg, () => reviewFleetQueue(pool, a.host), async (db, pid) => {
      await waitForBlockingQuery(pool, pid, "momo_organizations");
      await db.query("UPDATE momo_workspaces SET status='suspended' WHERE id=$1", [a.workspaceId]);
      await db.query("SELECT id FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE", [a.host.id]);
    });
    assert.deepEqual(result, { status: "blocked", reason: "fleet_lifecycle_conflict" });
    const after = await snapshot(pool, a.host);
    assert.deepEqual(after.jobs, baseline.jobs);
    assert.deepEqual(after.outbox, baseline.outbox);
    assert.deepEqual(after.workspaces, [assertWorkspaceStatus(baseline.workspaces, "suspended")]);
  });

  await t.test("rejects incomplete host identity and changed registry without consuming the queue", async () => {
    const a = await scene(pool, "host-conflict");
    await a.enqueue();
    const baseline = await snapshot(pool, a.host);
    assert.deepEqual(await reviewFleetQueue(pool, { ...a.host, generation: randomUUID() }), { status: "blocked", reason: "identity_conflict" });
    assert.deepEqual(await reviewFleetQueue(pool, { ...a.host, id: "invalid" }), { status: "blocked", reason: "identity_conflict" });
    const result = await lockedQueueReview(pool,
      db => db.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [a.organizationId]),
      () => reviewFleetQueue(pool, a.host), async (db, pid) => {
        await waitForBlockingQuery(pool, pid, "momo_organizations");
        await db.query("UPDATE momo_fleet_hosts SET credential_revision=2 WHERE id=$1", [a.host.id]);
      });
    assert.deepEqual(result, { status: "blocked", reason: "identity_conflict" });
    await pool.query("UPDATE momo_fleet_hosts SET registry_revision=2 WHERE id=$1", [a.host.id]);
    const renewed = { ...a.host, credentialRevision: 2 };
    assert.deepEqual(await reviewFleetQueue(pool, renewed), { status: "blocked", reason: "fleet_revision_conflict" });
    await pool.query("UPDATE momo_fleet_hosts SET revoked_at=clock_timestamp() WHERE id=$1", [a.host.id]);
    assert.deepEqual(await reviewFleetQueue(pool, renewed), { status: "blocked", reason: "identity_conflict" });
    assert.deepEqual(await snapshot(pool, a.host), baseline);
  });

  await t.test("rejects a replaced queue head without examining its replacement under the wrong lock set", async () => {
    const a = await scene(pool, "rescheduled");
    const first = await a.enqueue(), second = await a.enqueue();
    const baseline = await snapshot(pool, a.host);
    const result = await lockedQueueReview(pool,
      db => db.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [a.organizationId]),
      () => reviewFleetQueue(pool, a.host), async (db, pid) => {
        await waitForBlockingQuery(pool, pid, "momo_organizations");
        await db.query("SELECT id FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE", [a.host.id]);
        await db.query("UPDATE momo_fleet_outbox SET available_at='infinity' WHERE job_id=$1", [first.id]);
      });
    assert.deepEqual(result, { status: "blocked", reason: "queue_changed" });
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "preflight_passed", jobId: second.id });
    assert.deepEqual((await snapshot(pool, a.host)).jobs, baseline.jobs);
  });

  await t.test("keeps the active slot on lease expiry and reconciles once across concurrent connections", async () => {
    const a = await scene(pool, "active-expiry"), b = await scene(pool, "other-active");
    const first = await a.enqueue();
    await a.enqueue();
    const other = await b.enqueue();
    await markRunning(pool, first.id, a.workspaceId, 60);
    await markRunning(pool, other.id, b.workspaceId, -60);
    const otherBaseline = await snapshot(pool, b.host);
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "blocked", reason: "host_busy" });
    await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [first.id]);
    const before = await snapshot(pool, a.host);
    const expected = { status: "reconciliation_required", jobId: first.id };
    assert.deepEqual(await Promise.all([reviewFleetQueue(pool, a.host), reviewFleetQueue(pool, a.host)]), [expected, expected]);
    const after = await snapshot(pool, a.host);
    assert.equal(after.recovery_job_id, first.id);
    const [{ updated_at: previousUpdate, ...previous }, next] = before.jobs as Record<string, unknown>[];
    const [{ updated_at: currentUpdate, ...current }, stillQueued] = after.jobs as Record<string, unknown>[];
    assert.notEqual(currentUpdate, previousUpdate);
    assert.deepEqual(current, { ...previous, status: "recovering" });
    assert.deepEqual(stillQueued, next);
    assert.deepEqual(after.outbox, before.outbox);
    assert.deepEqual(after.workspaces, before.workspaces);
    assert.deepEqual(after.events, before.events);
    assert.deepEqual(await reviewFleetQueue(pool, a.host), expected);
    assert.deepEqual(await snapshot(pool, a.host), after);
    assert.deepEqual(await snapshot(pool, b.host), otherBaseline);
  });

  await t.test("blocks old-generation active work without moving its slot or retagging it", async () => {
    const a = await scene(pool, "old-generation");
    const old = await a.enqueue();
    await markRunning(pool, old.id, a.workspaceId, -60);
    const replacement = { ...a.host, generation: randomUUID() };
    await pool.query("UPDATE momo_fleet_hosts SET generation=$2 WHERE id=$1", [a.host.id, replacement.generation]);
    await a.enqueue();
    const baseline = await snapshot(pool, a.host);
    assert.deepEqual(await reviewFleetQueue(pool, replacement), { status: "blocked", reason: "identity_conflict" });
    assert.deepEqual(await snapshot(pool, a.host), baseline);
  });

  await t.test("reviews only the matching recovery lineage and preserves its source across another expired attempt", async () => {
    const a = await scene(pool, "recovery-lineage");
    const initial = await a.enqueue();
    await a.enqueue();
    await markRunning(pool, initial.id, a.workspaceId, -60);
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "reconciliation_required", jobId: initial.id });
    const retry = await a.enqueue({ sourceOperationId: initial.id });
    const activeBaseline = await snapshot(pool, a.host);
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "reconciliation_required", jobId: initial.id });
    assert.deepEqual(await snapshot(pool, a.host), activeBaseline);
    await pool.query("UPDATE momo_fleet_jobs SET status='failed' WHERE id=$1", [initial.id]);
    await pool.query("UPDATE momo_fleet_outbox SET available_at='infinity' WHERE job_id=$1", [retry.id]);
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "blocked", reason: "fleet_recovery_required" });
    await pool.query("UPDATE momo_fleet_outbox SET available_at=clock_timestamp() WHERE job_id=$1", [retry.id]);
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "preflight_passed", jobId: retry.id });
    await pool.query("UPDATE momo_fleet_jobs SET status='cancelled' WHERE id=$1", [initial.id]);
    const wrongStatus = await snapshot(pool, a.host);
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "blocked", reason: "fleet_source_conflict" });
    assert.deepEqual(await snapshot(pool, a.host), wrongStatus);
    await pool.query("UPDATE momo_fleet_jobs SET status='failed' WHERE id=$1", [initial.id]);
    await markRunning(pool, retry.id, a.workspaceId, -60);
    assert.deepEqual(await reviewFleetQueue(pool, a.host), { status: "reconciliation_required", jobId: retry.id });
    assert.equal((await snapshot(pool, a.host)).recovery_job_id, initial.id);
  });
});

function assertWorkspaceStatus(workspaces: unknown, status: string) {
  assert.ok(Array.isArray(workspaces) && workspaces.length === 1);
  return { ...(workspaces[0] as Record<string, unknown>), status };
}

test("Fleet claim and journal receipt persistence", { timeout: 60_000 }, async t => {
  const f = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  t.diagnostic(`owned PostgreSQL fixture ${f.containerId}`);
  t.after(() => f.close());
  const { pool } = f;
  const { claimFleetJob, recordFleetReceipt } = await import("../src/fleet-dispatch.ts");
  const wait = (jobId: string) => ({ status: "reconciliation_required", jobId });
  const denied = (reason: string) => ({ status: "blocked", reason });

  await t.test("serializes competing claims and replays only the exact active registration", async () => {
    const a = await scene(pool, "competing");
    const b = await scene(pool, "elsewhere");
    const initial = await a.enqueue();
    const next = await a.enqueue();
    const other = await b.enqueue();
    const before = await snapshot(pool, b.host);
    const requests = [randomUUID(), randomUUID()];
    const results = await Promise.all(requests.map(id => claimFleetJob(pool, a.host, id)));
    const index = results.findIndex(result => result.status === "claimed");
    assert.notEqual(index, -1);
    const grant = results[index];
    assert.equal(grant.status, "claimed");
    if (grant.status !== "claimed") assert.fail("Missing grant");
    assert.equal(grant.jobId, initial.id);
    assert.equal(grant.claimId, requests[index]);
    assert.deepEqual(grant.input.workspaceIds, [a.workspaceId]);
    assert.match(grant.inputDigest, /^[0-9a-f]{64}$/u);
    assert.deepEqual(results[1 - index], denied("host_busy"));
    assert.deepEqual(await claimFleetJob(pool, a.host, requests[index]), grant);
    assert.deepEqual(await claimFleetJob(pool, { ...a.host, credentialRevision: 2 }, requests[index]), denied("identity_conflict"));
    assert.deepEqual(await snapshot(pool, b.host), before);
    const stored = (await pool.query("SELECT id,status,attempt_count FROM momo_fleet_jobs WHERE host_id=$1 ORDER BY created_at,id", [a.host.id])).rows;
    assert.deepEqual(stored, [{ id: initial.id, status: "running", attempt_count: 1 }, { id: next.id, status: "queued", attempt_count: 0 }]);
    const otherResult = await claimFleetJob(pool, b.host, requests[index]);
    assert.equal(otherResult.status, "claimed");
    if (otherResult.status === "claimed") assert.equal(otherResult.jobId, other.id);
  });

  await t.test("denies execution if operator or lifecycle changes before the reservation is authorized", async () => {
    const a = await scene(pool, "claim-revoked");
    const first = await a.enqueue();
    const request = randomUUID();
    const result = await lockedQueueReview(pool,
      db => db.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [a.actor]),
      () => claimFleetJob(pool, a.host, request),
      (_db, pid) => waitForBlockingQuery(pool, pid, "momo_platform_operators"));
    assert.deepEqual(result, denied("operator_required"));
    assert.deepEqual((await pool.query("SELECT status,error_code FROM momo_fleet_jobs WHERE id=$1", [first.id])).rows[0],
      { status: "cancelled", error_code: "operator_required" });
    await pool.query("UPDATE momo_platform_operators SET revoked_at=NULL WHERE user_id=$1", [a.actor]);
    assert.deepEqual(await claimFleetJob(pool, a.host, request), denied("operator_required"));
    const replacement = await a.enqueue();
    const lifecycleResult = await lockedQueueReview(pool,
      db => db.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [a.organizationId]),
      () => claimFleetJob(pool, a.host, randomUUID()), async (db, pid) => {
        await waitForBlockingQuery(pool, pid, "momo_organizations");
        await db.query("SELECT id FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE", [a.host.id]);
        await db.query("UPDATE momo_workspaces SET status='suspended' WHERE id=$1", [a.workspaceId]);
      });
    assert.deepEqual(lifecycleResult, denied("fleet_lifecycle_conflict"));
    assert.deepEqual((await pool.query("SELECT status,error_code FROM momo_fleet_jobs WHERE id=$1", [replacement.id])).rows[0],
      { status: "cancelled", error_code: "fleet_lifecycle_conflict" });
    await pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [a.workspaceId]);
    const valid = await a.enqueue();
    const claimed = await claimFleetJob(pool, a.host, randomUUID());
    assert.equal(claimed.status === "claimed" && claimed.jobId, valid.id);
  });

  await t.test("rejects a reservation that expires while waiting for tenant locks without consuming the job", async () => {
    const a = await scene(pool, "claim-deadline");
    const job = await a.enqueue();
    const request = randomUUID();
    const before = await snapshot(pool, a.host);
    const result = await lockedQueueReview(pool,
      db => db.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [a.organizationId]),
      () => claimFleetJob(pool, a.host, request), async (db, pid) => {
        await waitForBlockingQuery(pool, pid, "momo_organizations");
        const expired = await db.query(`UPDATE momo_fleet_claims SET expires_at=clock_timestamp()-interval '1 second'
          WHERE host_id=$1 AND generation=$2 AND claim_id=$3 AND state='pending'`, [a.host.id, a.host.generation, request]);
        assert.equal(expired.rowCount, 1);
      });
    assert.deepEqual(result, denied("queue_changed"));
    assert.deepEqual(await snapshot(pool, a.host), before);
    assert.deepEqual(await claimFleetJob(pool, a.host, request), denied("queue_changed"));
    const fresh = await claimFleetJob(pool, a.host, randomUUID());
    assert.equal(fresh.status === "claimed" && fresh.jobId, job.id);
  });

  await t.test("cancels a stale registry job and grants its already queued successor", async () => {
    const a = await scene(pool, "stale-registry");
    const stale = await a.enqueue();
    await pool.query("UPDATE momo_fleet_hosts SET registry_revision=2 WHERE id=$1", [a.host.id]);
    const successor = await a.enqueue({ expectedRevision: 2 });

    assert.deepEqual(await claimFleetJob(pool, a.host, randomUUID()), denied("fleet_revision_conflict"));
    assert.deepEqual((await pool.query("SELECT status,error_code,attempt_count FROM momo_fleet_jobs WHERE id=$1", [stale.id])).rows[0],
      { status: "cancelled", error_code: "fleet_revision_conflict", attempt_count: 0 });
    const grant = await claimFleetJob(pool, a.host, randomUUID());
    assert.equal(grant.status === "claimed" && grant.jobId, successor.id);
  });

  await t.test("persists ordered and exact event receipts without advancing lifecycle or registry revision", async () => {
    const a = await scene(pool, "claim-receipts");
    const b = await scene(pool, "receipt-neighbor");
    const first = await a.enqueue();
    await a.enqueue();
    const grant = await claimFleetJob(pool, a.host, randomUUID());
    assert.equal(grant.status, "claimed");
    if (grant.status !== "claimed") assert.fail("Missing grant");
    const base = { jobId: first.id, claimId: grant.claimId, inputDigest: grant.inputDigest, commandDigest: expectedCommand(grant),
      workspaceId: a.workspaceId, kind: "progress" as const, sequence: 2 };
    const expectReceipt = (sequence: number, replay: boolean) => ({ status: "accepted", sequence, replay });
    const before = await snapshot(pool, a.host);
    assert.deepEqual(await recordFleetReceipt(pool, b.host, base), denied("fleet_receipt_conflict"));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...base, inputDigest: "b".repeat(64) }), denied("fleet_receipt_conflict"));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...base, claimId: randomUUID() }), denied("fleet_receipt_conflict"));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...base, kind: "succeeded", workspaceId: null, commandDigest: "a".repeat(64) }), denied("fleet_receipt_conflict"));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...base, workspaceId: b.workspaceId }), denied("fleet_receipt_conflict"));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...base, stderr: "do-not-store" }), denied("invalid_fleet_receipt"));
    assert.deepEqual(await snapshot(pool, a.host), before);
    assert.deepEqual(await recordFleetReceipt(pool, a.host, base), expectReceipt(2, false));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, base), expectReceipt(2, true));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...base, sequence: 1 }), denied("fleet_receipt_conflict"));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...base, sequence: 3, commandDigest: "c".repeat(64) }), denied("fleet_receipt_conflict"));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...base, workspaceId: null }), denied("fleet_receipt_conflict"));
    await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [first.id]);
    assert.deepEqual(await claimFleetJob(pool, a.host, grant.claimId), wait(first.id));
    const confirmed = { ...base, kind: "succeeded", sequence: 3, workspaceId: null };
    assert.deepEqual(await recordFleetReceipt(pool, a.host, confirmed), expectReceipt(3, false));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, confirmed), expectReceipt(3, true));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...base, sequence: 4 }), denied("fleet_receipt_conflict"));
    await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [first.id]);
    const linked = await a.enqueue({ sourceOperationId: first.id });
    const expected = { status: "finalization_required", jobId: first.id };
    assert.deepEqual(await claimFleetJob(pool, a.host, grant.claimId), expected);
    assert.deepEqual(await claimFleetJob(pool, a.host, randomUUID()), expected);
    assert.deepEqual((await pool.query("SELECT status,phase,error_code FROM momo_fleet_jobs WHERE id=$1", [first.id])).rows[0],
      { status: "recovering", phase: "host_confirmed", error_code: null });
    assert.equal((await pool.query("SELECT status FROM momo_fleet_jobs WHERE id=$1", [linked.id])).rows[0].status, "queued");
    const after = await snapshot(pool, a.host);
    assert.deepEqual(after.workspaces, before.workspaces);
    assert.equal((await pool.query("SELECT registry_revision FROM momo_fleet_hosts WHERE id=$1", [a.host.id])).rows[0].registry_revision, "1");
    assert.deepEqual((after.events as { sequence: number }[]).map(event => event.sequence), [2, 3]);
  });

  await t.test("keeps a confirmed job when success arrives during authorization of a recovery reservation", async () => {
    const a = await scene(pool, "confirm-during-recovery");
    const source = await a.enqueue();
    const grant = await claimFleetJob(pool, a.host, randomUUID());
    assert.ok(grant.status === "claimed", "Missing grant");
    await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [source.id]);
    assert.deepEqual(await claimFleetJob(pool, a.host, grant.claimId), wait(source.id));
    const recovery = await a.enqueue({ sourceOperationId: source.id });
    const request = randomUUID();
    const receipt = { jobId: source.id, claimId: grant.claimId, inputDigest: grant.inputDigest, commandDigest: expectedCommand(grant),
      workspaceId: null, kind: "succeeded", sequence: 1 };
    const result = await lockedQueueReview(pool,
      db => db.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [a.organizationId]),
      () => claimFleetJob(pool, a.host, request), async (_db, pid) => {
        await waitForBlockingQuery(pool, pid, "momo_organizations");
        assert.deepEqual(await recordFleetReceipt(pool, a.host, receipt), { status: "accepted", sequence: 1, replay: false });
      });
    assert.deepEqual(result, { status: "finalization_required", jobId: source.id });
    assert.deepEqual((await pool.query("SELECT status,phase,error_code FROM momo_fleet_jobs WHERE id=$1", [source.id])).rows[0],
      { status: "recovering", phase: "host_confirmed", error_code: null });
    assert.deepEqual((await pool.query("SELECT status,attempt_count,lease_owner FROM momo_fleet_jobs WHERE id=$1", [recovery.id])).rows[0],
      { status: "queued", attempt_count: 0, lease_owner: null });
    assert.equal((await snapshot(pool, a.host)).recovery_job_id, source.id);
  });

  await t.test("rotated host credentials can acknowledge the known same-generation job without issuing its grant again", async () => {
    const a = await scene(pool, "rotated-during-job");
    const job = await a.enqueue();
    const request = randomUUID();
    const grant = await claimFleetJob(pool, a.host, request);
    assert.equal(grant.status, "claimed");
    if (grant.status !== "claimed") assert.fail("Missing grant");
    const progress = { jobId: job.id, claimId: request, inputDigest: grant.inputDigest, commandDigest: expectedCommand(grant),
      workspaceId: a.workspaceId, kind: "progress", sequence: 1 };
    assert.deepEqual(await recordFleetReceipt(pool, a.host, progress), { status: "accepted", sequence: 1, replay: false });
    await pool.query("UPDATE momo_fleet_hosts SET credential_revision=2 WHERE id=$1", [a.host.id]);
    const current = { ...a.host, credentialRevision: 2 };
    assert.deepEqual(await claimFleetJob(pool, a.host, request), denied("identity_conflict"));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, progress), denied("identity_conflict"));
    assert.deepEqual(await claimFleetJob(pool, current, request), wait(job.id));
    assert.deepEqual(await recordFleetReceipt(pool, current, progress), { status: "accepted", sequence: 1, replay: true });
    assert.deepEqual(await recordFleetReceipt(pool, current, { ...progress, sequence: 2 }), { status: "accepted", sequence: 2, replay: false });
  });

  await t.test("expires into recovery, preserves replay, and moves the slot only to the authorized recovery lineage", async () => {
    const a = await scene(pool, "claim-recover");
    const initial = await a.enqueue();
    const next = await a.enqueue();
    const request = randomUUID();
    const grant = await claimFleetJob(pool, a.host, request);
    assert.equal(grant.status, "claimed");
    if (grant.status !== "claimed") assert.fail("Missing grant");
    await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [initial.id]);
    assert.deepEqual(await claimFleetJob(pool, a.host, request), wait(initial.id));
    assert.deepEqual(await claimFleetJob(pool, a.host, randomUUID()), wait(initial.id));
    const late = { jobId: initial.id, claimId: request, inputDigest: grant.inputDigest, commandDigest: expectedCommand(grant),
      workspaceId: null, kind: "uncertain", errorCode: "effect_unknown", sequence: 1 };
    assert.deepEqual(await recordFleetReceipt(pool, a.host, late), { status: "accepted", sequence: 1, replay: false });
    const unresolved = await snapshot(pool, a.host);
    const { errorCode: _reason, ...fields } = late;
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...fields, kind: "progress", sequence: 2 }), denied("fleet_receipt_conflict"));
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...fields, kind: "succeeded", sequence: 2 }), denied("fleet_receipt_conflict"));
    assert.deepEqual(await snapshot(pool, a.host), unresolved);
    const recovery = await a.enqueue({ sourceOperationId: initial.id });
    const retry = await claimFleetJob(pool, a.host, randomUUID());
    assert.equal(retry.status, "claimed");
    if (retry.status !== "claimed") assert.fail("Missing recovery grant");
    assert.equal(retry.jobId, recovery.id);
    assert.equal(retry.input.sourceOperationId, initial.id);
    assert.equal((await snapshot(pool, a.host)).recovery_job_id, initial.id);
    assert.deepEqual(await recordFleetReceipt(pool, a.host, late), { status: "accepted", sequence: 1, replay: true });
    assert.deepEqual(await recordFleetReceipt(pool, a.host, { ...late, sequence: 2 }), denied("fleet_receipt_conflict"));
    assert.deepEqual((await pool.query("SELECT id,status FROM momo_fleet_jobs WHERE host_id=$1 ORDER BY created_at,id", [a.host.id])).rows,
      [{ id: initial.id, status: "failed" }, { id: next.id, status: "queued" }, { id: recovery.id, status: "running" }]);
    await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1", [recovery.id]);
    assert.deepEqual(await claimFleetJob(pool, a.host, retry.claimId), wait(recovery.id));
    const replacement = await a.enqueue({ sourceOperationId: initial.id });
    const secondRetry = await claimFleetJob(pool, a.host, randomUUID());
    assert.equal(secondRetry.status, "claimed");
    if (secondRetry.status === "claimed") assert.equal(secondRetry.jobId, replacement.id);
    assert.equal((await snapshot(pool, a.host)).recovery_job_id, initial.id);
  });
});
