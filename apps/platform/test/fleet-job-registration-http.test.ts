import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { request } from "node:http";
import { test } from "node:test";
import type { FleetJobSummary } from "@momo/platform-contracts";
import type { Pool } from "pg";
import { fixtureAccountWorkspace, fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";

const jobsPath = "/api/platform/v1/operations/fleet/jobs";

async function registrationFixture(fleetDispatchEnabled?: boolean) {
  const fixture = await startRuntimePlatformFixture({ fleetDispatchEnabled });
  try {
    const [operator, owner] = await Promise.all([fixture.login("fleet-register-operator@example.test"), fixture.login("fleet-register-owner@example.test")]);
    await fixture.pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [operator.userId]);
    const alpha = await fixtureAccountWorkspace(fixture, owner.cookie);
    const hostId = randomUUID(), otherHostId = randomUUID();
    const hostCredential = `momo_fleet_host_${randomBytes(32).toString("base64url")}`;
    for (const [id, domain, credential] of [[hostId, "alpha", hostCredential], [otherHostId, "bravo", randomUUID()]]) {
      await fixture.pool.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
        VALUES($1,$2,$3,$4,'x64',$5)`, [id, randomUUID(), domain, `${domain}.example.test`, createHash("sha256").update(credential).digest("hex")]);
    }
    await fixture.pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [alpha.id]);
    await fixture.pool.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)", [alpha.id, alpha.organizationId, hostId, alpha.slug]);
    const input = { requestId: randomUUID(), hostId, workspaceIds: [alpha.id], expectedRevision: 1, action: "suspend" };
    const post = (body: unknown, cookie = operator.cookie, path = jobsPath) => fixture.request(path, fixtureJson(body, cookie ? { cookie } : {}));
    return { ...fixture, operator, owner, alpha, otherHostId, hostCredential, input, post };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

async function registeredRows(pool: Pool) {
  return (await pool.query(`SELECT
    (SELECT COALESCE(jsonb_agg(to_jsonb(j) ORDER BY id),'[]') FROM momo_fleet_jobs j) AS jobs,
    (SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY job_id, position),'[]') FROM momo_fleet_job_targets t) AS targets,
    (SELECT COALESCE(jsonb_agg(to_jsonb(o) ORDER BY job_id),'[]') FROM momo_fleet_outbox o) AS outbox,
    (SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY id),'[]') FROM momo_audit_events e WHERE action='fleet.job_queued') AS audit`)).rows[0];
}

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  const payload = await response.json();
  assert.deepEqual(Object.keys(payload), ["error"]);
  assert.equal(payload.error.code, code);
}

function rawPost(origin: string, path: string, cookie: string, payload: unknown): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const incoming = request(origin, { method: "POST", path, signal: AbortSignal.timeout(5_000),
      headers: { origin, cookie, "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, response => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
      response.once("error", reject);
    });
    incoming.once("error", reject);
    incoming.end(body);
  });
}

test("Fleet account registration stays unavailable on the default server", { timeout: 75_000 }, async t => {
  const f = await registrationFixture();
  t.after(() => f.close());
  await expectError(await f.post(f.input), 404, "not_found");
  await expectError(await f.request(`/api/platform/v1/operations/fleet/targets/${f.alpha.id}`, { headers: { cookie: f.operator.cookie } }), 404, "not_found");
  assert.deepEqual(await registeredRows(f.pool), { jobs: [], targets: [], outbox: [], audit: [] });
});

test("Fleet account registration uses current operator authority and commits one sanitized job per request", { timeout: 75_000 }, async t => {
  const f = await registrationFixture(true);
  t.after(() => f.close());
  const { input, pool, operator } = f;
  const empty = await registeredRows(pool);
  await expectError(await f.post(input, ""), 401, "sign_in_required");
  await expectError(await f.request(jobsPath, fixtureJson(input, { authorization: `Bearer ${f.hostCredential}` })), 401, "sign_in_required");
  await expectError(await fetch(f.platformOrigin + jobsPath, fixtureJson(input, { cookie: operator.cookie })), 403, "origin_required");
  await expectError(await f.post(input, f.owner.cookie), 403, "operator_required");
  await expectError(await f.post({ ...input, hostId: f.otherHostId }), 409, "fleet_assignment_conflict");
  await expectError(await f.post({ ...input, expectedRevision: 2 }), 409, "fleet_revision_conflict");
  await expectError(await f.post({ ...input, action: "resume" }), 409, "fleet_lifecycle_conflict");
  assert.deepEqual(await registeredRows(pool), empty);

  const responses = await Promise.all([f.post(input), f.post(input)]);
  const results = await Promise.all(responses.map(async response => {
    assert.equal(response.status, 202, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return await response.json() as { job: FleetJobSummary };
  }));
  const { job } = results[0];
  assert.match(job.id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
  assert.equal(new Date(job.createdAt).toISOString(), job.createdAt);
  assert.equal(new Date(job.updatedAt).toISOString(), job.updatedAt);
  const projection = { job: { id: job.id, hostId: input.hostId, workspaceIds: input.workspaceIds, action: "suspend", status: "queued",
    currentWorkspaceId: null, phase: "queued", errorCode: null, canRecover: false, canRollback: false,
    createdAt: job.createdAt, updatedAt: job.updatedAt } };
  assert.deepEqual(results, [projection, projection]);
  const detail = await f.request(`${jobsPath}/${job.id}`, { headers: { cookie: operator.cookie } });
  assert.equal(detail.status, 200);
  assert.deepEqual(await detail.json(), projection);

  const registered = await registeredRows(pool);
  assert.equal(registered.jobs.length, 1);
  assert.equal(registered.jobs[0].id, job.id);
  assert.equal(new Date(registered.jobs[0].created_at).toISOString(), job.createdAt);
  assert.equal(new Date(registered.jobs[0].updated_at).toISOString(), job.updatedAt);
  assert.equal(registered.jobs[0].actor_user_id, operator.userId);
  assert.deepEqual(registered.jobs[0].input_payload, input);
  assert.deepEqual(registered.targets.map(({ job_id, workspace_id, position }: Record<string, unknown>) => [job_id, workspace_id, position]), [[job.id, f.alpha.id, 0]]);
  assert.deepEqual(registered.outbox.map(({ job_id }: Record<string, unknown>) => job_id), [job.id]);
  assert.deepEqual(registered.audit.map(({ organization_id, actor_user_id, resource_id }: Record<string, unknown>) => [organization_id, actor_user_id, resource_id]),
    [[f.alpha.organizationId, operator.userId, job.id]]);
  await expectError(await f.post({ ...input, action: "retain" }), 409, "fleet_request_conflict");
  await pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [operator.userId]);
  await expectError(await f.post(input), 403, "operator_required");
  await pool.query("UPDATE momo_platform_operators SET revoked_at=NULL WHERE user_id=$1", [operator.userId]);
  await pool.query(`UPDATE "session" SET "expiresAt"=clock_timestamp()-interval '1 minute' WHERE "userId"=$1`, [operator.userId]);
  await expectError(await f.post(input), 401, "sign_in_required");
  assert.deepEqual(await registeredRows(pool), registered);
});

test("Fleet account registration rejects aliases, oversized bodies and untrusted job input", { timeout: 75_000 }, async t => {
  const f = await registrationFixture(true);
  t.after(() => f.close());
  const { input, pool, operator } = f;
  const release = { version: "0.2.0", sourceCommit: "a".repeat(40), buildId: "fixture-artifact", architecture: "x64",
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.2.0/momobot-0.2.0-linux-x64.tar.gz",
    sha256: "b".repeat(64), bytes: 1, dataSchema: 1, readableSchemas: [1] };
  for (const body of [{ ...input, path: "/fixture/path" }, { ...input, release }, { ...input, url: release.url, sha256: release.sha256 },
    { ...input, action: "upgrade", release }, { ...input, action: "provision", release }, { ...input, action: "restart" },
    { ...input, action: "recover", sourceOperationId: randomUUID() }, { ...input, action: "rollback", sourceOperationId: randomUUID() },
    { ...input, workspaceIds: [f.alpha.id, f.alpha.id] }, { ...input, expectedRevision: "1" }]) {
    await expectError(await f.post(body), 400, "invalid_fleet_job");
  }
  for (const suffix of ["?anything=1", "?"]) assert.equal(await rawPost(f.platformOrigin, jobsPath + suffix, operator.cookie, input), 400);
  const prefix = jobsPath.slice(0, jobsPath.lastIndexOf("/") + 1);
  for (const path of [`${prefix}./jobs`, `${prefix}somewhere/../jobs`, `${prefix}%2e/jobs`]) {
    assert.equal(await rawPost(f.platformOrigin, path, operator.cookie, input), 400);
  }
  await expectError(await f.post(input, operator.cookie, jobsPath + "/"), 404, "not_found");
  await expectError(await f.request(jobsPath, { headers: { cookie: operator.cookie } }), 404, "not_found");
  await expectError(await f.post({ ...input, padding: "a".repeat(65_536) }), 413, "body_too_large");
  const postMalformed = (contentType: string) => f.request(jobsPath, { method: "POST", headers: { cookie: operator.cookie, "content-type": contentType }, body: "{" });
  await expectError(await postMalformed("application/json"), 400, "invalid_json");
  await expectError(await postMalformed("text/plain"), 415, "json_required");
  assert.deepEqual(await registeredRows(pool), { jobs: [], targets: [], outbox: [], audit: [] });
});


test("Fleet operator target reports only the current assignment and actions allowed at registration", { timeout: 75_000 }, async t => {
  const f = await registrationFixture(true);
  t.after(() => f.close());
  const targetPath = `/api/platform/v1/operations/fleet/targets/${f.alpha.id}`;
  const get = (path = targetPath, cookie: string | null = f.operator.cookie) => f.request(path, { headers: cookie ? { cookie } : {} });
  await expectError(await get(targetPath, null), 401, "sign_in_required");
  await expectError(await get(targetPath, f.owner.cookie), 403, "operator_required");
  await expectError(await get(targetPath + "?action=suspend"), 400, "invalid_request");
  await expectError(await get(targetPath.replace(f.alpha.id, randomUUID())), 404, "not_found");
  const unassigned = await fixtureAccountWorkspace(f, f.owner.cookie, "Unassigned fixture");
  await expectError(await get(targetPath.replace(f.alpha.id, unassigned.id)), 404, "not_found");
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const org = (await f.pool.query("SELECT name FROM momo_organizations WHERE id=$1", [f.alpha.organizationId])).rows[0];
  const target = {
    workspace: { id: f.alpha.id, organizationId: f.alpha.organizationId, organizationName: org.name, name: f.alpha.name, status: "running" },
    host: { id: f.input.hostId, name: "alpha", registryRevision: 1 }, allowedActions: ["suspend", "retain"],
  };
  assert.deepEqual(await response.json(), target);
  await f.pool.query("UPDATE momo_workspaces SET status='retained' WHERE id=$1", [f.alpha.id]);
  await f.pool.query("UPDATE momo_fleet_hosts SET registry_revision=2 WHERE id=$1", [f.input.hostId]);
  assert.deepEqual(await (await get()).json(), {
    ...target, workspace: { ...target.workspace, status: "retained" }, host: { ...target.host, registryRevision: 2 }, allowedActions: ["resume", "purge"],
  });
  await expectError(await f.post({ ...f.input, action: "resume" }), 409, "fleet_revision_conflict");
  await f.pool.query("UPDATE momo_fleet_hosts SET revoked_at=clock_timestamp() WHERE id=$1", [f.input.hostId]);
  await expectError(await get(), 404, "not_found");
  await f.pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [f.operator.userId]);
  await expectError(await get(), 403, "operator_required");
  assert.deepEqual(await registeredRows(f.pool), { jobs: [], targets: [], outbox: [], audit: [] });
});
