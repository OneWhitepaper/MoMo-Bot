import assert from "node:assert/strict";
import { test } from "node:test";
import { isPlatformOperator, requirePlatformOperator } from "../src/fleet-authorization.ts";
import { startRuntimePlatformFixture } from "./runtime-fixture.ts";

test("platform operator authority is independent of tenancy, live, and limited to verified accounts", { timeout: 60_000 }, async t => {
  const platform = await startRuntimePlatformFixture(); t.after(() => platform.close());
  const [operator, ordinary] = await Promise.all([platform.login("operator-scope@example.test"), platform.login("ordinary-scope@example.test")]);
  const session = async () => (await platform.request("/api/platform/v1/session", { headers: { cookie: operator.cookie } })).json();
  assert.equal((await session()).platformOperator, false);
  await assert.rejects(requirePlatformOperator(platform.pool, ordinary.userId), { status: 403, code: "operator_required" });
  await platform.pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [operator.userId]);
  assert.equal(await isPlatformOperator(platform.pool, operator.userId), true);
  await requirePlatformOperator(platform.pool, operator.userId);
  assert.equal((await session()).platformOperator, true);
  await platform.pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [operator.userId]);
  assert.equal(await isPlatformOperator(platform.pool, operator.userId), false);
  assert.equal((await session()).platformOperator, false);
  await assert.rejects(requirePlatformOperator(platform.pool, operator.userId), { status: 403, code: "operator_required" });
  await platform.pool.query("UPDATE momo_platform_operators SET revoked_at=NULL WHERE user_id=$1", [operator.userId]);
  await platform.pool.query('UPDATE "user" SET "emailVerified"=false WHERE id=$1', [operator.userId]);
  assert.equal(await isPlatformOperator(platform.pool, operator.userId), false);
  await assert.rejects(requirePlatformOperator(platform.pool, "missing-user"), { status: 403, code: "operator_required" });
});
