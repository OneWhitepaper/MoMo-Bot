import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { connectDatabase, migrate, transaction } from "../src/database.ts";
import { createFixtureDatabase } from "./fixture.ts";

const migration = "0020_fleet_jobs.sql";
const states = ["registered", "provisioning", "running", "suspended", "error", "retained"] as const;
const migrationLedger = (pool: Pool) => pool.query<{ version: string; checksum: string; applied_at: Date }>(
  "SELECT version, checksum, applied_at FROM momo_schema_migrations ORDER BY version COLLATE \"C\"").then(result => result.rows);

async function addOrganization(pool: Pool, name: string): Promise<string> {
  const id = randomUUID();
  await pool.query("INSERT INTO momo_organizations(id,name) VALUES($1,$2)", [id, name]);
  return id;
}

async function addWorkspace(pool: Pool, organizationId: string, slug: string, status: typeof states[number] = "registered") {
  const id = randomUUID();
  await pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,$3,$3,$4)", [id, organizationId, slug, status]);
  return { id, organizationId, slug };
}

async function addHost(pool: Pool, name: string, architecture = "x64") {
  const id = randomUUID(), generation = randomUUID();
  const hash = createHash("sha256").update(randomUUID()).digest("hex");
  await pool.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
    VALUES($1,$2,$3,$4,$5,$6)`, [id, generation, name, `${name}.example.test`, architecture, hash]);
  return { id, generation };
}

const assignment = (pool: Pool, workspaceId: string, organizationId: string, hostId: string, slug: string) => pool.query(
  "INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)", [workspaceId, organizationId, hostId, slug]);

async function addUser(pool: Pool, operator: boolean) {
  const id = `fixture-${randomUUID()}`;
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())', [id, `${id}@example.test`]);
  if (operator) await pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [id]);
  return id;
}

async function jobCounts(pool: Pool): Promise<number[]> {
  const { rows: [counts] } = await pool.query<{ jobs: number; targets: number; outbox: number; audit: number }>(`SELECT
    (SELECT count(*)::integer FROM momo_fleet_jobs) AS jobs,
    (SELECT count(*)::integer FROM momo_fleet_job_targets) AS targets,
    (SELECT count(*)::integer FROM momo_fleet_outbox) AS outbox,
    (SELECT count(*)::integer FROM momo_audit_events WHERE action='fleet.job_queued') AS audit`);
  return [counts.jobs, counts.targets, counts.outbox, counts.audit];
}

function release() {
  return { version: "0.2.0", sourceCommit: "a".repeat(40), buildId: "fixture-v1", architecture: "x64" as const,
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.2.0/momobot-0.2.0-linux-x64.tar.gz",
    sha256: "b".repeat(64), bytes: 1024, dataSchema: 3, readableSchemas: [2, 3] };
}

test("fleet migration upgrades 0019 in place and preserves workspace identity and migration receipts", { timeout: 75_000 }, async t => {
  const f = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  t.diagnostic(`owned PostgreSQL fixture ${f.containerId}`);
  const legacy = new Pool({ connectionString: f.databaseUrl, options: "-c search_path=fleet_upgrade_fixture,pg_catalog" });
  t.after(async () => { try { await legacy.end(); } finally { await f.close(); } });
  await f.pool.query("CREATE SCHEMA fleet_upgrade_fixture");
  const migrations = new URL("../migrations/", import.meta.url);
  const baseline = (await readdir(migrations)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name) && name < migration).sort();
  assert.equal(baseline.at(-1), "0019_workspace_slack_management.sql");
  await transaction(legacy, async client => {
    await client.query("CREATE TABLE momo_schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const name of baseline) {
      const sql = await readFile(new URL(name, migrations), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO momo_schema_migrations(version,checksum) VALUES($1,$2)", [name, createHash("sha256").update(sql).digest("hex")]);
    }
  });
  const org = await addOrganization(legacy, "Fleet migration fixture");
  for (const status of states) await addWorkspace(legacy, org, `migration-${status}`, status);
  const workspaces = async () => (await legacy.query("SELECT id,organization_id,name,slug,status,created_at,updated_at FROM momo_workspaces ORDER BY slug")).rows;
  const before = await migrationLedger(legacy), beforeRows = await workspaces();
  assert.equal((await legacy.query("SELECT to_regclass('momo_fleet_jobs') AS table_name")).rows[0].table_name, null);
  await migrate(legacy);
  const after = await migrationLedger(legacy);
  assert.deepEqual(after.slice(0, before.length), before);
  assert.ok(after.some(row => row.version === migration));
  assert.deepEqual(after.map(({ version, checksum }) => ({ version, checksum })),
    (await migrationLedger(f.pool)).map(({ version, checksum }) => ({ version, checksum })));
  assert.deepEqual(await workspaces(), beforeRows);
  assert.equal((await legacy.query("SELECT id FROM momo_workspaces WHERE deleted_at IS NOT NULL")).rowCount, 0);
  assert.equal((await legacy.query("SELECT * FROM momo_fleet_jobs")).rowCount, 0);
  await migrate(legacy);
  assert.deepEqual(await migrationLedger(legacy), after);
  assert.deepEqual(await workspaces(), beforeRows);
  await assert.rejects(legacy.query("UPDATE momo_workspaces SET status='deleted' WHERE slug='migration-retained'"), { code: "23514", constraint: "momo_workspaces_deleted_at_check" });
  await assert.rejects(legacy.query("UPDATE momo_workspaces SET deleted_at=now() WHERE slug='migration-retained'"), { code: "23514", constraint: "momo_workspaces_deleted_at_check" });
  assert.equal((await legacy.query("UPDATE momo_workspaces SET status='deleted', deleted_at=now() WHERE slug='migration-retained'")).rowCount, 1);
  assert.match((await legacy.query("SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND indexname='momo_workspaces_deleted_idx'")).rows[0].indexdef,
    /\(organization_id, deleted_at DESC, id DESC\) WHERE \(status = 'deleted'/u);
});

test("fleet assignments cannot move tenants, duplicate hosts, or change a confirmed reservation", { timeout: 75_000 }, async t => {
  const f = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  t.diagnostic(`owned PostgreSQL fixture ${f.containerId}`);
  t.after(() => f.close());
  const { pool } = f;
  const [alpha, beta] = await Promise.all([addOrganization(pool, "Alpha"), addOrganization(pool, "Beta")]);
  const [a, b, w] = await Promise.all([addHost(pool, "alpha"), addHost(pool, "beta"), addWorkspace(pool, alpha, "alpha-room")]);
  await assert.rejects(assignment(pool, w.id, beta, a.id, w.slug), { code: "23503" });
  await assert.rejects(assignment(pool, w.id, alpha, randomUUID(), w.slug), { code: "23503" });
  await assert.rejects(assignment(pool, w.id, alpha, a.id, "other-room"), { code: "23514" });
  await assignment(pool, w.id, alpha, a.id, w.slug);
  await assert.rejects(assignment(pool, w.id, alpha, b.id, w.slug), { code: "23505" });
  await assert.rejects(pool.query("UPDATE momo_fleet_assignments SET host_id=$2 WHERE workspace_id=$1", [w.id, b.id]), { code: "23514" });
  await assert.rejects(pool.query("UPDATE momo_workspaces SET slug='reassigned-room' WHERE id=$1", [w.id]), { code: "23514" });
  await assert.rejects(pool.query("DELETE FROM momo_fleet_hosts WHERE id=$1", [a.id]), { code: "23503" });
  const reserved = { workspaceId: w.id, slug: w.slug, unixUser: "omb-alpha-room", uid: 50001, gid: 50001,
    home: "/var/lib/openmausbot/alpha-room", dataDir: "/var/lib/openmausbot/alpha-room/.openmausbot", port: 8810, webhookPort: 8811 };
  const reserve = (reservation: object) => pool.query("UPDATE momo_fleet_assignments SET reservation=$2 WHERE workspace_id=$1", [w.id, reservation]);
  await assert.rejects(reserve({ ...reserved, workspaceId: randomUUID() }), { code: "23514" });
  await assert.rejects(reserve({ ...reserved, webhookPort: 8810 }), { code: "23514" });
  await reserve(reserved);
  await assert.rejects(reserve({ ...reserved, uid: 50002 }), { code: "23514" });
  await assert.rejects(pool.query("DELETE FROM momo_fleet_assignments WHERE workspace_id=$1", [w.id]), { code: "23514" });
  assert.deepEqual((await pool.query("SELECT host_id,reservation FROM momo_fleet_assignments WHERE workspace_id=$1", [w.id])).rows,
    [{ host_id: a.id, reservation: reserved }]);
});

test("fleet registration commits one job, targets, outbox and audit across retry and rollback", { timeout: 75_000 }, async t => {
  const f = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  t.diagnostic(`owned PostgreSQL fixture ${f.containerId}`);
  t.after(() => f.close());
  const { enqueueFleetJob } = await import("../src/fleet-jobs.ts");
  const { pool } = f;
  const [alpha, beta, operator, ordinary, host, otherHost] = await Promise.all([
    addOrganization(pool, "Alpha"), addOrganization(pool, "Beta"), addUser(pool, true), addUser(pool, false), addHost(pool, "alpha"), addHost(pool, "beta", "arm64"),
  ]);
  const [a, b, wrongHost, unassigned, failed] = await Promise.all([
    addWorkspace(pool, alpha, "alpha-one", "running"), addWorkspace(pool, beta, "beta-one", "running"),
    addWorkspace(pool, beta, "beta-two", "running"), addWorkspace(pool, alpha, "alpha-unassigned"),
    addWorkspace(pool, alpha, "alpha-failed", "error"),
  ]);
  await Promise.all([
    assignment(pool, a.id, alpha, host.id, a.slug), assignment(pool, b.id, beta, host.id, b.slug),
    assignment(pool, wrongHost.id, beta, otherHost.id, wrongHost.slug), assignment(pool, failed.id, alpha, host.id, failed.slug),
  ]);
  await pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES($1,$2,'owner')", [alpha, ordinary]);
  const input = { requestId: randomUUID(), hostId: host.id, action: "upgrade" as const, expectedRevision: 1, workspaceIds: [b.id, a.id], release: release() };
  const submit = (request: unknown, actor = operator) => enqueueFleetJob(pool, actor, request);
  await assert.rejects(submit(input, ordinary), { status: 403, code: "operator_required" });
  await assert.rejects(submit({ ...input, workspaceIds: [a.id, wrongHost.id] }), { status: 409, code: "fleet_assignment_conflict" });
  await assert.rejects(submit({ ...input, workspaceIds: [unassigned.id] }), { status: 409, code: "fleet_assignment_conflict" });
  await assert.rejects(submit({ ...input, expectedRevision: 2 }), { status: 409, code: "fleet_revision_conflict" });
  await assert.rejects(submit({ ...input, workspaceIds: [a.id, a.id] }), { status: 400, code: "invalid_fleet_job" });
  await assert.rejects(submit({ ...input, action: "retain", release: undefined }), { status: 400, code: "invalid_fleet_job" });
  await assert.rejects(submit({ requestId: randomUUID(), hostId: host.id, action: "retain", expectedRevision: 1, workspaceIds: [failed.id] }),
    { status: 409, code: "fleet_lifecycle_conflict" });
  await assert.rejects(submit({ ...input, release: { ...release(), url: "https://upstream.example.test/package" } }), { status: 400, code: "invalid_fleet_job" });
  await assert.rejects(submit({ ...input, hostId: otherHost.id, workspaceIds: [wrongHost.id] }), { status: 409, code: "fleet_release_architecture" });
  await assert.rejects(submit({ ...input, shell: "fixture-forbidden-input" }), { status: 400, code: "invalid_fleet_job" });
  assert.deepEqual(await jobCounts(pool), [0, 0, 0, 0]);
  await pool.query(`CREATE FUNCTION fleet_fixture_refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture audit failure'; END; $$;
    CREATE TRIGGER fixture_refuse_fleet_audit BEFORE INSERT ON momo_audit_events
    FOR EACH ROW WHEN (NEW.action='fleet.job_queued') EXECUTE FUNCTION fleet_fixture_refuse_audit()`);
  await assert.rejects(submit(input), /fixture audit failure/u);
  assert.deepEqual(await jobCounts(pool), [0, 0, 0, 0]);
  await pool.query("DROP TRIGGER fixture_refuse_fleet_audit ON momo_audit_events");
  const equivalent = { workspaceIds: [b.id, a.id], release: Object.fromEntries(Object.entries(input.release).reverse()), expectedRevision: 1,
    action: input.action, hostId: input.hostId, requestId: input.requestId };
  const [first, second] = await Promise.all([submit(input), submit(equivalent)]);
  assert.deepEqual(first, second);
  assert.deepEqual(first.workspaceIds, [b.id, a.id]);
  assert.deepEqual({ status: first.status, phase: first.phase, workspace: first.currentWorkspaceId, recovery: first.canRecover, rollback: first.canRollback },
    { status: "queued", phase: "queued", workspace: null, recovery: false, rollback: false });
  assert.deepEqual(await jobCounts(pool), [1, 2, 1, 2]);
  const saved = (await pool.query("SELECT expected_revision,input_digest,input_payload,attempt_count,lease_owner,checkpoint FROM momo_fleet_jobs WHERE id=$1", [first.id])).rows[0];
  assert.equal(saved.expected_revision, "1");
  assert.match(saved.input_digest, /^[0-9a-f]{64}$/u);
  assert.equal(saved.attempt_count, 0);
  assert.equal(saved.lease_owner, null);
  assert.equal(saved.checkpoint, null);
  assert.deepEqual(saved.input_payload.workspaceIds, first.workspaceIds);
  assert.deepEqual((await pool.query("SELECT organization_id FROM momo_audit_events WHERE action='fleet.job_queued' AND resource_id=$1 ORDER BY organization_id", [first.id])).rows.map(row => row.organization_id), [alpha, beta].sort());
  assert.deepEqual((await pool.query("SELECT status FROM momo_workspaces WHERE id = ANY($1::uuid[]) ORDER BY id", [[a.id, b.id]])).rows,
    [{ status: "running" }, { status: "running" }]);
  await pool.query("UPDATE momo_fleet_hosts SET registry_revision=2 WHERE id=$1", [host.id]);
  const reconnect = connectDatabase(f.databaseUrl);
  try {
    await migrate(reconnect);
    assert.deepEqual(await enqueueFleetJob(reconnect, operator, input), first);
    await assert.rejects(enqueueFleetJob(reconnect, operator, { ...input, expectedRevision: 2 }), { status: 409, code: "fleet_request_conflict" });
    await assert.rejects(enqueueFleetJob(reconnect, operator, { ...input, workspaceIds: [a.id, b.id] }), { status: 409, code: "fleet_request_conflict" });
    await assert.rejects(enqueueFleetJob(reconnect, operator, { ...input, hostId: otherHost.id }), { status: 409, code: "fleet_request_conflict" });
    assert.deepEqual(await jobCounts(reconnect), [1, 2, 1, 2]);
  } finally { await reconnect.end(); }
  await pool.query("UPDATE momo_platform_operators SET revoked_at=now() WHERE user_id=$1", [operator]);
  await assert.rejects(submit(input), { status: 403, code: "operator_required" });
  assert.deepEqual(await jobCounts(pool), [1, 2, 1, 2]);
});

test("fleet active slots, recovery lineage, and event order remain tied to the correct host", { timeout: 75_000 }, async t => {
  const f = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  t.diagnostic(`owned PostgreSQL fixture ${f.containerId}`);
  t.after(() => f.close());
  const { enqueueFleetJob } = await import("../src/fleet-jobs.ts");
  const { pool } = f;
  const [alpha, beta, actor, a, b] = await Promise.all([
    addOrganization(pool, "Alpha"), addOrganization(pool, "Beta"), addUser(pool, true), addHost(pool, "alpha"), addHost(pool, "beta"),
  ]);
  const [one, two, other] = await Promise.all([addWorkspace(pool, alpha, "alpha-one", "running"), addWorkspace(pool, alpha, "alpha-two", "running"), addWorkspace(pool, beta, "beta-one", "running")]);
  await Promise.all([assignment(pool, one.id, alpha, a.id, one.slug), assignment(pool, two.id, alpha, a.id, two.slug), assignment(pool, other.id, beta, b.id, other.slug)]);
  const request = (hostId: string, workspaceId: string) => ({ requestId: randomUUID(), hostId, action: "suspend" as const, expectedRevision: 1, workspaceIds: [workspaceId] });
  const submit = (input: unknown) => enqueueFleetJob(pool, actor, input);
  const first = await submit(request(a.id, one.id)), second = await submit(request(a.id, two.id)), remote = await submit(request(b.id, other.id));
  const status = (id: string, state: string) => pool.query("UPDATE momo_fleet_jobs SET status=$2 WHERE id=$1", [id, state]);
  await status(first.id, "running");
  await assert.rejects(status(second.id, "recovering"), { code: "23505", constraint: "momo_fleet_one_active_host_job" });
  await status(remote.id, "running");
  await status(first.id, "recovering");
  await assert.rejects(status(second.id, "running"), { code: "23505", constraint: "momo_fleet_one_active_host_job" });
  await assert.rejects(pool.query("UPDATE momo_fleet_hosts SET recovery_job_id=$2 WHERE id=$1", [a.id, remote.id]), { code: "23503" });
  await pool.query("UPDATE momo_fleet_hosts SET recovery_job_id=$2 WHERE id=$1", [a.id, first.id]);
  await assert.rejects(submit(request(a.id, two.id)), { status: 409, code: "fleet_recovery_required" });
  const recover = { ...request(a.id, one.id), action: "recover", sourceOperationId: first.id };
  await assert.rejects(submit({ ...recover, workspaceIds: [two.id] }), { status: 409, code: "fleet_source_conflict" });
  await assert.rejects(submit({ ...recover, hostId: b.id, workspaceIds: [other.id] }), { status: 409, code: "fleet_source_conflict" });
  const queued = await submit(recover);
  assert.equal(queued.status, "queued");
  await assert.rejects(pool.query("UPDATE momo_fleet_jobs SET current_workspace_id=$2 WHERE id=$1", [first.id, two.id]), { code: "23503" });
  await assert.rejects(pool.query("UPDATE momo_fleet_jobs SET expected_revision=2 WHERE id=$1", [first.id]), { code: "23514" });
  await assert.rejects(pool.query("INSERT INTO momo_fleet_job_targets(job_id,host_id,organization_id,workspace_id,position) VALUES($1,$2,$3,$4,1)",
    [first.id, a.id, beta, two.id]), { code: "23514" });
  const emit = (hostId: string, generation: string, sequence: number, jobId: string) => pool.query(
    "INSERT INTO momo_fleet_events(host_id,generation,sequence,job_id,payload) VALUES($1,$2,$3,$4,$5)", [hostId, generation, sequence, jobId, { phase: "fixture-receipt" }]);
  await emit(a.id, a.generation, 1, first.id);
  await assert.rejects(emit(a.id, a.generation, 2, remote.id), { code: "23503" });
  await assert.rejects(emit(a.id, randomUUID(), 2, first.id), { code: "23503" });
  await assert.rejects(emit(a.id, a.generation, 2, queued.id), { code: "23514" });
  await emit(a.id, a.generation, 3, first.id);
  await assert.rejects(emit(a.id, a.generation, 2, first.id), { code: "23514" });
  await assert.rejects(emit(a.id, a.generation, 3, first.id), { code: "23505" });
  await emit(b.id, b.generation, 1, remote.id);
  await assert.rejects(pool.query("DELETE FROM momo_fleet_events WHERE host_id=$1", [a.id]), { code: "23514" });
  assert.deepEqual((await pool.query("SELECT sequence,job_id FROM momo_fleet_events WHERE host_id=$1 AND generation=$2 ORDER BY sequence", [a.id, a.generation])).rows,
    [{ sequence: "1", job_id: first.id }, { sequence: "3", job_id: first.id }]);
});
