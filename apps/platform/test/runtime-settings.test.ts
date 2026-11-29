import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Pool } from "pg";
import { migrate, transaction } from "../src/database.ts";
import { lockOrganizations } from "../src/workspace-locks.ts";
import { createFixtureDatabase } from "./fixture.ts";

const user = { kind: "user", id: "settings-fixture-user" } as const;
const operator = { kind: "operator", id: "fixture-settings-operator" } as const;
const action = "workspace.settings_changed";
const defaults = { revision: 0, updatedAt: null, value: { brand: null, budgets: {}, billing: {} } };

async function workspace(pool: Pool) {
  const organizationId = randomUUID(), id = randomUUID();
  await pool.query("INSERT INTO momo_organizations(id, name) VALUES ($1, 'Settings fixture')", [organizationId]);
  await pool.query("INSERT INTO momo_memberships(organization_id, user_id, role) VALUES ($1, $2, 'owner')", [organizationId, user.id]);
  await pool.query("INSERT INTO momo_workspaces(id, organization_id, name, slug) VALUES ($1, $2, 'Fixture workspace', $3)", [id, organizationId, `f-${id.slice(0, 20)}`]);
  return { id, organizationId };
}

async function audit(pool: Pool, workspaceId: string) {
  return (await pool.query(`SELECT organization_id, actor_user_id, operator_id, action, resource_id FROM momo_audit_events
    WHERE resource_id = $1 AND action = $2`, [workspaceId, action])).rows;
}

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function blockedBy(pool: Pool, blocked: number, blocker: number) {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const { rows: [{ blocked: waiting }] } = await pool.query<{ blocked: boolean }>("SELECT $2 = ANY(pg_blocking_pids($1)) AS blocked", [blocked, blocker]);
    if (waiting) return;
    if (Date.now() >= deadline) throw new Error("Waiting settings writer did not acquire its parent locks in time.");
    await delay(20);
  }
}

