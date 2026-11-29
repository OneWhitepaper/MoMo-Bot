import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { operatorFixture } from "./operator-console-fixture.ts";

test("only the operator can page through an organization's deleted workspaces; tombstones leave ordinary counts and capacity", { timeout: 90_000 }, async t => {
  const f = await operatorFixture(); t.after(() => f.close());
  const org = f.alpha.organizationId, other = f.beta.organizationId;
  const endpoint = (id: string) => `/operations/organizations/${id}/deleted-workspaces`;
  const read = async (path: string, actor = f.operator) => {
    const res = await f.get(path, actor); assert.equal(res.status, 200, await res.clone().text());
    assert.match(res.headers.get("cache-control") ?? "", /no-store/); return res.json();
  };
  assert.deepEqual(await read(endpoint(org)), { items: [], nextCursor: null });
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort().reverse(), timestamp = "2026-09-01T00:00:00.123456Z";
  for (const [i, id] of ids.entries()) {
    await f.pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status,deleted_at) VALUES($1,$2,$3,$4,'deleted',$5)",
      [id, org, `Removed ${i}`, `removed-${i}`, timestamp]);
  }
  await f.pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,'Retained','retained-alpha','retained')", [randomUUID(), org]);
  await f.pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status,deleted_at) VALUES($1,$2,'Beta removed','removed-beta','deleted',now())", [randomUUID(), other]);
  const first = await read(`${endpoint(org)}?limit=2`);
  assert.deepEqual(first.items, ids.slice(0, 2).map((id, i) => ({ id, name: `Removed ${i}`, slug: `removed-${i}`, deletedAt: timestamp })));
  const last = await read(`${endpoint(org)}?cursor=${first.nextCursor}`);
  assert.deepEqual(last, { items: [{ id: ids[2], name: "Removed 2", slug: "removed-2", deletedAt: timestamp }], nextCursor: null });
  assert.deepEqual((await read(endpoint(other))).items.map((row: { slug: string }) => row.slug), ["removed-beta"]);
  assert.equal((await f.get(`${endpoint(other)}?cursor=${first.nextCursor}`)).status, 400);
  assert.equal((await f.get(`${endpoint(org)}?limit=0`)).status, 400);
  assert.equal((await f.get(`${endpoint(org)}?limit=1&limit=2`)).status, 400);
  assert.equal((await f.get(endpoint(randomUUID()))).status, 404);
  for (const actor of [f.owner, f.admin, f.member, f.other]) assert.equal((await f.get(endpoint(org), actor)).status, 403);
  assert.equal((await f.request(`/api/platform/v1${endpoint(org)}`)).status, 401);
  const visible = await read(`/workspaces?organizationId=${org}`, f.owner);
  assert.equal(visible.workspaces.length, 2); assert.ok(visible.workspaces.every((row: { status: string }) => row.status !== "deleted"));
  assert.equal((await read(`/overview?organizationId=${org}`, f.owner)).counts.workspaces, 2);
  assert.equal((await read(`/operations/organizations/${org}`)).organization.workspaceCount, 1);
  await f.pool.query(`INSERT INTO momo_workspaces(id,organization_id,name,slug)
    SELECT gen_random_uuid(),$1,'Reserved','reserved-' || s FROM generate_series(1,97) AS s`, [org]);
  const create = (slug: string) => f.request("/api/platform/v1/workspaces", { method: "POST", headers: { cookie: f.owner.cookie,
    origin: f.consoleOrigin, "content-type": "application/json" }, body: JSON.stringify({ organizationId: org, name: slug, slug }) });
  assert.equal((await create("last-free-slot")).status, 201); assert.equal((await create("no-more-slots")).status, 409);
  await f.changeOperator(f.operator.userId, false);
  assert.equal((await f.get(`${endpoint(org)}?cursor=${first.nextCursor}`)).status, 403);
  t.diagnostic(JSON.stringify({ workspacesPerPage: [2, 1], deletedAt: timestamp, tenantCount: 2, operationalCount: 1, lastSlot: 201, full: 409, revokedRead: 403 }));
});
