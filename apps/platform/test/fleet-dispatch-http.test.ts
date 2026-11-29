import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import { createFleetCommandIdentity } from "../../../server/fleet-journal.ts";
import type { Pool } from "pg";
import { transaction } from "../src/database.ts";
import { enqueueFleetJob } from "../src/fleet-jobs.ts";
import { startRuntimePlatformFixture } from "./runtime-fixture.ts";

const prefix = "/api/platform/v1/internal/fleet";
const claimPath = `${prefix}/claim`;
const eventsPath = `${prefix}/events`;
const token = () => `momo_fleet_host_${randomBytes(32).toString("base64url")}`;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

async function registerHost(pool: Pool, name: string, actor: string) {
  const hostId = randomUUID(), generation = randomUUID(), bearer = token();
  const organizationId = randomUUID(), workspaceId = randomUUID();
  await transaction(pool, async db => {
    await db.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
      VALUES($1,$2,$3,$4,'arm64',$5)`, [hostId, generation, name, `${name}.example.test`, digest(bearer)]);
    await db.query("INSERT INTO momo_organizations(id,name) VALUES($1,$2)", [organizationId, name]);
    await db.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,$3,$3,'running')", [workspaceId, organizationId, `${name}-room`]);
    await db.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)", [workspaceId, organizationId, hostId, `${name}-room`]);
  });
  const job = await enqueueFleetJob(pool, actor, { requestId: randomUUID(), hostId, workspaceIds: [workspaceId], action: "suspend", expectedRevision: 1 });
  return { hostId, generation, bearer, workspaceId, job };
}

async function check(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.has("set-cookie"), false);
  assert.equal(response.headers.has("set-auth-token"), false);
  assert.equal(response.headers.has("access-control-allow-origin"), false);
  return await response.json();
}

function rawPost(origin: string, path: string, authorization: string | string[], payload: unknown): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const { host, hostname, port } = new URL(origin);
    const body = JSON.stringify(payload);
    const headers = ["host", host, "content-type", "application/json", "content-length", String(Buffer.byteLength(body)),
      ...(typeof authorization === "string" ? [authorization] : authorization).flatMap(value => ["authorization", value])];
    const req = request({ hostname, port, path, method: "POST", headers, signal: AbortSignal.timeout(3_000) }, res => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.once("error", reject);
    req.end(body);
  });
}

test("Fleet machine execution remains disabled in the default platform server", { timeout: 45_000 }, async t => {
  const fixture = await startRuntimePlatformFixture();
  t.after(() => fixture.close());
  for (const path of [claimPath, eventsPath]) {
    const result = await check(await fetch(fixture.platformOrigin + path, { method: "POST", headers: { authorization: `Bearer ${token()}` } }), 503);
    assert.equal(result.error.code, "fleet_dispatch_unavailable");
  }
});

test("Fleet machine HTTP binds the claim and its journal receipts to the authenticated host", { timeout: 60_000 }, async t => {
  const fixture = await startRuntimePlatformFixture({ fleetDispatchEnabled: true });
  t.after(() => fixture.close());
  const { pool, platformOrigin } = fixture;
  const actor = await fixture.login("fleet-machine-operator@example.test");
  await pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [actor.userId]);
  const a = await registerHost(pool, "alpha", actor.userId), b = await registerHost(pool, "bravo", actor.userId);
  const claimId = randomUUID();
  const post = (path: string, data: unknown, bearer?: string, extra?: Record<string, string>) => fetch(platformOrigin + path, {
    method: "POST", headers: { "content-type": "application/json", ...(bearer && { authorization: `Bearer ${bearer}` }), ...extra },
    body: JSON.stringify(data), redirect: "error", signal: AbortSignal.timeout(8_000),
  });

  for (const bearer of [undefined, token(), `omb_install_${"a".repeat(22)}.${"b".repeat(43)}`, `momo_runtime_${"c".repeat(43)}`]) {
    assert.equal((await check(await post(claimPath, { claimId }, bearer), 401)).error.code, "fleet_host_required");
  }
  await check(await post(claimPath, { claimId }, undefined, { cookie: actor.cookie, origin: platformOrigin }), 401);
  await check(await post(claimPath, { claimId }, a.bearer, { origin: platformOrigin }), 401);
  await check(await post(claimPath, { claimId }, a.bearer, { cookie: actor.cookie }), 401);
  assert.equal(await rawPost(platformOrigin, claimPath, [`Bearer ${a.bearer}`, `Bearer ${token()}`], { claimId }), 401);
  await check(await post(claimPath, { claimId, hostId: b.hostId }, a.bearer), 400);
  for (const path of [`${claimPath}?`, `${prefix}/./claim`]) {
    assert.equal(await rawPost(platformOrigin, path, `Bearer ${a.bearer}`, { claimId }), 400);
  }
  await check(await post(claimPath, { claimId }, a.bearer, { "content-type": "text/plain" }), 415);
  await check(await post(eventsPath, { value: "a".repeat(65_536) }, a.bearer), 413);
  await check(await fetch(platformOrigin + claimPath, { headers: { authorization: `Bearer ${a.bearer}` } }), 404);
  const unrelated = await fetch(`${platformOrigin}/api/platform/v1/operations/fleet/hosts`, { headers: { authorization: `Bearer ${a.bearer}` } });
  assert.equal(unrelated.status, 401);
  assert.equal((await pool.query("SELECT 1 FROM momo_fleet_claims")).rowCount, 0);

  await transaction(pool, async db => {
    await db.query("SELECT id FROM momo_workspaces WHERE id=$1 FOR UPDATE", [a.workspaceId]);
    const busy = await check(await post(claimPath, { claimId }, a.bearer), 503);
    assert.equal(busy.error.code, "fleet_dispatch_busy");
    const states = await db.query("SELECT state FROM momo_fleet_claims WHERE host_id=$1 AND claim_id=$2", [a.hostId, claimId]);
    assert.deepEqual(states.rows, [{ state: "pending" }]);
  });
  const grant = await check(await post(claimPath, { claimId }, a.bearer), 200);
  assert.equal(grant.status, "claimed");
  assert.equal(grant.jobId, a.job.id);
  assert.equal(grant.generation, a.generation);
  assert.equal(grant.claimId, claimId);
  assert.deepEqual(grant.input.workspaceIds, [a.workspaceId]);
  assert.deepEqual(await check(await post(claimPath, { claimId }, a.bearer), 200), grant);
  const otherGrant = await check(await post(claimPath, { claimId }, b.bearer), 200);
  assert.equal(otherGrant.jobId, b.job.id);
  assert.deepEqual(otherGrant.input.workspaceIds, [b.workspaceId]);

  const { hostId, workspaceIds, expectedRevision, action } = grant.input;
  const { inputSha256: commandDigest } = createFleetCommandIdentity({ version: 1, kind: "remote", operationId: grant.jobId,
    generation: grant.generation, hostId, workspaceIds, expectedRevision, action });
  const receipt = { kind: "succeeded", jobId: a.job.id, claimId, inputDigest: grant.inputDigest, commandDigest, workspaceId: null, sequence: 1 };
  assert.deepEqual(await check(await post(eventsPath, { ...receipt, commandDigest: digest("other fixture command") }, a.bearer), 200),
    { status: "blocked", reason: "fleet_receipt_conflict" });
  await check(await post(eventsPath, { ...receipt, hostId: a.hostId }, a.bearer), 400);
  assert.deepEqual(await check(await post(eventsPath, receipt, b.bearer), 200), { status: "blocked", reason: "fleet_receipt_conflict" });
  const replacement = token();
  await pool.query("UPDATE momo_fleet_hosts SET credential_hash=$2,credential_revision=2 WHERE id=$1", [a.hostId, digest(replacement)]);
  await check(await post(claimPath, { claimId }, a.bearer), 401);
  await check(await post(eventsPath, receipt, a.bearer), 401);
  assert.notEqual((await check(await post(claimPath, { claimId }, replacement), 200)).status, "claimed");
  assert.deepEqual(await check(await post(eventsPath, receipt, replacement), 200), { status: "accepted", sequence: 1, replay: false });
  assert.deepEqual(await check(await post(eventsPath, receipt, replacement), 200), { status: "accepted", sequence: 1, replay: true });
  assert.deepEqual(await check(await post(claimPath, { claimId: randomUUID() }, replacement), 200), { status: "finalization_required", jobId: a.job.id });
  const { rows: [state] } = await pool.query(`SELECT j.status, j.phase, w.status AS workspace_status,
    (SELECT count(*)::int FROM momo_fleet_events) AS events FROM momo_fleet_jobs j
    JOIN momo_workspaces w ON w.id=$2 WHERE j.id=$1`, [a.job.id, a.workspaceId]);
  assert.deepEqual(state, { status: "recovering", phase: "host_confirmed", workspace_status: "running", events: 1 });
  await pool.query("UPDATE momo_fleet_hosts SET revoked_at=clock_timestamp() WHERE id=$1", [a.hostId]);
  await check(await post(eventsPath, receipt, replacement), 401);
  assert.ok(fixture.evidenceDirectory);
  t.diagnostic(`owned HTTP fixture evidence ${fixture.evidenceDirectory}`);
  await fixture.recordEvidence({ event: "fleet_dispatch_http", hostQueuesIsolated: true, replayedReceiptRows: state.events,
    jobPhase: state.phase, unchangedWorkspaceStatus: state.workspace_status, revokedCredentialStatus: 401 });
});