test("persists desired runtime settings within disposable PostgreSQL", { timeout: 60_000 }, async t => {
  const database = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  t.after(() => database.close());
  const { pool } = database;
  const { readDesiredSettings, replaceDesiredSettings } = await import("../src/runtime-settings.ts");
  const read = (id: string) => readDesiredSettings(pool, id);
  const replace = (id: string, expectedRevision: number, settings: unknown, actor: Parameters<typeof replaceDesiredSettings>[4] = user) =>
    transaction(pool, client => replaceDesiredSettings(client, id, expectedRevision, settings, actor));
  await pool.query(`INSERT INTO "user" ("id", "name", "email", "createdAt", "updatedAt") VALUES
    ($1, 'Settings tester', 'settings-fixture@example.test', now(), now())`, [user.id]);

  await t.test("reads canonical defaults for an existing workspace without a write and rejects malformed settings", async () => {
    const { id } = await workspace(pool);
    assert.deepEqual(await read(id), defaults);
    assert.deepEqual(await replace(id, 0, {}), defaults);
    await assert.rejects(read(randomUUID()), { code: "workspace_not_found", status: 404 });
    await assert.rejects(replace(randomUUID(), 0, {}), { code: "workspace_not_found", status: 404 });
    for (const settings of [{ capability: "hostedAccess" }, { budgets: { monthlyUsd: -1 } }, { brand: { name: "Example", logo: "javascript:x" } },
      { billing: { prices: { "fixture/model": { inputPerMillion: 0, outputPerMillion: 0 }, " fixture/model ": { inputPerMillion: 1, outputPerMillion: 1 } } } }]) {
      await assert.rejects(replace(id, 0, settings), { code: "invalid_request", status: 400 });
    }
    for (const revision of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(replace(id, revision, {}), { code: "invalid_request", status: 400 });
    }
    assert.equal((await pool.query("SELECT 1 FROM momo_runtime_desired_settings WHERE workspace_id = $1", [id])).rowCount, 0);
    assert.deepEqual(await audit(pool, id), []);
  });

  await t.test("reconciles the same normalized value after response loss and confines audit to the changed workspace", async () => {
    const { id, organizationId } = await workspace(pool), other = await workspace(pool);
    const base = await read(id);
    const rates = { inputPerMillion: 0, outputPerMillion: 3, cachedInputPerMillion: 0 };
    await replace(id, base.revision, {
      billing: { prices: { " z/model ": rates, "a/model": rates }, currency: "CNY" },
      brand: { supportUrl: "https://support.example.test", accent: "#ab12cd", name: "  MoMo 设置  " }, budgets: { monthlyUsd: 0, warnAtPercent: 65 },
    });
    const committed = await read(id);
    assert.equal(committed.revision, 1);
    assert.match(committed.updatedAt!, /^\d{4}-\d{2}-\d{2}T.*Z$/u);
    assert.deepEqual(committed.value, { brand: { name: "MoMo 设置", accent: "#ab12cd", supportUrl: "https://support.example.test" },
      budgets: { monthlyUsd: 0, warnAtPercent: 65 }, billing: { currency: "CNY", prices: { "a/model": rates, "z/model": rates } } });
    assert.deepEqual(Object.keys(committed.value.billing.prices!), ["a/model", "z/model"]);
    assert.deepEqual(await replace(id, base.revision, committed.value), committed);
    assert.deepEqual(await replace(id, committed.revision, { ...committed.value, budgets: { warnAtPercent: 65, monthlyUsd: -0 } }), committed);
    await assert.rejects(replace(id, base.revision, { ...committed.value, budgets: { warnAtPercent: 65 } }), { code: "settings_revision_conflict", status: 409 });
    assert.deepEqual(await audit(pool, id), [{ organization_id: organizationId, actor_user_id: user.id, operator_id: null, action, resource_id: id }]);
    assert.deepEqual(await read(other.id), defaults);

    const reset = await replace(id, committed.revision, {}, operator);
    assert.equal(reset.revision, 2);
    assert.deepEqual(reset.value, defaults.value);
    assert.deepEqual(await read(id), reset);
    const audits = await audit(pool, id);
    assert.equal(audits.length, 2);
    assert.ok(audits.some(record => record.organization_id === organizationId && record.actor_user_id === null && record.operator_id === operator.id && record.resource_id === id));
    assert.deepEqual(await audit(pool, other.id), []);
  });

  await t.test("serializes two writers through the organization lock and rejects the stale different value", async () => {
    const { id } = await workspace(pool);
    const entered = deferred<number>(), release = deferred<void>(), queued = deferred<number>();
    const brand = { brand: { name: "First editor" } };
    const first = transaction(pool, async client => {
      await client.query("SET LOCAL lock_timeout = '8s'");
      const { rows: [{ pid }] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const result = await replaceDesiredSettings(client, id, 0, brand, user);
      entered.resolve(pid);
      await release.promise;
      return result;
    });
    const firstPid = await Promise.race([entered.promise, first.then(() => { throw new Error("First writer did not hold its transaction."); })]);
    const second = transaction(pool, async client => {
      await client.query("SET LOCAL lock_timeout = '8s'");
      const { rows: [{ pid }] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      queued.resolve(pid);
      return replaceDesiredSettings(client, id, 0, { brand: { name: "Second editor" } }, operator);
    });
    const rejected = assert.rejects(second, { code: "settings_revision_conflict", status: 409 });
    try {
      const secondPid = await Promise.race([queued.promise, second.then(() => { throw new Error("Second writer did not queue."); })]);
      await blockedBy(pool, secondPid, firstPid);
      assert.deepEqual(await read(id), defaults);
      assert.deepEqual(await audit(pool, id), []);
    } finally {
      release.resolve();
      await Promise.all([first, rejected]);
    }
    assert.deepEqual(await read(id), await first);
    assert.deepEqual((await read(id)).value.brand, brand.brand);
    assert.equal((await audit(pool, id)).length, 1);
  });

  await t.test("takes the organization lock before any settings write or child workspace lock", async () => {
    const { id, organizationId } = await workspace(pool);
    const parent = await pool.connect();
    let writer: Promise<unknown> | undefined;
    try {
      await parent.query("BEGIN");
      await lockOrganizations(parent, [organizationId]);
      const { rows: [{ pid: parentPid }] } = await parent.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      const queued = deferred<number>();
      writer = transaction(pool, async client => {
        await client.query("SET LOCAL lock_timeout = '8s'");
        const { rows: [{ pid }] } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        queued.resolve(pid);
        return replaceDesiredSettings(client, id, 0, { brand: { name: "Parent lock fixture" } }, operator);
      });
      const writerPid = await Promise.race([queued.promise, writer.then(() => { throw new Error("Settings writer did not queue."); })]);
      await blockedBy(pool, writerPid, parentPid);
      assert.equal((await parent.query("SELECT id FROM momo_workspaces WHERE id = $1 FOR UPDATE NOWAIT", [id])).rowCount, 1);
      assert.deepEqual(await read(id), defaults);
    } finally {
      try { await parent.query("ROLLBACK"); } finally { parent.release(); }
      await writer;
    }
    assert.equal((await read(id)).revision, 1);
  });

  await t.test("a rejected audit or aborted caller transaction leaves both data and audit unchanged", async () => {
    const { id } = await workspace(pool);
    const edit = { budgets: { monthlyUsd: 2 } };
    await assert.rejects(replace(id, 0, edit, { kind: "user", id: "missing-fixture-user" }), { code: "23503" });
    assert.deepEqual(await read(id), defaults);
    const failure = new Error("caller mutation did not commit");
    await assert.rejects(transaction(pool, async client => {
      await replaceDesiredSettings(client, id, 0, edit, user);
      throw failure;
    }), failure);
    assert.deepEqual(await read(id), defaults);
    assert.deepEqual(await audit(pool, id), []);
  });

  await t.test("does not overflow a safe revision or accept out-of-bounds persisted revisions", async () => {
    const { id } = await workspace(pool);
    const insert = (revision: string) => pool.query("INSERT INTO momo_runtime_desired_settings(workspace_id, settings_revision, settings) VALUES ($1,$2,$3)", [id, revision, defaults.value]);
    await assert.rejects(insert("0"), { code: "23514" });
    await assert.rejects(insert("9007199254740992"), { code: "23514" });
    await assert.rejects(pool.query("INSERT INTO momo_runtime_desired_settings(workspace_id, settings_revision, settings) VALUES ($1, 1, $2)", [id, "[]"]), { code: "23514" });
    await insert(String(Number.MAX_SAFE_INTEGER));
    const saturated = await read(id);
    assert.equal(saturated.revision, Number.MAX_SAFE_INTEGER);
    await assert.rejects(replace(id, saturated.revision, { budgets: { monthlyUsd: 1 } }), { code: "settings_revision_exhausted", status: 409 });
    assert.deepEqual(await replace(id, saturated.revision, {}), saturated);
    assert.deepEqual(await audit(pool, id), []);
  });
});


test("adds the desired table to an existing platform schema without backfilling or disturbing workspaces", { timeout: 60_000 }, async t => {
  const database = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  const legacy = new Pool({ connectionString: database.databaseUrl, options: "-c search_path=desired_settings_upgrade_fixture,pg_catalog" });
  t.after(async () => {
    try { await legacy.end(); } finally { await database.close(); }
  });
  const { readDesiredSettings } = await import("../src/runtime-settings.ts");
  await database.pool.query("CREATE SCHEMA desired_settings_upgrade_fixture");
  const directory = new URL("../migrations/", import.meta.url);
  const baseline = (await readdir(directory)).filter(name => /^000[1-7]_[a-z0-9_]+\.sql$/u.test(name)).sort();
  assert.equal(baseline.length, 7);
  await transaction(legacy, async client => {
    await client.query("CREATE TABLE momo_schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const file of baseline) {
      const sql = await readFile(new URL(file, directory), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      await client.query(sql);
      await client.query("INSERT INTO momo_schema_migrations(version, checksum) VALUES ($1,$2)", [file, checksum]);
    }
  });
  await legacy.query(`INSERT INTO "user" ("id", "name", "email", "createdAt", "updatedAt") VALUES
    ($1, 'Settings tester', 'settings-upgrade-fixture@example.test', now(), now())`, [user.id]);
  const { id } = await workspace(legacy);
  const priorWorkspace = (await legacy.query("SELECT * FROM momo_workspaces WHERE id = $1", [id])).rows;
  const migrations = () => legacy.query("SELECT version, checksum, applied_at FROM momo_schema_migrations ORDER BY version").then(result => result.rows);
  const priorMigrations = await migrations();
  await migrate(legacy);
  const after = await migrations();
  await migrate(legacy);
  assert.deepEqual(await migrations(), after);
  assert.deepEqual(after.slice(0, priorMigrations.length), priorMigrations);
  assert.ok(after.some(row => row.version === "0008_runtime_settings.sql"));
  assert.deepEqual((await legacy.query("SELECT * FROM momo_workspaces WHERE id = $1", [id])).rows, priorWorkspace);
  assert.equal((await legacy.query("SELECT * FROM momo_runtime_desired_settings")).rowCount, 0);
  assert.deepEqual(await readDesiredSettings(legacy, id), defaults);
  assert.deepEqual(await audit(legacy, id), []);
});
