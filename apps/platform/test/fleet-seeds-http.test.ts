import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { transaction } from "../src/database.ts";
import { enqueueFleetJob } from "../src/fleet-jobs.ts";
import { expireFleetSeeds } from "../src/fleet-seeds.ts";
import { bindWorkspaceRuntime } from "../src/workspace-access.ts";
import { startRuntimePlatformFixture } from "./runtime-fixture.ts";

const prefix = "/api/platform/v1/internal/fleet";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const hostToken = () => `momo_fleet_host_${randomBytes(32).toString("base64url")}`;

async function register(pool: Pool, actor: string, name: string, action: "provision" | "resume" = "resume") {
  const hostId = randomUUID(), generation = randomUUID(), workspaceId = randomUUID(), organizationId = randomUUID(), bearer = hostToken();
  await transaction(pool, async db => {
    await db.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
      VALUES($1,$2,$3,$4,'arm64',$5)`, [hostId, generation, name, `${name}.example.test`, hash(bearer)]);
    await db.query("INSERT INTO momo_organizations(id,name) VALUES($1,$2)", [organizationId, name]);
    await db.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,$3,$3,$4)", [workspaceId, organizationId, `${name}-room`, action === "resume" ? "suspended" : "registered"]);
    await db.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)", [workspaceId, organizationId, hostId, `${name}-room`]);
  });
  const release = { version: "0.1.175", sourceCommit: "1".repeat(40), buildId: "fixture", architecture: "arm64", sha256: "2".repeat(64),
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.1.175/momobot-0.1.175-linux-arm64.tar.gz", bytes: 1, dataSchema: 1, readableSchemas: [1] };
  const job = await enqueueFleetJob(pool, actor, { requestId: randomUUID(), hostId, workspaceIds: [workspaceId], action, expectedRevision: 1,
    ...(action === "provision" ? { release } : {}) });
  return { hostId, generation, workspaceId, organizationId, bearer, job, claimId: randomUUID(), slug: `${name}-room` };
}

async function checked(response: Response, status: number) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.has("set-cookie"), false);
  assert.equal(response.headers.has("access-control-allow-origin"), false);
  return body;
}

function rawPost(origin: string, path: string, authorizations: string[], payload: unknown): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const { host, hostname, port } = new URL(origin), body = JSON.stringify(payload);
    const req = request({ hostname, port, path, method: "POST", signal: AbortSignal.timeout(3_000),
      headers: ["host", host, "content-type", "application/json", "content-length", String(Buffer.byteLength(body)),
        ...authorizations.flatMap(value => ["authorization", `Bearer ${value}`])] }, response => {
      response.resume(); response.once("end", () => resolve(response.statusCode));
    });
    req.once("error", reject); req.end(body);
  });
}

test("Fleet seeds stay unavailable behind the default dispatch gate", { timeout: 45_000 }, async t => {
  const fixture = await startRuntimePlatformFixture();
  t.after(() => fixture.close());
  const response = await fetch(`${fixture.platformOrigin}${prefix}/jobs/${randomUUID()}/seed`, { method: "POST" });
  assert.equal((await checked(response, 503)).error.code, "fleet_dispatch_unavailable");
});

test("Fleet seed HTTP preserves operation-bound preparation across delivery and ack response loss", { timeout: 60_000 }, async t => {
  const fixture = await startRuntimePlatformFixture({ fleetDispatchEnabled: true });
  t.after(() => fixture.close());
  const { pool, platformOrigin } = fixture;
  const actor = await fixture.login("seed-operator@example.test");
  await pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [actor.userId]);
  const a = await register(pool, actor.userId, "seedalpha"), b = await register(pool, actor.userId, "seedbravo", "provision");
  const post = (path: string, data: unknown, bearer = a.bearer, extra: Record<string, string> = {}) => fetch(platformOrigin + path, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}`, ...extra },
    body: JSON.stringify(data), signal: AbortSignal.timeout(8_000), redirect: "error",
  });
  const claim = await checked(await post(`${prefix}/claim`, { claimId: a.claimId }), 200);
  assert.equal(claim.status, "claimed");
  const path = `${prefix}/jobs/${a.job.id}/seed`;
  const input = { kind: "deliver", claimId: a.claimId, inputDigest: claim.inputDigest, workspaceId: a.workspaceId };
  await checked(await fetch(platformOrigin + path, { headers: { authorization: `Bearer ${a.bearer}` } }), 404);
  await checked(await post(path, input, a.bearer, { "content-type": "text/plain" }), 415);
  await checked(await post(path, { value: "a".repeat(2_048) }), 413);
  assert.equal(await rawPost(platformOrigin, path, [a.bearer, b.bearer], input), 401);
  for (const target of [`${path}?`, `${prefix}/jobs/ignored/../${a.job.id}/seed`]) assert.equal(await rawPost(platformOrigin, target, [a.bearer], input), 400);
  for (const extra of [{ cookie: actor.cookie }, { origin: platformOrigin }] as Record<string, string>[]) await checked(await post(path, input, a.bearer, extra), 401);
  for (const bearer of [hostToken(), `momo_runtime_${randomBytes(32).toString("base64url")}`, `omb_install_${"a".repeat(22)}.${"b".repeat(43)}`]) {
    await checked(await post(path, input, bearer), 401);
  }
  await checked(await post(path, { ...input, publicOrigin: "https://attacker.example" }), 400);
  await checked(await post(path, input, b.bearer), 409);
  await checked(await post(path, { ...input, workspaceId: b.workspaceId }), 409);
  await checked(await post(path, { ...input, claimId: randomUUID() }), 409);
  await checked(await post(path, { ...input, inputDigest: "0".repeat(64) }), 409);
  const lostResponse = await post(path, input);
  assert.equal(lostResponse.status, 200);
  await lostResponse.body?.cancel();
  const [first, retry] = await Promise.all([post(path, input).then(r => checked(r, 200)), post(path, input).then(r => checked(r, 200))]);
  assert.deepEqual(first, retry);
  assert.equal(first.status, "delivered");
  assert.equal(first.provision.workspaceId, a.workspaceId);
  assert.equal(first.provision.workspaceSlug, a.slug);
  assert.equal(first.provision.publicOrigin, `https://${a.slug}.seedalpha.example.test`);
  assert.equal(first.provision.createdAt, (await pool.query("SELECT created_at FROM momo_fleet_jobs WHERE id=$1", [a.job.id])).rows[0].created_at.toISOString());
  assert.match(first.token, /^momo_runtime_/u);
  const { rows: [state] } = await pool.query(`SELECT w.status,(SELECT count(*)::int FROM momo_runtime_bindings WHERE workspace_id=w.id) AS bindings,
    (SELECT count(*)::int FROM momo_audit_events WHERE action='workspace_runtime.bound' AND resource_id=$2) AS audits
    FROM momo_workspaces w WHERE w.id=$1`, [a.workspaceId, first.provision.bindingId]);
  assert.deepEqual(state, { status: "provisioning", bindings: 1, audits: 1 });
  const rawRows = JSON.stringify((await pool.query("SELECT * FROM momo_fleet_seeds WHERE job_id=$1", [a.job.id])).rows);
  assert.equal(rawRows.includes(first.token), false);
  assert.equal(JSON.stringify((await pool.query("SELECT input_payload,checkpoint FROM momo_fleet_jobs WHERE id=$1", [a.job.id])).rows).includes(first.token), false);
  const ack = { ...input, kind: "ack", credentialRef: first.provision.credentialRef, bindingId: first.provision.bindingId };
  await checked(await post(path, { ...ack, bindingId: randomUUID() }), 409);
  const ackLostResponse = await post(path, ack);
  assert.equal(ackLostResponse.status, 200);
  await ackLostResponse.body?.cancel();
  assert.deepEqual(await checked(await post(path, ack), 200), { status: "acknowledged", credentialRef: first.provision.credentialRef });
  assert.equal((await checked(await post(path, input), 409)).error.code, "fleet_seed_consumed");
  assert.deepEqual((await pool.query("SELECT state,sealed_token FROM momo_fleet_seeds WHERE job_id=$1", [a.job.id])).rows,
    [{ state: "acknowledged", sealed_token: null }]);
  await assert.rejects(pool.query("UPDATE momo_fleet_seeds SET state='pending',sealed_token=repeat('a',128),acknowledged_at=NULL WHERE job_id=$1", [a.job.id]), { code: "23514" });
  assert.deepEqual((await pool.query("SELECT status FROM momo_workspaces WHERE id=$1", [a.workspaceId])).rows, [{ status: "provisioning" }]);
  const provisionClaim = await checked(await post(`${prefix}/claim`, { claimId: b.claimId }, b.bearer), 200);
  const provisionInput = { kind: "deliver", claimId: b.claimId, inputDigest: provisionClaim.inputDigest, workspaceId: b.workspaceId };
  assert.equal((await checked(await post(`${prefix}/jobs/${b.job.id}/seed`, provisionInput, b.bearer), 200)).provision.workspaceId, b.workspaceId);
  await fixture.recordEvidence({ event: "fleet_seed_delivery", responseLossRetry: true, concurrentRetry: true, bindingCount: state.bindings,
    installationAckReplay: true, ciphertextDestroyed: true, workspaceStatus: state.status, hostExecutionQualified: false });
  t.diagnostic(`owned seed HTTP fixture evidence ${fixture.evidenceDirectory}`);
});

