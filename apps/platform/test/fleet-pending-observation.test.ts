import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { Agent, fetch as fixtureFetch } from "undici";
import { createFleetEmptyBootstrap } from "../../../server/fleet-empty-bootstrap.ts";
import { createFleetProvisionCommand } from "../../../server/fleet-provision-command.ts";
import { createFleetPlatformClient } from "../../../server/fleet-platform-client.ts";
import { appendFleetPublicationCheckpoint, claimPreparedFleetPublication, createPreparedFleetPublication, serializeFleetPublication } from "../../../server/fleet-publication.ts";
import type { FleetPendingObservationInput } from "../../../packages/platform-contracts/src/fleet-pending-observation.ts";
import { transaction } from "../src/database.ts";
import { claimFleetJob } from "../src/fleet-dispatch.ts";
import { enqueueAccountFleetJob, enqueueFleetJob, readFleetJob } from "../src/fleet-jobs.ts";
import { recordFleetPendingObservation } from "../src/fleet-pending-observation.ts";
import { deliverFleetSeed } from "../src/fleet-seeds.ts";
import { createPlatformServer } from "../src/server.ts";
import { createMailbox, createTestConfig } from "./fixture.ts";
import { createPendingObservationFixture } from "./fleet-pending-observation-fixture.ts";

const hash = (input: string) => createHash("sha256").update(input).digest("hex");
let serial = 0;

