import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import { fixtureAccountWorkspace, startRuntimePlatformFixture } from "./runtime-fixture.ts";
import { transaction } from "../src/database.ts";
import { setWorkspaceMember } from "../src/workspace-access.ts";

const prefix = "/api/platform/v1";

function requestTarget(origin: string, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; location: string | undefined; cookie: string[] | undefined }>((resolve, reject) => {
    const call = httpRequest(origin, { path, headers, signal: AbortSignal.timeout(5_000) }, response => {
      response.resume();
      response.on("end", () => resolve({ status: response.statusCode!, location: response.headers.location, cookie: response.headers["set-cookie"] }));
    });
    call.once("error", reject).end();
  });
}

test("split-origin compatibility routes validate the exact fixed path before account or tenant lookup", { timeout: 75_000 }, async t => {
  const consoleOrigin = "http://localhost:46129";
  const f = await startRuntimePlatformFixture({ consoleOrigin });
  t.after(() => f.close());
  const people = await requestTarget(f.platformOrigin, "/people?workspace=fixture-a", {
    host: "ignored.example.test", "x-forwarded-host": "ignored.example.test", cookie: "fixture-cookie=never-forwarded",
  });
  assert.deepEqual(people, { status: 302, location: `${consoleOrigin}/people?workspace=fixture-a`, cookie: undefined });
  assert.deepEqual(await requestTarget(f.platformOrigin, "/slack?bot=resource-a&workspace=fixture-a"),
    { status: 302, location: `${consoleOrigin}/slack?workspace=fixture-a&bot=resource-a`, cookie: undefined });
  for (const path of ["/People?workspace=fixture-a", "/%70eople?workspace=fixture-a", "/next/%2e%2e/people?workspace=fixture-a",
    "/people%2f?workspace=fixture-a", "/people?workspace=fixture-a&work%73pace=fixture-a", "/people?workspace=fixture-a#fragment",
    "/people?workspace=fixture-a&next=https://ignored.example.test", "/slack?workspace=a1&bot=x%2Fy",
    "/slack?workspace=a1&bot=x%252Fy", "/slack?workspace=a1&bot=x&bot=x", `/slack?workspace=a1&bot=${"a".repeat(129)}`]) {
    const result = await requestTarget(f.platformOrigin, path);
    assert.ok(result.status === 400 || result.status === 404, `${path}: ${result.status}`);
    assert.equal(result.location, undefined);
  }
});

test("People scopes its fixed member destination and independently rechecks reader roles", { timeout: 75_000 }, async t => {
  const f = await startRuntimePlatformFixture();
  t.after(() => f.close());
  const [ownerA, ownerB, memberA] = await Promise.all([f.login("people-owner-a@example.test"), f.login("people-owner-b@example.test"), f.login("people-member-a@example.test")]);
  const a = await fixtureAccountWorkspace(f, ownerA.cookie, "People A");
  const b = await fixtureAccountWorkspace(f, ownerB.cookie, "People B");
  await f.pool.query('UPDATE "user" SET name=$1 WHERE id=$2', ["people-member-a", memberA.userId]);
  await f.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [a.organizationId, memberA.userId]);
  const role = (value: "admin" | "member" | null) => transaction(f.pool, db => setWorkspaceMember(db, { kind: "user", userId: ownerA.userId }, a.id, memberA.userId, value));
  const lookup = `${prefix}/portal/people?workspace=${a.slug}`, members = `${prefix}/workspaces/${a.id}/members`;
  const read = (path: string, cookie?: string) => f.request(path, { headers: cookie ? { cookie } : undefined });
  for (const path of [lookup, `${prefix}/portal/people?workspace=no-workspace`]) assert.equal((await read(path)).status, 401);
  assert.equal((await read(`${lookup}&workspace=${b.slug}`)).status, 400);
  for (const path of [lookup, members]) assert.equal((await read(path, ownerB.cookie)).status, 404);
  const ownerLookup = await read(lookup, ownerA.cookie);
  assert.equal(ownerLookup.status, 200);
  assert.deepEqual(await ownerLookup.json(), { workspaceId: a.id, organizationId: a.organizationId });
  assert.equal((await read(lookup, memberA.cookie)).status, 404);
  await role("member");
  for (const path of [lookup, members]) assert.equal((await read(path, memberA.cookie)).status, 404);
  await role("admin");
  assert.equal((await read(lookup, memberA.cookie)).status, 200);
  const membersReply = await read(members, memberA.cookie);
  assert.equal(membersReply.status, 200);
  assert.deepEqual(await membersReply.json(), { workspace: { id: a.id, organizationId: a.organizationId, name: a.name }, members: [
    { userId: memberA.userId, name: "people-member-a", email: "people-member-a@example.test", role: "admin" },
  ], nextAfter: null });
  await role(null);
  assert.equal((await read(members, memberA.cookie)).status, 404);
  assert.equal((await f.pool.query("SELECT count(*)::int AS count FROM momo_workspace_members WHERE workspace_id=$1", [a.id])).rows[0]?.count, 0);
});
