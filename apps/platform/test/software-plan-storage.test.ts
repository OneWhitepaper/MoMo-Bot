import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { migrate, transaction } from "../src/database.ts";
import { reserveConsoleOperatorReceipt, withConsoleOperatorReceipt } from "../src/operator-operation-receipts.ts";
import { createFixtureDatabase } from "./fixture.ts";

test("software plan migration upgrades the pre-plan schema with stable checksums and immutable canonical plans", { timeout: 75_000 }, async t => {
  const f = await createFixtureDatabase();
  let legacy: Pool | undefined;
  t.after(async () => { try { await legacy?.end(); } finally { await f.close(); } });
  await f.pool.query("CREATE SCHEMA software_upgrade_fixture");
  legacy = new Pool({ connectionString: f.databaseUrl, options: "-c search_path=software_upgrade_fixture,pg_catalog" });
  const directory = new URL("../migrations/", import.meta.url);
  const baseline = (await readdir(directory)).filter(name => /^00(?:0[1-9]|1[0-3])_[a-z0-9_]+\.sql$/u.test(name)).sort();
  assert.ok(baseline.includes("0013_workspace_console.sql"));
  await transaction(legacy, async client => {
    await client.query("CREATE TABLE momo_schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    for (const name of baseline) {
      const sql = await readFile(new URL(name, directory), "utf8");
      await client.query(sql);
      await client.query("INSERT INTO momo_schema_migrations(version,checksum) VALUES($1,$2)", [name, createHash("sha256").update(sql).digest("hex")]);
    }
  });
  const installed = async (pool: Pool) => (await pool.query("SELECT version,checksum FROM momo_schema_migrations ORDER BY version")).rows;
  const before = await installed(legacy);
  assert.equal((await legacy.query("SELECT to_regclass('momo_software_plan_revisions') AS table_name")).rows[0].table_name, null);
  await migrate(legacy);
  await migrate(legacy);
  const applied = await installed(legacy);
  assert.deepEqual(applied.slice(0, before.length), before);
  assert.deepEqual(applied, await installed(f.pool));
  assert.ok(applied.some(row => row.version === "0014_software_plans.sql"));
  const addPlan = (features: unknown) => legacy!.query(`INSERT INTO momo_software_plan_revisions(plan_key,revision,label,features,max_grant_days,created_by)
    VALUES('fixture-plan',1,'Fixture', $1,10,'fixture-operator')`, [features]);
  for (const malformed of [["hostedAccess", "budgets"], ["budgets", "budgets"], ["unknown"], [], ["budgets", null]]) {
    await assert.rejects(addPlan(malformed), { code: "23514", constraint: "momo_software_plan_features" });
  }
  await addPlan(["budgets", "hostedAccess"]);
  await assert.rejects(legacy.query("UPDATE momo_software_plan_revisions SET label = 'Edited'"), { code: "23514" });
  await assert.rejects(legacy.query("DELETE FROM momo_software_plan_revisions"), { code: "23514" });
});

test("operator receipt reservation survives rollback and concurrent retries commit only one result", { timeout: 75_000 }, async t => {
  const f = await createFixtureDatabase();
  t.after(() => f.close());
  const operation = { actorId: "fixture-operator", scope: "software-grants", requestId: randomUUID(), resourceId: randomUUID(), normalizedInput: { a: 1, b: 2 } } as const;
  await f.pool.query("CREATE TABLE fixture_receipt_action (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY)");
  const receipt = await reserveConsoleOperatorReceipt(f.pool, operation);
  await assert.rejects(transaction(f.pool, client => withConsoleOperatorReceipt(client, receipt, async () => {
    await client.query("INSERT INTO fixture_receipt_action DEFAULT VALUES");
    throw new Error("Fixture rollback");
  })), /Fixture rollback/u);
  assert.equal((await f.pool.query("SELECT result_json FROM momo_console_operator_requests")).rows[0].result_json, null);
  assert.equal((await f.pool.query("SELECT id FROM fixture_receipt_action")).rowCount, 0);
  const replay = await reserveConsoleOperatorReceipt(f.pool, { ...operation, normalizedInput: { b: 2, a: 1 } });
  const apply = (reservation: typeof receipt) => transaction(f.pool, client => withConsoleOperatorReceipt(client, reservation, async () => {
    const { rows: [{ id }] } = await client.query<{ id: string }>("INSERT INTO fixture_receipt_action DEFAULT VALUES RETURNING id");
    return { status: "saved", id };
  }));
  const [first, second] = await Promise.all([apply(receipt), apply(replay)]);
  assert.deepEqual(second, first);
  assert.equal((await f.pool.query("SELECT id FROM fixture_receipt_action")).rowCount, 1);
  const altered = await reserveConsoleOperatorReceipt(f.pool, { ...operation, resourceId: randomUUID() });
  await assert.rejects(apply(altered), { status: 409, code: "operation_conflict" });
});