async function scene(pool: Pool, expired = true, selectedActor?: string) {
  const name = `pending${++serial}`, domain = `${name}.example.test`, actor = selectedActor ?? `fixture-${randomUUID()}`;
  const vectors = createFleetEmptyBootstrap({ domain, nextUid: 50000, nextPort: 9000 });
  const registry = JSON.parse(vectors.registry) as { hostId: string; generation: string };
  const host = { id: registry.hostId, generation: registry.generation, credentialRevision: 1 };
  const organizationId = randomUUID(), workspaceId = randomUUID(), claimId = randomUUID(), slug = `${name}-room`;
  const bearer = `momo_fleet_host_${randomBytes(32).toString("base64url")}`;
  await transaction(pool, async db => {
    await db.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now()) ON CONFLICT(id) DO NOTHING', [actor, `${actor}@example.test`]);
    await db.query("INSERT INTO momo_platform_operators(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING", [actor]);
    await db.query("INSERT INTO momo_organizations(id,name) VALUES($1,$2)", [organizationId, name]);
    await db.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,$3,$3,'registered')", [workspaceId, organizationId, slug]);
    await db.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
      VALUES($1,$2,$3,$4,'arm64',$5)`, [host.id, host.generation, name, domain, hash(bearer)]);
    await db.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)", [workspaceId, organizationId, host.id, slug]);
  });
  const release = { version: "0.1.175", sourceCommit: "1".repeat(40), buildId: "fixture", architecture: "arm64", sha256: "2".repeat(64),
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.1.175/momobot-0.1.175-linux-arm64.tar.gz", bytes: 1, dataSchema: 1, readableSchemas: [1] };
  const registered = await enqueueFleetJob(pool, actor, { requestId: randomUUID(), hostId: host.id, workspaceIds: [workspaceId], action: "provision", expectedRevision: 1, release });
  const grant = await claimFleetJob(pool, host, claimId);
  assert.equal(grant.status, "claimed");
  if (grant.status !== "claimed") throw new Error("Fixture original claim refused");
  const seed = await deliverFleetSeed(pool, registered.id, host, { kind: "deliver", claimId, inputDigest: grant.inputDigest, workspaceId }, randomBytes(32));
  assert.equal(seed.status, "delivered");
  const command = createFleetProvisionCommand(grant, seed, { hostId: host.id, generation: host.generation, domain });
  const prepared = createPreparedFleetPublication(vectors.registry, command);
  let publication = claimPreparedFleetPublication(prepared.envelope);
  for (const [index, outcome] of ["started", "unknown"].entries()) publication = appendFleetPublicationCheckpoint(publication,
    { sequence: index + 1, phase: "provision_private_assets", workspaceId, outcome, at: `2026-11-23T01:02:0${index}.000Z` });
  const input: FleetPendingObservationInput = { schemaVersion: 1, hostId: host.id, generation: host.generation,
    sourceOperationId: registered.id, claimId, inputDigest: grant.inputDigest, commandDigest: publication.record.inputSha256, workspaceId,
    base: { revision: 1, sha256: prepared.claim.base.sha256 }, claim: { revision: 2, sha256: prepared.claim.claim.sha256 },
    sourcePublicationSha256: hash(serializeFleetPublication(publication)) };
  if (expired) {
    await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [registered.id]);
    assert.deepEqual(await claimFleetJob(pool, host, claimId), { status: "reconciliation_required", jobId: registered.id });
  }
  return { host, input, actor, organizationId, domain, grant, seed, publication, bearer, reservation: prepared.claim.registry.workspaces[slug]!.reservation };
}

async function snapshot(pool: Pool, hostId: string) {
  return (await pool.query<Record<string, unknown>>(`SELECT to_jsonb(h) AS host,
    (SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id) FROM momo_fleet_jobs j WHERE j.host_id=h.id) AS jobs,
    (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.claim_id) FROM momo_fleet_claims c WHERE c.host_id=h.id) AS claims,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM momo_fleet_seeds s WHERE s.host_id=h.id) AS seeds,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.workspace_id) FROM momo_fleet_assignments a WHERE a.host_id=h.id) AS assignments,
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY w.id) FROM momo_workspaces w JOIN momo_fleet_assignments a ON a.workspace_id=w.id WHERE a.host_id=h.id) AS workspaces,
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM momo_runtime_bindings b JOIN momo_fleet_assignments a ON a.workspace_id=b.workspace_id WHERE a.host_id=h.id) AS bindings,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.sequence) FROM momo_fleet_events e WHERE e.host_id=h.id) AS events
    FROM momo_fleet_hosts h WHERE h.id=$1`, [hostId])).rows[0]!;
}

test("pending observation synchronizes only the expired source's host revision in an isolated database", { timeout: 90_000 }, async t => {
  const f = await createPendingObservationFixture(t.signal);
  t.diagnostic(`owned PostgreSQL fixture ${f.containerId}; evidence ${f.evidenceDirectory}`);
  t.after(() => f.close());
  const { pool } = f;
  await t.test("freezes a real registered/claimed/seed-bound source and replays a committed lost response", async () => {
    const a = await scene(pool), before = await snapshot(pool, a.host.id);
    const result = await recordFleetPendingObservation(pool, a.host, a.input);
    assert.equal(result.status, "observed");
    if (result.status !== "observed") throw new Error("Observation not accepted");
    assert.equal(result.replay, false);
    assert.deepEqual(result.claim, a.input.claim);
    const expected = structuredClone(before);
    (expected.host as Record<string, unknown>).registry_revision = 2;
    assert.deepEqual(await snapshot(pool, a.host.id), expected);
    const replies = await Promise.all([recordFleetPendingObservation(pool, a.host, a.input), recordFleetPendingObservation(pool, a.host, a.input)]);
    assert.deepEqual(replies, [{ ...result, replay: true }, { ...result, replay: true }]);
    const rows = (await pool.query("SELECT * FROM momo_fleet_pending_observations WHERE source_job_id=$1", [a.input.sourceOperationId])).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source_publication_sha256, a.input.sourcePublicationSha256);
    assert.equal(rows[0].observation_sha256, result.observationSha256);
    assert.equal(rows[0].input_digest, a.input.inputDigest);
    assert.equal(rows[0].command_digest, a.input.commandDigest);
    await f.record("accepted", { input: a.input, result, snapshot: await snapshot(pool, a.host.id), localReservation: a.reservation, heldNativeMeasurementQualified: false });
    for (const sql of ["UPDATE momo_fleet_pending_observations SET source_publication_sha256=repeat('f',64) WHERE source_job_id=$1",
      "DELETE FROM momo_fleet_pending_observations WHERE source_job_id=$1"]) await assert.rejects(pool.query(sql, [a.input.sourceOperationId]), { code: "23514" });
    assert.deepEqual(await snapshot(pool, a.host.id), expected);
    for (const change of [{ sourcePublicationSha256: "f".repeat(64) }, { base: { revision: 1, sha256: "f".repeat(64) } },
      { claim: { revision: 2, sha256: "f".repeat(64) } }, { commandDigest: "f".repeat(64) }, { inputDigest: "f".repeat(64) }]) {
      const refused = await recordFleetPendingObservation(pool, a.host, { ...a.input, ...change });
      assert.equal(refused.status, "blocked");
    }
    assert.deepEqual(await snapshot(pool, a.host.id), expected);
  });
  await t.test("refuses a live source lease and a recovering source whose lease is still live", async () => {
    const a = await scene(pool, false), before = await snapshot(pool, a.host.id);
    assert.deepEqual(await recordFleetPendingObservation(pool, a.host, a.input), { status: "blocked", reason: "fleet_source_conflict" });
    assert.deepEqual(await snapshot(pool, a.host.id), before);
    await transaction(pool, async db => {
      await db.query("UPDATE momo_fleet_jobs SET status='recovering' WHERE id=$1", [a.input.sourceOperationId]);
      await db.query("UPDATE momo_fleet_hosts SET recovery_job_id=$2 WHERE id=$1", [a.host.id, a.input.sourceOperationId]);
    });
    const recovering = await snapshot(pool, a.host.id);
    assert.deepEqual(await recordFleetPendingObservation(pool, a.host, a.input), { status: "blocked", reason: "fleet_source_conflict" });
    assert.deepEqual(await snapshot(pool, a.host.id), recovering);
  });
  await t.test("refuses original command, claim, tenant and credential drift before synchronization", async () => {
    const a = await scene(pool), before = await snapshot(pool, a.host.id);
    for (const change of [{ commandDigest: "f".repeat(64) }, { inputDigest: "f".repeat(64) }, { claimId: randomUUID() },
      { workspaceId: randomUUID() }, { sourceOperationId: randomUUID() }, { hostId: randomUUID() }, { generation: randomUUID() }]) {
      assert.equal((await recordFleetPendingObservation(pool, a.host, { ...a.input, ...change })).status, "blocked");
    }
    for (const identity of [{ ...a.host, credentialRevision: 2 }, { ...a.host, generation: randomUUID() }]) {
      assert.deepEqual(await recordFleetPendingObservation(pool, identity, a.input), { status: "blocked", reason: "identity_conflict" });
    }
    assert.deepEqual(await snapshot(pool, a.host.id), before);
    await pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [a.actor]);
    assert.deepEqual(await recordFleetPendingObservation(pool, a.host, a.input), { status: "blocked", reason: "operator_required" });
    assert.deepEqual(await snapshot(pool, a.host.id), before);
  });
  await t.test("replays frozen evidence after delegation without restoring a marker or rolling revision back", async () => {
    const a = await scene(pool), first = await recordFleetPendingObservation(pool, a.host, a.input);
    assert.equal(first.status, "observed");
    if (first.status !== "observed") throw new Error("Observation not accepted");
    const recover = await enqueueFleetJob(pool, a.actor, { requestId: randomUUID(), hostId: a.host.id, action: "recover",
      sourceOperationId: a.input.sourceOperationId, sourceObservationSha256: first.observationSha256, expectedRevision: 2, workspaceIds: [a.input.workspaceId] });
    const grant = await claimFleetJob(pool, a.host, randomUUID());
    assert.equal(grant.status, "claimed");
    if (grant.status !== "claimed") throw new Error("Existing recovery claim refused");
    assert.equal(grant.jobId, recover.id);
    assert.deepEqual((await pool.query("SELECT status,phase,error_code FROM momo_fleet_jobs WHERE id=$1", [a.input.sourceOperationId])).rows,
      [{ status: "failed", phase: "recovery_delegated", error_code: "effect_unknown" }]);
    await pool.query("UPDATE momo_fleet_hosts SET registry_revision=5,recovery_job_id=NULL WHERE id=$1", [a.host.id]);
    const before = await snapshot(pool, a.host.id);
    assert.deepEqual(await recordFleetPendingObservation(pool, a.host, a.input), { ...first, replay: true });
    assert.deepEqual(await snapshot(pool, a.host.id), before);
    await f.record("delegated-replay", { result: first, recoveryJobId: recover.id, snapshot: before });
  });
  await t.test("requires the frozen observation for provision recovery registration and claim", async () => {
    const a = await scene(pool);
    const input = { requestId: randomUUID(), hostId: a.host.id, action: "recover", sourceOperationId: a.input.sourceOperationId,
      expectedRevision: 1, workspaceIds: [a.input.workspaceId] };
    await assert.rejects(enqueueFleetJob(pool, a.actor, input), { code: "fleet_source_conflict" });
    const observed = await recordFleetPendingObservation(pool, a.host, a.input);
    assert.equal(observed.status, "observed");
    if (observed.status !== "observed") throw new Error("Observation not accepted");
    await assert.rejects(enqueueFleetJob(pool, a.actor, { ...input, requestId: randomUUID(), expectedRevision: 2 }), { code: "fleet_source_conflict" });
    await assert.rejects(enqueueFleetJob(pool, a.actor, { ...input, requestId: randomUUID(), expectedRevision: 2,
      sourceObservationSha256: "f".repeat(64) }), { code: "fleet_source_conflict" });
    const registeredInput = { ...input, expectedRevision: 2, sourceObservationSha256: observed.observationSha256 };
    const registered = await enqueueFleetJob(pool, a.actor, registeredInput);
    assert.deepEqual(await enqueueFleetJob(pool, a.actor, registeredInput), registered);
    await assert.rejects(enqueueFleetJob(pool, a.actor, { ...registeredInput, requestId: randomUUID() }), { code: "fleet_source_conflict" });
    const claimId = randomUUID(), grant = await claimFleetJob(pool, a.host, claimId);
    assert.equal(grant.status, "claimed");
    if (grant.status !== "claimed") throw new Error("Recover claim missing");
    assert.equal(grant.jobId, registered.id);
    assert.equal(grant.input.sourceObservationSha256, observed.observationSha256);
    assert.equal(grant.input.expectedRevision, 2);
    assert.deepEqual(await claimFleetJob(pool, a.host, claimId), grant);
  });
  await t.test("refuses a new observed provision recovery when its workspace leaves provisioning before registration", async () => {
    for (const status of ["running", "suspended", "retained", "error"]) {
      const a = await scene(pool), observation = await recordFleetPendingObservation(pool, a.host, a.input);
      if (observation.status !== "observed") throw new Error("Observation missing");
      await pool.query("UPDATE momo_workspaces SET status=$2 WHERE id=$1", [a.input.workspaceId, status]);
      const before = await snapshot(pool, a.host.id);
      const input = { requestId: randomUUID(), hostId: a.host.id, action: "recover", sourceOperationId: a.input.sourceOperationId,
        sourceObservationSha256: observation.observationSha256, expectedRevision: 2, workspaceIds: [a.input.workspaceId] };
      await assert.rejects(enqueueFleetJob(pool, a.actor, input), { code: "fleet_source_conflict" });
      assert.deepEqual(await snapshot(pool, a.host.id), before);
      assert.equal((await pool.query("SELECT 1 FROM momo_fleet_jobs WHERE source_job_id=$1", [a.input.sourceOperationId])).rowCount, 0);
      await f.record(`registration-workspace-${status}`, { sourceOperationId: a.input.sourceOperationId, workspaceStatus: status,
        before, after: await snapshot(pool, a.host.id), registrationRefused: true, sourceNotDelegated: true, newLeaseGranted: false });
    }
  });
  await t.test("refuses a queued observed provision recovery after workspace state changes and preserves committed registration replay", async () => {
    for (const status of ["running", "suspended", "retained", "error"]) {
      const a = await scene(pool), observation = await recordFleetPendingObservation(pool, a.host, a.input);
      if (observation.status !== "observed") throw new Error("Observation missing");
      const input = { requestId: randomUUID(), hostId: a.host.id, action: "recover", sourceOperationId: a.input.sourceOperationId,
        sourceObservationSha256: observation.observationSha256, expectedRevision: 2, workspaceIds: [a.input.workspaceId] };
      const child = await enqueueFleetJob(pool, a.actor, input);
      await pool.query("UPDATE momo_workspaces SET status=$2 WHERE id=$1", [a.input.workspaceId, status]);
      assert.deepEqual(await enqueueFleetJob(pool, a.actor, input), child);
      await assert.rejects(enqueueFleetJob(pool, a.actor, { ...input, sourceObservationSha256: "f".repeat(64) }), { code: "fleet_request_conflict" });
      await assert.rejects(enqueueFleetJob(pool, a.actor, { ...input, requestId: randomUUID() }), { code: "fleet_source_conflict" });
      const before = await snapshot(pool, a.host.id), claimId = randomUUID();
      assert.deepEqual(await claimFleetJob(pool, a.host, claimId), { status: "blocked", reason: "fleet_source_conflict" });
      const after = await snapshot(pool, a.host.id);
      const jobRows = after.jobs as Record<string, unknown>[], original = jobRows.find(row => row.id === a.input.sourceOperationId)!;
      assert.equal(original.status, "recovering"); assert.notEqual(original.phase, "recovery_delegated");
      assert.deepEqual(original, (before.jobs as Record<string, unknown>[]).find(row => row.id === a.input.sourceOperationId));
      const refusedChild = jobRows.find(row => row.id === child.id)!;
      assert.equal(refusedChild.status, "cancelled"); assert.equal(refusedChild.lease_owner, null);
      assert.equal((after.claims as Record<string, unknown>[]).filter(row => row.job_id === child.id && row.state === "granted").length, 0);
      assert.equal((after.host as Record<string, unknown>).recovery_job_id, a.input.sourceOperationId);
      for (const key of ["host", "seeds", "assignments", "workspaces", "bindings", "events"]) assert.deepEqual(after[key], before[key]);
      const replay = await enqueueFleetJob(pool, a.actor, input);
      assert.equal(replay.id, child.id); assert.equal(replay.status, "cancelled");
      await assert.rejects(enqueueFleetJob(pool, a.actor, { ...input, sourceObservationSha256: "f".repeat(64) }), { code: "fleet_request_conflict" });
      await assert.rejects(enqueueFleetJob(pool, a.actor, { ...input, requestId: randomUUID() }), { code: "fleet_source_conflict" });
      await f.record(`claim-workspace-${status}`, { sourceOperationId: a.input.sourceOperationId, childJobId: child.id, claimId,
        workspaceStatus: status, before, after, sourceNotDelegated: true, newLeaseGranted: false, exactCommittedRegistrationReplayed: true });
    }
  });
  await t.test("rolls back a rejected immutable insert and retries without a partially synchronized host", async () => {
    const a = await scene(pool), before = await snapshot(pool, a.host.id);
    await pool.query(`CREATE FUNCTION pending_fixture_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture pending insertion failure'; END; $$;
      CREATE TRIGGER pending_fixture_refuse BEFORE INSERT ON momo_fleet_pending_observations FOR EACH ROW EXECUTE FUNCTION pending_fixture_refuse()`);
    try {
      await assert.rejects(recordFleetPendingObservation(pool, a.host, a.input), /fixture pending insertion failure/u);
      assert.deepEqual(await snapshot(pool, a.host.id), before);
    } finally { await pool.query("DROP TRIGGER pending_fixture_refuse ON momo_fleet_pending_observations"); }
    assert.equal((await recordFleetPendingObservation(pool, a.host, a.input)).status, "observed");
  });
  await t.test("revalidates credential, registry revision and recovery source before granting the queued child", async () => {
    for (const [sql, reason] of [
      ["UPDATE momo_fleet_hosts SET credential_revision=2 WHERE id=$1", "fleet_source_conflict"],
      ["UPDATE momo_fleet_hosts SET registry_revision=3 WHERE id=$1", "fleet_revision_conflict"],
      ["UPDATE momo_fleet_hosts SET recovery_job_id=NULL WHERE id=$1", "fleet_source_conflict"],
    ]) {
      const a = await scene(pool), observation = await recordFleetPendingObservation(pool, a.host, a.input);
      if (observation.status !== "observed") throw new Error("Observation missing");
      const input = { requestId: randomUUID(), hostId: a.host.id, action: "recover", sourceOperationId: a.input.sourceOperationId,
        sourceObservationSha256: observation.observationSha256, expectedRevision: 2, workspaceIds: [a.input.workspaceId] };
      await assert.rejects(transaction(pool, db => enqueueAccountFleetJob(db, a.actor, input)), { code: "invalid_fleet_job" });
      const child = await enqueueFleetJob(pool, a.actor, input);
      await pool.query(sql!, [a.host.id]);
      const before = await snapshot(pool, a.host.id);
      const identity = reason === "fleet_source_conflict" && sql!.includes("credential_revision") ? { ...a.host, credentialRevision: 2 } : a.host;
      assert.deepEqual(await claimFleetJob(pool, identity, randomUUID()), { status: "blocked", reason });
      const after = await snapshot(pool, a.host.id);
      delete before.claims; delete after.claims;
      const childRow = (after.jobs as Record<string, unknown>[]).find(row => row.id === child.id)!;
      assert.ok(["queued", "cancelled"].includes(String(childRow.status))); assert.equal(childRow.lease_owner, null);
      before.jobs = (before.jobs as Record<string, unknown>[]).filter(row => row.id !== child.id);
      after.jobs = (after.jobs as Record<string, unknown>[]).filter(row => row.id !== child.id);
      assert.deepEqual(after, before);
      const hint = await transaction(pool, db => readFleetJob(db, a.input.sourceOperationId));
      assert.equal(hint.canRecover, false); assert.equal(hint.pendingRecovery, undefined);
    }
  });
  await t.test("waits on tenant authority before locking a host and rejects assignment drift", async () => {
    const a = await scene(pool);
    let pending: ReturnType<typeof recordFleetPendingObservation> | undefined;
    try {
      await transaction(pool, async db => {
        const { rows: [{ pid }] } = await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await db.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [a.organizationId]);
        pending = recordFleetPendingObservation(pool, a.host, a.input);
        void pending.catch(() => {});
        const deadline = performance.now() + 1_000;
        for (;;) {
          const waiting = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
            AND wait_event_type='Lock' AND $1::integer=ANY(pg_blocking_pids(pid)) AND strpos(query,'momo_organizations')>0`, [pid]);
          if (waiting.rowCount) break;
          assert.ok(performance.now() < deadline, "Observation did not wait for tenant authority");
          await delay(10);
        }
        await db.query("SELECT id FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE NOWAIT", [a.host.id]);
        await db.query("UPDATE momo_fleet_assignments SET reservation=$2::jsonb,deleted_at=clock_timestamp() WHERE workspace_id=$1", [a.input.workspaceId, JSON.stringify(a.reservation)]);
      });
      assert.ok(pending);
      assert.deepEqual(await pending, { status: "blocked", reason: "fleet_source_conflict" });
      assert.equal((await pool.query("SELECT registry_revision FROM momo_fleet_hosts WHERE id=$1", [a.host.id])).rows[0].registry_revision, "1");
      assert.equal((await pool.query("SELECT 1 FROM momo_fleet_pending_observations WHERE source_job_id=$1", [a.input.sourceOperationId])).rowCount, 0);
      await f.record("tenant-lock-order", { tenantLockObserved: true, hostLockAvailableWhileTenantBlocked: true, assignmentDriftRejected: true });
    } finally { if (pending) await Promise.allSettled([pending]); }
  });
  await t.test("HTTP observation and operator recovery keep current authentication and frozen source gates", async tc => {
    const mailbox = createMailbox(), config = { ...createTestConfig("http://127.0.0.1:1"), runtimeKey: randomBytes(32) };
    const server = createPlatformServer({ config, pool, sendMail: mailbox.sendMail, fleetDispatchEnabled: true });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
    config.origin = origin; config.allowedOrigins.splice(0, 1, origin);
    await f.record("http-listener", { pid: process.pid, port });
    tc.after(async () => {
      await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
      await f.record("http-listener-cleanup", { pid: process.pid, port, closed: !server.listening });
    });
    const authPost = (path: string, body: unknown) => fetch(origin + path, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
    const email = `pending-operator-${randomUUID()}@example.test`;
    assert.equal((await authPost("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).status, 200);
    const otp = mailbox.messages.find(message => message.to === email)?.text.match(/\b\d{8}\b/u)?.[0];
    assert.ok(otp);
    const login = await authPost("/api/auth/sign-in/email-otp", { email, otp });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
    const session = await (await fetch(origin + "/api/platform/v1/session", { headers: { cookie } })).json() as { user: { id: string } };
    const a = await scene(pool, true, session.user.id), prefix = "/api/platform/v1/internal/fleet";
    const path = `${prefix}/jobs/${a.input.sourceOperationId}/pending-observation`;
    const disabled = createPlatformServer({ config, pool, sendMail: mailbox.sendMail });
    await new Promise<void>(resolve => disabled.listen(0, "127.0.0.1", resolve));
    const disabledPort = (disabled.address() as AddressInfo).port;
    await f.record("disabled-http-listener", { pid: process.pid, port: disabledPort });
    tc.after(async () => {
      await new Promise<void>((resolve, reject) => { disabled.close(error => error ? reject(error) : resolve()); disabled.closeAllConnections(); });
      await f.record("disabled-http-listener-cleanup", { pid: process.pid, port: disabledPort, closed: !disabled.listening });
    });
    assert.equal((await fetch(`http://127.0.0.1:${disabledPort}${path}`, { method: "POST",
      headers: { authorization: `Bearer ${a.bearer}`, "content-type": "application/json" }, body: JSON.stringify(a.input) })).status, 503);
    const post = (body: unknown, extra: Record<string, string> = {}, route = path) => fetch(origin + route, { method: "POST",
      headers: { authorization: `Bearer ${a.bearer}`, "content-type": "application/json", ...extra }, body: JSON.stringify(body), redirect: "manual" });
    assert.equal((await post(a.input, { authorization: "Bearer invalid" })).status, 401);
    const forbiddenHeaders: Record<string, string>[] = [{ cookie }, { origin }];
    for (const extra of forbiddenHeaders) assert.equal((await post(a.input, extra)).status, 401);
    assert.equal((await post(a.input, { "content-type": "text/plain" })).status, 415);
    assert.equal((await post({ ignored: "x".repeat(5_000) })).status, 413);
    assert.equal((await fetch(origin + path, { headers: { authorization: `Bearer ${a.bearer}` } })).status, 404);
    assert.equal((await post(a.input, {}, path + "?ignored=1")).status, 400);
    assert.equal((await post({ ...a.input, sourceOperationId: randomUUID() })).status, 400);
    assert.equal((await post({ ...a.input, token: "extra" })).status, 400);
    const response = await post(a.input);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.has("set-cookie"), false);
    const observed = await response.json() as { status: string; observationSha256: string };
    assert.equal(observed.status, "observed");
    const endpoint = `/api/platform/v1/operations/fleet/jobs/${a.input.sourceOperationId}`;
    const details = await (await fetch(origin + endpoint, { headers: { cookie } })).json() as { job: { canRecover: boolean; pendingRecovery: unknown } };
    assert.equal(details.job.canRecover, true);
    assert.deepEqual(details.job.pendingRecovery, { expectedRevision: 2, sourceObservationSha256: observed.observationSha256 });
    const register = (body: unknown) => fetch(origin + "/api/platform/v1/operations/fleet/jobs", { method: "POST",
      headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
    const recovery = { requestId: randomUUID(), hostId: a.host.id, workspaceIds: [a.input.workspaceId], expectedRevision: 2,
      action: "recover", sourceOperationId: a.input.sourceOperationId, sourceObservationSha256: observed.observationSha256 };
    assert.equal((await register({ ...recovery, sourceObservationSha256: "f".repeat(64) })).status, 409);
    const registeredResponse = await register(recovery);
    assert.equal(registeredResponse.status, 202);
    const registered = await registeredResponse.json() as { job: { id: string } };
    assert.deepEqual(await (await register(recovery)).json(), registered);
    assert.equal((await register({ ...recovery, requestId: randomUUID() })).status, 409);
    const hidden = await (await fetch(origin + endpoint, { headers: { cookie } })).json() as { job: { canRecover: boolean; pendingRecovery?: unknown } };
    assert.equal(hidden.job.canRecover, false); assert.equal(hidden.job.pendingRecovery, undefined);
    const grantResponse = await post({ claimId: randomUUID() }, {}, `${prefix}/claim`);
    assert.equal(grantResponse.status, 200);
    const grant = await grantResponse.json() as { status: string; jobId: string; input: Record<string, unknown> };
    assert.equal(grant.status, "claimed"); assert.equal(grant.jobId, registered.job.id);
    assert.equal(grant.input.sourceObservationSha256, observed.observationSha256);
    assert.equal(grant.input.expectedRevision, 2);
    assert.equal((await pool.query("SELECT phase FROM momo_fleet_jobs WHERE id=$1", [a.input.sourceOperationId])).rows[0].phase, "recovery_delegated");
    const delegatedReplay = await register(recovery);
    assert.equal(delegatedReplay.status, 202);
    assert.equal(((await delegatedReplay.json()) as { job: { id: string } }).job.id, registered.job.id);
    assert.equal((await register({ ...recovery, sourceObservationSha256: "f".repeat(64) })).status, 409);
    assert.equal((await register({ ...recovery, requestId: randomUUID() })).status, 409);
    await f.record("http-recovery", { sourceJobId: a.input.sourceOperationId, recoveryJobId: registered.job.id,
      observed, hint: details.job.pendingRecovery, actualHttpOperatorRegistration: true, committedRegistrationReplayAfterDelegation: true,
      changedPayloadAndNewSiblingRefused: true, noConsoleButtonQualified: true });

    const b = await scene(pool), directory = await mkdtemp(join(f.evidenceDirectory, "tls-"));
    tc.after(() => rm(directory, { recursive: true, force: true }));
    const keyPath = join(directory, "key.pem"), certPath = join(directory, "cert.pem");
    await f.command("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath]);
    const cert = await readFile(certPath), dispatcher = new Agent({ connect: { ca: cert } });
    tc.after(() => dispatcher.close());
    let mode = "drop";
    const requestBodies: string[] = [];
    const tls = createSecureServer({ key: await readFile(keyPath), cert }, (request, response) => {
      void (async () => {
        const chunks: Buffer[] = []; for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString("utf8"); requestBodies.push(body);
        if (mode === "redirect") { response.writeHead(307, { location: origin }).end(); return; }
        if (mode === "oversize") { response.writeHead(200, { "content-type": "application/json" }).end(" ".repeat(262_145)); return; }
        if (mode === "stall") return;
        const upstream = await fetch(origin + request.url, { method: "POST", headers: { authorization: request.headers.authorization ?? "",
          "content-type": "application/json" }, body });
        const value = await upstream.json() as Record<string, unknown>;
        if (mode === "drop") { mode = "normal"; response.destroy(); return; }
        if (mode === "digest") value.observationSha256 = "f".repeat(64);
        if (mode === "vertex") value.claim = { revision: 2, sha256: "f".repeat(64) };
        response.writeHead(upstream.status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => tls.listen(0, "127.0.0.1", resolve));
    const tlsPort = (tls.address() as AddressInfo).port;
    tc.after(async () => {
      await new Promise<void>((resolve, reject) => { tls.close(error => error ? reject(error) : resolve()); tls.closeAllConnections(); });
      await f.record("tls-listener-cleanup", { pid: process.pid, port: tlsPort, closed: !tls.listening });
    });
    const fetchImpl: typeof fetch = (input, init) => fixtureFetch(String(input), { ...(init as Parameters<typeof fixtureFetch>[1]), dispatcher }) as unknown as Promise<Response>;
    const clientOptions = { platformOrigin: `https://127.0.0.1:${tlsPort}`, token: b.bearer, fetchImpl };
    const client = createFleetPlatformClient({ ...clientOptions, timeoutMs: 1_000 });
    await assert.rejects(client.observePendingProvision(b.input, b.host.credentialRevision), { code: "transport_failed", retryable: true });
    const delivered = await client.observePendingProvision(b.input, b.host.credentialRevision);
    assert.equal(delivered.status, "observed");
    if (delivered.status !== "observed") throw new Error("TLS observation missing");
    assert.equal(delivered.replay, true);
    for (const [next, code] of [["digest", "invalid_response"], ["vertex", "invalid_response"], ["oversize", "invalid_response"], ["redirect", "redirect_rejected"]]) {
      mode = next!;
      await assert.rejects(client.observePendingProvision(b.input, b.host.credentialRevision), { code });
    }
    mode = "stall";
    await assert.rejects(createFleetPlatformClient({ ...clientOptions, timeoutMs: 100 }).observePendingProvision(b.input, b.host.credentialRevision), { code: "deadline_exceeded" });
    const count = requestBodies.length;
    await assert.rejects(client.observePendingProvision({ ...b.input, path: "/etc/fleet.json" }, 1), { code: "invalid_request" });
    assert.equal(requestBodies.length, count);
    assert.equal(new Set(requestBodies).size, 1);
    await f.record("https-observation", { pid: process.pid, port: tlsPort, observation: delivered, requestCount: count,
      exactPayloadReplay: true, committedResponseDropped: true, digestMismatchRejected: true, vertexMismatchRejected: true,
      oversizedResponseRejected: true, redirectRejected: true, deadlineBounded: true });
  });
  await f.record("report", { prerequisiteOnly: true, actualPostgreSql: true, actualRegistrationClaimSeedAndDelegation: true,
    nativeLockMeasurement: false, httpWiring: true, recoverRegistrationObservationBinding: true, partialColdPreparationContinuation: false });
});
