import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { operatorFixture } from "./operator-console-fixture.ts";
import { fixtureJson } from "./runtime-fixture.ts";

async function body(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  assert.match(response.headers.get("cache-control") ?? "", /no-store/u);
  return response.json();
}

test("operator audit scopes real actions and exposes only typed resource projections", { timeout: 60_000 }, async t => {
  const f = await operatorFixture(); t.after(() => f.close());
  const alpha = `/operations/audit?organizationId=${f.alpha.organizationId}`;
  const beta = `/operations/audit?organizationId=${f.beta.organizationId}`;
  for (const actor of [f.owner, f.admin, f.member, f.other]) await body(await f.get(alpha, actor), 403);
  const member = `/api/platform/v1/organizations/${f.alpha.organizationId}/members/${f.member.userId}`;
  assert.equal((await f.request(member, { ...fixtureJson({ role: "admin" }, { cookie: f.owner.cookie }), method: "PATCH" })).status, 204);
  const created = await body(await f.request("/api/platform/v1/operations/brand-templates", fixtureJson({ requestId: randomUUID(), label: "Audit", brand: { name: "Audit" } }, { cookie: f.operator.cookie })), 201);
  const selected = await body(await f.get(alpha));
  assert.ok(selected.items.some((row: { action: string }) => row.action === "member.role_changed"));
  assert.ok(selected.items.every((row: { organizationId: string }) => row.organizationId === f.alpha.organizationId));
  for (const row of selected.items) assert.deepEqual(Object.keys(row).sort(), ["action", "actorId", "createdAt", "id", "organizationId", "resource"]);
  assert.ok((await body(await f.get(beta))).items.every((row: { organizationId: string }) => row.organizationId === f.beta.organizationId));
  const platform = await body(await f.get("/operations/audit?scope=platform"));
  const template = platform.items.find((row: { action: string }) => row.action === "brand_template.created");
  assert.deepEqual(template.resource, { kind: "brand_template", id: created.templateId, revision: 1 });
  assert.equal(template.actorId, f.operator.userId);
  await f.pool.query("INSERT INTO momo_audit_events(id,organization_id,action,resource_id) VALUES($1,$2,$3,$4),($5,$2,$6,$4)",
    [randomUUID(), f.alpha.organizationId, "forbidden_secret_action", "secret=forbidden-resource-sentinel", randomUUID(), "member.removed"]);
  const sanitized = await body(await f.get(alpha));
  assert.ok(!JSON.stringify(sanitized).includes("forbidden"));
  assert.equal(sanitized.items.find((row: { action: string }) => row.action === "member.removed").resource, null);
  for (const query of ["", "scope=all", `scope=platform&organizationId=${f.alpha.organizationId}`, "scope=platform&action=unknown", "scope=platform&limit=2&limit=3"]) {
    await body(await f.get(`/operations/audit?${query}`), 400);
  }
  await body(await f.get(`/overview?organizationId=${f.beta.organizationId}`, f.owner), 404);
  await f.changeOperator(f.operator.userId, false);
  await body(await f.get(alpha), 403);
});

test("operator audit cursor binds scope and action while preserving equal microsecond timestamps", { timeout: 60_000 }, async t => {
  const f = await operatorFixture(); t.after(() => f.close());
  const ids = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
  for (const id of ids) await f.pool.query("INSERT INTO momo_audit_events(id,organization_id,actor_user_id,action,resource_id,created_at) VALUES($1,$2,$3,'member.removed',$4,$5)",
    [id, f.alpha.organizationId, f.owner.userId, f.member.userId, "2025-01-02T03:04:05.987654Z"]);
  const path = `/operations/audit?organizationId=${f.alpha.organizationId}&action=member.removed&limit=2`;
  const first = await body(await f.get(path));
  assert.deepEqual(first.items.map((row: { id: string }) => row.id), ids.slice(0, 2));
  const second = await body(await f.get(`${path}&cursor=${first.nextCursor}`));
  assert.deepEqual(second.items.map((row: { id: string }) => row.id), ids.slice(2));
  assert.equal(second.nextCursor, null);
  assert.equal(second.items[0].createdAt, "2025-01-02T03:04:05.987654Z");
  for (const changed of [path.replace(f.alpha.organizationId, f.beta.organizationId), path.replace("member.removed", "member.role_changed"), "/operations/audit?scope=platform"]) {
    await body(await f.get(`${changed}&cursor=${first.nextCursor}`), 400);
  }
});
