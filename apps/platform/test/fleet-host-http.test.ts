import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { FleetHostSummary, OperatorPage } from "@momo/platform-contracts";
import type { Pool } from "pg";
import { operatorFixture } from "./operator-console-fixture.ts";

const endpoint = "/operations/fleet/hosts";
const path = `/api/platform/v1${endpoint}`;

async function fleetDigest(db: Pool): Promise<string> {
  const { rows: [row] } = await db.query(`SELECT jsonb_build_array(
    (SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM momo_fleet_hosts h),
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY workspace_id) FROM momo_fleet_assignments a),
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY id) FROM momo_workspaces w),
    (SELECT jsonb_agg(to_jsonb(j) ORDER BY id) FROM momo_fleet_jobs j),
    (SELECT jsonb_agg(to_jsonb(o) ORDER BY job_id) FROM momo_fleet_outbox o),
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY host_id,generation,sequence) FROM momo_fleet_events e),
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM momo_audit_events a)) AS state`);
  return createHash("sha256").update(JSON.stringify(row.state)).digest("hex");
}

async function expectStatus(res: Response, status: number, code?: string) {
  assert.equal(res.status, status, await res.clone().text());
  assert.equal(res.headers.get("cache-control"), status === 200 ? "private, no-store" : "no-store");
  if (code) assert.equal((await res.json()).error.code, code);
}

async function seedHost(db: Pool, host: {
  id: string; name: string; architecture: FleetHostSummary["architecture"]; createdAt: string; lastSeenAt?: string; revoked?: boolean;
}) {
  const hash = createHash("sha256").update(randomUUID()).digest("hex");
  await db.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash,credential_revision,registry_revision,created_at,last_seen_at,revoked_at)
    VALUES($1,$2,$3,$4,$5,$6,3,7,$7,$8,CASE WHEN $9 THEN clock_timestamp() END)`,
  [host.id, randomUUID(), host.name, `${host.id}.example.test`, host.architecture, hash, host.createdAt, host.lastSeenAt ?? null, host.revoked ?? false]);
}

function assign(db: Pool, hostId: string, workspace: { id: string; organizationId: string; slug: string }) {
  return db.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)",
    [workspace.id, workspace.organizationId, hostId, workspace.slug]);
}

async function addWorkspace(db: Pool, organizationId: string, slug: string) {
  const id = randomUUID();
  await db.query("INSERT INTO momo_workspaces(id,organization_id,slug,name) VALUES($1,$2,$3,$3)", [id, organizationId, slug]);
  return { id, organizationId, slug };
}

test("the operator host listing pages and counts assignments without reporting host readiness", { timeout: 75_000 }, async t => {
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
  const read = async (query = ""): Promise<OperatorPage<FleetHostSummary>> => {
    const res = await f.get(endpoint + query);
    await expectStatus(res, 200);
    return res.json();
  };
  assert.deepEqual(await read(), { items: [], nextCursor: null });

  const latest = "10000000-0000-4000-8000-000000000001";
  const revoked = "30000000-0000-4000-8000-000000000002";
  const unseen = "20000000-0000-4000-8000-000000000003";
  const tied = "2026-11-23T00:00:00.123456Z";
  const observed = new Date().toISOString();
  const { pool } = f;
  await seedHost(pool, { id: unseen, name: "Never observed", architecture: "x64", createdAt: tied });
  await seedHost(pool, { id: latest, name: "Previously observed", architecture: "arm64", createdAt: "2026-11-23T00:00:00.123457Z", lastSeenAt: observed });
  await seedHost(pool, { id: revoked, name: "Revoked host", architecture: "x64", createdAt: tied, lastSeenAt: "2026-11-22T00:00:00.000Z", revoked: true });
  await assign(pool, latest, f.alpha);
  await assign(pool, latest, f.beta);
  await pool.query("UPDATE momo_workspaces SET status='retained' WHERE id=$1", [f.beta.id]);
  await assign(pool, revoked, await addWorkspace(pool, f.beta.organizationId, "live-on-revoked"));
  const purged = await addWorkspace(pool, f.alpha.organizationId, "purged-on-latest");
  await assign(pool, latest, purged);
  await pool.query("UPDATE momo_workspaces SET status='deleted', deleted_at=clock_timestamp() WHERE id=$1", [purged.id]);
  await pool.query("UPDATE momo_fleet_assignments SET reservation=$2,deleted_at=clock_timestamp() WHERE workspace_id=$1", [purged.id,
    { workspaceId: purged.id, slug: purged.slug, unixUser: `omb-${purged.slug}`, uid: 22001, gid: 22001, home: `/var/lib/openmausbot/${purged.slug}`,
      dataDir: `/var/lib/openmausbot/${purged.slug}/.openmausbot`, port: 12101, webhookPort: 12102 }]);
  const before = await fleetDigest(pool);
  const expected = [
    { id: latest, name: "Previously observed", architecture: "arm64", status: "unavailable", lastSeenAt: observed, assignedWorkspaceCount: 2 },
    { id: revoked, name: "Revoked host", architecture: "x64", status: "revoked", lastSeenAt: "2026-11-22T00:00:00.000Z", assignedWorkspaceCount: 1 },
    { id: unseen, name: "Never observed", architecture: "x64", status: "unavailable", lastSeenAt: null, assignedWorkspaceCount: 0 },
  ] satisfies FleetHostSummary[];
  assert.deepEqual(await read(), { items: expected, nextCursor: null });
  const first = await read("?limit=1");
  assert.deepEqual(first.items, expected.slice(0, 1));
  assert.ok(first.nextCursor);
  const second = await read(`?limit=1&cursor=${first.nextCursor}`);
  assert.deepEqual(second.items, expected.slice(1, 2));
  assert.ok(second.nextCursor);
  assert.deepEqual(await read(`?limit=1&cursor=${second.nextCursor}`), { items: expected.slice(2), nextCursor: null });

  for (const query of ["?limit=0", "?limit=51", "?limit=1&limit=2", "?cursor=invalid", "?include=credentials"]) {
    await expectStatus(await f.get(endpoint + query), 400, "invalid_request");
  }
  const organizations = await f.get("/operations/organizations?limit=1");
  await expectStatus(organizations, 200);
  const foreign = (await organizations.json()).nextCursor;
  assert.ok(foreign);
  await expectStatus(await f.get(`${endpoint}?cursor=${foreign}`), 400, "invalid_request");
  for (const actor of [f.owner, f.admin, f.member, f.other]) await expectStatus(await f.get(endpoint, actor), 403, "operator_required");
  await expectStatus(await f.request(path), 401, "sign_in_required");
  await expectStatus(await f.request(path, { method: "POST", headers: { cookie: f.operator.cookie } }), 404, "not_found");
  assert.equal(await fleetDigest(pool), before);

  await f.changeOperator(f.operator.userId, false);
  const afterRevocation = await fleetDigest(pool);
  await expectStatus(await f.get(endpoint), 403, "operator_required");
  assert.equal(await fleetDigest(pool), afterRevocation);
});
