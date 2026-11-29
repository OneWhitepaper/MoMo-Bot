import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startRuntimePlatformFixture } from "./runtime-fixture.ts";
import { runFixturePlatformOperator } from "./platform-operator-fixture.ts";

test("operator bootstrap uses a private explicit database file, verifies identities and audits actual changes once", { timeout: 75_000 }, async t => {
  const f = await startRuntimePlatformFixture();
  t.after(() => f.close());
  const account = await f.login("bootstrap-operator@example.test");
  const session = async () => (await f.request("/api/platform/v1/session", { headers: { cookie: account.cookie } })).json();
  const databaseUrl = f.pool.options.connectionString!;
  const home = await mkdtemp(join(tmpdir(), "momo-operator-bootstrap-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "database-url");
  const bootstrap = (command: "grant" | "revoke", user = account.userId, path = file) => runFixturePlatformOperator(home, path, command, user);
  const revoked = async () => (await f.pool.query("SELECT revoked_at FROM momo_platform_operators WHERE user_id=$1", [account.userId])).rows[0]?.revoked_at;
  assert.equal((await session()).platformOperator, false);
  await writeFile(file, `${databaseUrl}\n`, { mode: 0o600 });
  await chmod(file, 0o644);
  await assert.rejects(bootstrap("grant"), error => `${error}`.includes("private database URL file") && !`${error}`.includes(databaseUrl));
  await chmod(file, 0o600);
  const link = join(home, "symlink");
  await symlink(file, link);
  await assert.rejects(bootstrap("grant", account.userId, link), /private database URL file/u);
  await assert.rejects(bootstrap("grant", "missing-user"), /verified account/u);
  await f.pool.query('INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES ($1,$1,$2,false,clock_timestamp(),clock_timestamp())',
    ["unverified-operator", "unverified-operator@example.test"]);
  await assert.rejects(bootstrap("grant", "unverified-operator"), /verified account/u);
  assert.equal((await session()).platformOperator, false);
  const granted = await Promise.all([bootstrap("grant"), bootstrap("grant")]);
  assert.deepEqual(granted.map(row => row.changed).sort(), [false, true]);
  assert.equal(await revoked(), null);
  assert.equal((await session()).platformOperator, true);
  assert.equal((await bootstrap("revoke")).changed, true);
  assert.equal((await bootstrap("revoke")).changed, false);
  assert.ok(await revoked());
  assert.equal((await session()).platformOperator, false);
  assert.equal((await bootstrap("grant")).changed, true);
  assert.equal(await revoked(), null);
  const audit = (await f.pool.query<{ action: string; operator_id: string }>(`SELECT action,operator_id FROM momo_audit_events
    WHERE resource_id=$1 AND organization_id IS NULL AND action LIKE 'platform_operator.%' ORDER BY created_at,id`, [account.userId])).rows;
  assert.deepEqual(audit.map(row => row.action), ["platform_operator.granted", "platform_operator.revoked", "platform_operator.granted"]);
  assert.ok(audit.every(row => row.operator_id === `uid:${process.getuid?.() ?? "local"}`));
});