test("Fleet seed expiry commits credential revocation and bounded cleanup never revokes a replacement binding", { timeout: 60_000 }, async t => {
  const fixture = await startRuntimePlatformFixture({ fleetDispatchEnabled: true, runtimeSnapshots: true });
  t.after(() => fixture.close());
  const { pool, platformOrigin } = fixture;
  const actor = await fixture.login("seed-expiry-operator@example.test");
  await pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [actor.userId]);
  const post = (path: string, data: unknown, bearer: string) => fetch(platformOrigin + path, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(data), signal: AbortSignal.timeout(8_000) });
  const runtimeSelf = (bearer: string) => fetch(`${platformOrigin}/api/platform/v1/runtime/self`, { headers: { authorization: `Bearer ${bearer}` } });
  async function prepared(name: string) {
    const target = await register(pool, actor.userId, name);
    const claim = await checked(await post(`${prefix}/claim`, { claimId: target.claimId }, target.bearer), 200);
    const input = { kind: "deliver", claimId: target.claimId, inputDigest: claim.inputDigest, workspaceId: target.workspaceId };
    const path = `${prefix}/jobs/${target.job.id}/seed`;
    const delivered = await checked(await post(path, input, target.bearer), 200);
    assert.equal((await runtimeSelf(delivered.token)).status, 200);
    return { ...target, path, input, delivered };
  }
  const expired = await prepared("seedexpired");
  await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [expired.job.id]);
  assert.equal((await checked(await post(expired.path, expired.input, expired.bearer), 409)).error.code, "fleet_seed_expired");
  assert.equal((await runtimeSelf(expired.delivered.token)).status, 401);
  assert.deepEqual((await pool.query("SELECT state,sealed_token FROM momo_fleet_seeds WHERE job_id=$1", [expired.job.id])).rows,
    [{ state: "expired", sealed_token: null }]);
  assert.equal((await checked(await post(expired.path, expired.input, expired.bearer), 409)).error.code, "fleet_seed_expired");

  const ttl = await prepared("seedttl");
  await pool.query("UPDATE momo_fleet_seeds SET expires_at=clock_timestamp()-interval '1 second' WHERE job_id=$1", [ttl.job.id]);
  assert.equal(await expireFleetSeeds(pool), 1);
  assert.equal((await runtimeSelf(ttl.delivered.token)).status, 401);
  assert.equal((await checked(await post(ttl.path, ttl.input, ttl.bearer), 409)).error.code, "fleet_seed_expired");

  const replaced = await prepared("seedreplaced");
  const replacement = await transaction(pool, db => bindWorkspaceRuntime(db, { kind: "operator", id: actor.userId }, replaced.workspaceId,
    replaced.delivered.provision.publicOrigin));
  assert.equal(await expireFleetSeeds(pool), 1);
  assert.equal((await runtimeSelf(replaced.delivered.token)).status, 401);
  assert.equal((await runtimeSelf(replacement.token)).status, 200);
  assert.equal((await checked(await post(replaced.path, replaced.input, replaced.bearer), 409)).error.code, "fleet_seed_revoked");

  const rotated = await prepared("seedrotated");
  const nextBearer = hostToken();
  await pool.query("UPDATE momo_fleet_hosts SET credential_hash=$2,credential_revision=credential_revision+1 WHERE id=$1", [rotated.hostId, hash(nextBearer)]);
  await checked(await post(rotated.path, rotated.input, rotated.bearer), 401);
  await checked(await post(rotated.path, rotated.input, nextBearer), 409);
  assert.equal(await expireFleetSeeds(pool), 1);
  assert.equal((await runtimeSelf(rotated.delivered.token)).status, 401);

  const corrupt = await prepared("seedcorrupt");
  await pool.query("UPDATE momo_fleet_seeds SET sealed_token=repeat('a',128) WHERE job_id=$1", [corrupt.job.id]);
  assert.equal((await checked(await post(corrupt.path, corrupt.input, corrupt.bearer), 409)).error.code, "fleet_seed_revoked");
  assert.equal((await runtimeSelf(corrupt.delivered.token)).status, 401);

  const revoked = await prepared("seedrevoked");
  await pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [actor.userId]);
  assert.equal((await checked(await post(revoked.path, revoked.input, revoked.bearer), 403)).error.code, "operator_required");
  assert.equal((await runtimeSelf(revoked.delivered.token)).status, 401);
  assert.equal(await expireFleetSeeds(pool), 0);
  await fixture.recordEvidence({ event: "fleet_seed_cleanup", leaseExpiryRevocationCommitted: true, ttlCiphertextDestroyed: true,
    hostRotationRejected: true, supersededBindingPreserved: true, ciphertextTamperingRevoked: true, operatorRevocationCommitted: true,
    automaticActivation: false });
  t.diagnostic(`owned seed expiry fixture evidence ${fixture.evidenceDirectory}`);
});

