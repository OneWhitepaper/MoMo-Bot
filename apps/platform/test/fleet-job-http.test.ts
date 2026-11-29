import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import type { Pool } from "pg";
import { enqueueFleetJob } from "../src/fleet-jobs.ts";
import { operatorFixture } from "./operator-console-fixture.ts";
import { fixtureJson } from "./runtime-fixture.ts";

const jobsPath = "/api/platform/v1/operations/fleet/jobs";

async function fleetState(pool: Pool) {
  return (await pool.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM momo_fleet_hosts h) AS hosts,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY workspace_id) FROM momo_fleet_assignments a) AS assignments,
    (SELECT jsonb_agg(to_jsonb(j) ORDER BY id) FROM momo_fleet_jobs j) AS jobs,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY job_id, position) FROM momo_fleet_job_targets t) AS targets,
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY job_id) FROM momo_fleet_outbox o) AS outbox,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY host_id, generation, sequence) FROM momo_fleet_events e) AS events,
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY id) FROM momo_workspaces w) AS workspaces,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM momo_audit_events a) AS audit`)).rows[0];
}

async function checked(response: Response, status: number, code?: string) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), status === 200 ? "private, no-store" : "no-store");
  if (!code) return;
  const payload: unknown = await response.json();
  assert.deepEqual(Object.keys(payload as object), ["error"]);
  assert.equal((payload as { error: { code: string } }).error.code, code);
}

function rawGet(origin: string, path: string, cookie: string, body = ""): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const incoming = request(origin, { path, method: "GET", headers: { cookie, "content-length": Buffer.byteLength(body) } }, response => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
      response.on("error", reject);
    });
    incoming.setTimeout(5_000, () => incoming.destroy(new Error("Fixture response timed out.")));
    incoming.on("error", reject);
    incoming.end(body);
  });
}

test("Fleet job detail is a private read of the registered job, gated by current operator authority", { timeout: 75_000 }, async t => {
  const f = await operatorFixture();
  t.after(async () => {
    await f.close();
    const entries = (await readFile(join(f.evidenceDirectory, "evidence.jsonl"), "utf8")).trim().split("\n").map(row => JSON.parse(row));
    const started = entries.find(row => row.event === "container_started");
    const removed = entries.find(row => row.event === "container_removed");
    const listener = entries.find(row => row.event === "server_started");
    const closed = entries.find(row => row.event === "server_closed");
    assert.match(started?.containerId ?? "", /^[a-f0-9]{64}$/u);
    assert.equal(removed?.containerId, started.containerId);
    assert.equal(listener?.port, Number(new URL(f.platformOrigin).port));
    assert.equal(listener.pid, process.pid);
    assert.deepEqual(closed, { ...listener, event: "server_closed" });
    t.diagnostic(`owned PostgreSQL fixture ${started.containerId}`);
    t.diagnostic(`owned HTTP fixture PID ${listener.pid} port ${listener.port}`);
  });
  const { pool } = f;
  const hostId = randomUUID(), generation = randomUUID(), credential = createHash("sha256").update(randomUUID()).digest("hex");
  await pool.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
    VALUES($1,$2,'Fleet HTTP fixture','fleet-http.example.test','x64',$3)`, [hostId, generation, credential]);
  for (const workspace of [f.alpha, f.beta]) {
    await pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [workspace.id]);
    await pool.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)",
      [workspace.id, workspace.organizationId, hostId, workspace.slug]);
  }
  const workspaceIds = [f.alpha.id, f.beta.id].sort().reverse();
  const release = { version: "0.2.0", sourceCommit: "a".repeat(40), buildId: "fixture-projection", architecture: "x64",
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.2.0/momobot-0.2.0-linux-x64.tar.gz",
    sha256: "b".repeat(64), bytes: 1024, dataSchema: 3, readableSchemas: [2, 3] };
  const registered = await enqueueFleetJob(pool, f.operator.userId,
    { requestId: randomUUID(), hostId, workspaceIds, expectedRevision: 1, action: "upgrade", release });
  const endpoint = `${jobsPath}/${registered.id}`;
  const headers = { cookie: f.operator.cookie };
  const read = (path = endpoint) => f.request(path, { headers });
  const before = await fleetState(pool);
  const response = await read();
  await checked(response, 200);
  assert.deepEqual(await response.json(), { job: { id: registered.id, hostId, workspaceIds, action: "upgrade", status: "queued",
    currentWorkspaceId: null, phase: "queued", errorCode: null, canRecover: false, canRollback: false,
    createdAt: registered.createdAt, updatedAt: registered.updatedAt } });

  await checked(await f.request(endpoint), 401, "sign_in_required");
  for (const actor of [f.owner, f.admin, f.member, f.other]) await checked(await f.request(endpoint, { headers: { cookie: actor.cookie } }), 403, "operator_required");
  for (const path of [`${jobsPath}/${randomUUID()}`, `${jobsPath}/not-a-uuid`, `${jobsPath}/A0000000-0000-4000-8000-000000000000`,
    `${jobsPath}/%2fprivate`, `${endpoint}/`, jobsPath]) await checked(await read(path), 404, "not_found");
  for (const suffix of ["?include=input", "?limit=1&limit=2", "?&&"]) await checked(await read(endpoint + suffix), 400, "invalid_request");
  assert.equal(await rawGet(f.platformOrigin, endpoint + "?", f.operator.cookie), 400);
  assert.equal(await rawGet(f.platformOrigin, endpoint, f.operator.cookie, "x"), 400);
  await checked(await f.request(endpoint, { method: "HEAD", headers }), 404);
  await checked(await f.request(endpoint, fixtureJson({ action: "suspend" }, headers)), 404, "not_found");
  for (const method of ["PATCH", "DELETE"]) await checked(await f.request(endpoint, { method, headers }), 404, "not_found");
  assert.deepEqual(await fleetState(pool), before);

  await f.changeOperator(f.operator.userId, false);
  const revoked = await fleetState(pool);
  await checked(await read(), 403, "operator_required");
  assert.deepEqual(await fleetState(pool), revoked);
});


