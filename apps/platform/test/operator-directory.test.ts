import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { operatorFixture } from "./operator-console-fixture.ts";


async function data(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  assert.match(response.headers.get("cache-control") ?? "", /no-store/u);
  return response.json();
}

test("operator directory requires current independent authority and projects only selected fields", { timeout: 60_000 }, async t => {
  const f = await operatorFixture(); t.after(() => f.close());
  assert.equal((await f.request("/api/platform/v1/operations/users")).status, 401);
  for (const actor of [f.owner, f.admin, f.member, f.other]) await data(await f.get("/operations/users", actor), 403);
  const users = await data(await f.get("/operations/users"));
  assert.deepEqual(Object.keys(users).sort(), ["items", "nextCursor"]);
  assert.equal(users.items.length, 5);
  for (const user of users.items) assert.deepEqual(Object.keys(user).sort(), ["createdAt", "email", "emailVerified", "id", "operatorStatus"]);
  assert.equal(users.items.find((user: { id: string }) => user.id === f.operator.userId).operatorStatus, "active");
  const one = await data(await f.get(`/operations/users/${f.owner.userId}`));
  assert.deepEqual(Object.keys(one), ["user"]);
  assert.equal(one.user.operatorStatus, "none");
  await data(await f.get(`/operations/users/${randomUUID()}`), 404);
  await data(await f.get("/operations/users/%2fprivate"), 404);
  const orgs = await data(await f.get("/operations/organizations"));
  assert.equal(orgs.items.length, 2);
  const alpha = orgs.items.find((org: { id: string }) => org.id === f.alpha.organizationId);
  assert.deepEqual(Object.keys(alpha).sort(), ["createdAt", "id", "memberCount", "name", "workspaceCount"]);
  assert.equal(alpha.memberCount, 3); assert.equal(alpha.workspaceCount, 1);
  assert.deepEqual(await data(await f.get(`/operations/organizations/${alpha.id}`)), { organization: alpha });
  await data(await f.get(`/organizations/${alpha.id}/members`), 404);
  await f.changeOperator(f.operator.userId, false);
  await data(await f.get("/operations/users"), 403);
  await data(await f.get(`/operations/organizations/${alpha.id}`), 403);
});

test("operator directory bounds literal filtering and stable microsecond pagination", { timeout: 60_000 }, async t => {
  const f = await operatorFixture(); t.after(() => f.close());
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
  for (const [index, id] of ids.entries()) await f.pool.query(`INSERT INTO momo_organizations(id,name,created_at) VALUES($1,$2,$3)`,
    [id, index === 0 ? "Literal%_\\Alpha" : "LiteralXYBeta", "2025-01-02T03:04:05.123456Z"]);
  const page1 = await data(await f.get("/operations/organizations?q=Literal&limit=2"));
  assert.deepEqual(page1.items.map((row: { id: string }) => row.id), ids.slice(0, 2));
  assert.equal(page1.items[0].createdAt, "2025-01-02T03:04:05.123456Z");
  const page2 = await data(await f.get(`/operations/organizations?q=Literal&limit=2&cursor=${page1.nextCursor}`));
  assert.deepEqual(page2.items.map((row: { id: string }) => row.id), ids.slice(2)); assert.equal(page2.nextCursor, null);
  const literal = await data(await f.get(`/operations/organizations?q=${encodeURIComponent("Literal%_\\")}`));
  assert.deepEqual(literal.items.map((row: { id: string }) => row.id), [ids[0]]);
  for (const suffix of ["limit=0", "limit=51", "limit=1e1", "limit=2&limit=3", "q=x", "unused=x", "cursor=bad",
    `q=Different&cursor=${page1.nextCursor}`]) await data(await f.get(`/operations/organizations?${suffix}`), 400);
  await data(await f.get(`/operations/users?q=Literal&cursor=${page1.nextCursor}`), 400);
  const yearZero = Buffer.from(JSON.stringify({ v: 1, kind: "organizations", filter: "Literal", at: "0000-01-02T03:04:05.000000Z", id: ids[0] })).toString("base64url");
  await data(await f.get(`/operations/organizations?q=Literal&cursor=${yearZero}`), 400);
  await data(await f.get("/operations/organizations/not-an-id"), 404);
  const exact = await data(await f.get(`/operations/organizations?q=${ids[0]}`)); assert.equal(exact.items[0].id, ids[0]);
  const byId = await data(await f.get(`/operations/users?q=${f.owner.userId}`)); assert.equal(byId.items[0].id, f.owner.userId);
  const byEmail = await data(await f.get("/operations/users?q=DIRECTORY-OWNER")); assert.equal(byEmail.items[0].id, f.owner.userId);
  const before = await f.pool.query("SELECT count(*) FROM momo_audit_events");
  await f.get("/operations/users");
  assert.deepEqual((await f.pool.query("SELECT count(*) FROM momo_audit_events")).rows, before.rows);
});