test("Fleet seed preparation rolls back atomically and locks tenant authority before its host", { timeout: 60_000 }, async t => {
  const fixture = await startRuntimePlatformFixture({ fleetDispatchEnabled: true });
  t.after(() => fixture.close());
  const { pool, platformOrigin } = fixture;
  const actor = await fixture.login("seed-atomic-operator@example.test");
  await pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [actor.userId]);
  const post = (path: string, data: unknown, bearer: string) => fetch(platformOrigin + path, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(data), signal: AbortSignal.timeout(8_000) });
  async function target(name: string) {
    const a = await register(pool, actor.userId, name);
    const claim = await checked(await post(`${prefix}/claim`, { claimId: a.claimId }, a.bearer), 200);
    return { ...a, path: `${prefix}/jobs/${a.job.id}/seed`, input: { kind: "deliver", claimId: a.claimId, inputDigest: claim.inputDigest, workspaceId: a.workspaceId } };
  }
  const atomic = await target("seedatomic");
  const state = async () => (await pool.query(`SELECT w.status,
    (SELECT count(*)::int FROM momo_runtime_bindings WHERE workspace_id=w.id) AS bindings,
    (SELECT count(*)::int FROM momo_fleet_seeds WHERE workspace_id=w.id) AS seeds,
    (SELECT count(*)::int FROM momo_runtime_snapshot_heads WHERE workspace_id=w.id) AS heads,
    (SELECT count(*)::int FROM momo_audit_events WHERE organization_id=w.organization_id) AS audits
    FROM momo_workspaces w WHERE w.id=$1`, [atomic.workspaceId])).rows[0];
  const before = await state();
  await pool.query(`CREATE FUNCTION fleet_fixture_refuse_seed() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture seed insertion failure'; END; $$;
    CREATE TRIGGER fixture_refuse_seed BEFORE INSERT ON momo_fleet_seeds FOR EACH ROW EXECUTE FUNCTION fleet_fixture_refuse_seed()`);
  try {
    await checked(await post(atomic.path, atomic.input, atomic.bearer), 500);
    assert.deepEqual(await state(), before);
  } finally { await pool.query("DROP TRIGGER fixture_refuse_seed ON momo_fleet_seeds"); }
  await checked(await post(atomic.path, atomic.input, atomic.bearer), 200);
  assert.equal((await state()).bindings, 1);

  const waiting = await target("seedwaiting");
  const old = await transaction(pool, async db => {
    await db.query("UPDATE momo_workspaces SET status='registered' WHERE id=$1", [waiting.workspaceId]);
    const result = await bindWorkspaceRuntime(db, { kind: "operator", id: actor.userId }, waiting.workspaceId, `https://${waiting.slug}.seedwaiting.example.test`);
    await db.query("UPDATE momo_workspaces SET status='suspended' WHERE id=$1", [waiting.workspaceId]);
    return result;
  });
  const barrier = await pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await barrier.query("BEGIN");
    const { rows: [{ pid }] } = await barrier.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await barrier.query("SELECT id FROM momo_runtime_bindings WHERE id=$1 FOR UPDATE", [old.bindingId]);
    pending = post(waiting.path, waiting.input, waiting.bearer);
    let reached = false;
    for (let attempt = 0; attempt < 75; attempt++) {
      reached = (await pool.query(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))`, [pid])).rowCount! > 0;
      if (reached) break;
      await delay(10);
    }
    assert.equal(reached, true, "Seed preparation did not reach the runtime binding authority barrier");
    await transaction(pool, db => db.query("SELECT id FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE NOWAIT", [waiting.hostId]));
    await barrier.query("ROLLBACK");
    const delivered = await checked(await pending, 200);
    assert.notEqual(delivered.provision.bindingId, old.bindingId);
    assert.deepEqual((await pool.query("SELECT count(*)::int AS active FROM momo_runtime_bindings WHERE workspace_id=$1 AND revoked_at IS NULL", [waiting.workspaceId])).rows, [{ active: 1 }]);
  } finally {
    try { await barrier.query("ROLLBACK"); } finally { barrier.release(); await pending?.catch(() => {}); }
  }
  await fixture.recordEvidence({ event: "fleet_seed_atomicity", insertionFailureRolledBack: true, exactRequestRetryCreatedOneBinding: true,
    runtimeBindingAuthorityBeforeHost: true, replacementLeftOneActiveBinding: true });
  t.diagnostic(`owned seed atomic fixture evidence ${fixture.evidenceDirectory}`);
});