test("Fleet workspace progress is readable only by current workspace readers and omits host and batch details", { timeout: 75_000 }, async t => {
  const f = await operatorFixture();
  t.after(() => f.close());
  const endpoint = `/workspaces/${f.alpha.id}/operation`;
  const hostId = randomUUID(), generation = randomUUID();
  const credential = createHash("sha256").update(randomUUID()).digest("hex");
  await f.pool.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
    VALUES($1,$2,'Fleet workspaces fixture','fleet-progress.example.test','x64',$3)`, [hostId, generation, credential]);
  for (const workspace of [f.alpha, f.beta]) {
    await f.pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [workspace.id]);
    await f.pool.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)",
      [workspace.id, workspace.organizationId, hostId, workspace.slug]);
  }
  const empty = await f.get(endpoint, f.owner);
  await checked(empty, 200);
  assert.deepEqual(await empty.json(), { operation: null });
  const release = { version: "0.2.0", sourceCommit: "a".repeat(40), buildId: "fixture-operation", architecture: "x64",
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.2.0/momobot-0.2.0-linux-x64.tar.gz",
    sha256: "b".repeat(64), bytes: 1024, dataSchema: 3, readableSchemas: [2, 3] };
  const queued = await enqueueFleetJob(f.pool, f.operator.userId, { requestId: randomUUID(), hostId, expectedRevision: 1,
    action: "upgrade", workspaceIds: [f.alpha.id, f.beta.id], release });
  for (const actor of [f.other, f.operator, f.member]) await checked(await f.get(endpoint, actor), 404, "workspace_not_found");
  await checked(await f.request(`/api/platform/v1${endpoint}`), 401, "sign_in_required");
  await checked(await f.get(endpoint + "?include=host", f.owner), 400, "invalid_request");
  await f.pool.query("INSERT INTO momo_workspace_members(workspace_id,user_id,role) VALUES($1,$2,'member')", [f.alpha.id, f.member.userId]);
  const progress = { scope: "batch", action: "upgrade", status: "queued", updatedAt: queued.updatedAt };
  for (const actor of [f.owner, f.admin, f.member]) {
    const response = await f.get(endpoint, actor);
    await checked(response, 200);
    assert.deepEqual(await response.json(), { operation: progress });
  }
  const ownJob = await enqueueFleetJob(f.pool, f.operator.userId, { requestId: randomUUID(), hostId, expectedRevision: 1,
    action: "suspend", workspaceIds: [f.alpha.id] });
  assert.deepEqual(await (await f.get(endpoint, f.owner)).json(), {
    operation: progress,
  });
  await f.pool.query("UPDATE momo_fleet_jobs SET status='running',phase='claimed',updated_at=clock_timestamp() WHERE id=$1", [ownJob.id]);
  const active = (await f.pool.query("SELECT updated_at FROM momo_fleet_jobs WHERE id=$1", [ownJob.id])).rows[0];
  assert.deepEqual(await (await f.get(endpoint, f.owner)).json(), {
    operation: { scope: "workspace", action: "suspend", status: "running", phase: "claimed", errorCode: null, updatedAt: active.updated_at.toISOString() },
  });
  await f.pool.query("UPDATE momo_fleet_jobs SET status='cancelled',phase='dispatch_refused',error_code='operator_required',updated_at=clock_timestamp() WHERE id=$1", [ownJob.id]);
  assert.deepEqual(await (await f.get(endpoint, f.owner)).json(), { operation: progress });
  assert.deepEqual(await (await f.get(`/workspaces/${f.beta.id}/operation`, f.other)).json(), { operation: progress });
  await f.pool.query(`UPDATE momo_fleet_jobs SET status='running',phase='host_in_progress',current_workspace_id=$2,
    error_code='health_failed',updated_at=clock_timestamp() WHERE id=$1`, [queued.id, f.beta.id]);
  const batch = (await f.pool.query("SELECT updated_at FROM momo_fleet_jobs WHERE id=$1", [queued.id])).rows[0];
  const batchProgress = { ...progress, status: "running", updatedAt: batch.updated_at.toISOString() };
  for (const [workspaceId, actor] of [[f.alpha.id, f.owner], [f.beta.id, f.other]] as const) {
    assert.deepEqual(await (await f.get(`/workspaces/${workspaceId}/operation`, actor)).json(), { operation: batchProgress });
  }
  await f.pool.query("UPDATE momo_fleet_jobs SET status='succeeded',phase='complete',updated_at=clock_timestamp() WHERE id=$1", [queued.id]);
  const terminal = (await f.pool.query("SELECT updated_at FROM momo_fleet_jobs WHERE id=$1", [ownJob.id])).rows[0];
  const before = await fleetState(f.pool);
  assert.deepEqual(await (await f.get(endpoint, f.owner)).json(), {
    operation: { scope: "workspace", action: "suspend", status: "cancelled", phase: "dispatch_refused", errorCode: "operator_required", updatedAt: terminal.updated_at.toISOString() },
  });
  await f.pool.query("DELETE FROM momo_workspace_members WHERE workspace_id=$1 AND user_id=$2", [f.alpha.id, f.member.userId]);
  await checked(await f.get(endpoint, f.member), 404, "workspace_not_found");
  await f.pool.query("DELETE FROM momo_memberships WHERE organization_id=$1 AND user_id=$2", [f.alpha.organizationId, f.admin.userId]);
  await checked(await f.get(endpoint, f.admin), 404, "workspace_not_found");
  assert.deepEqual(await fleetState(f.pool), before);
});
