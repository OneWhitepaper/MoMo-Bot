import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { RuntimeSnapshot, SettingsApplied, SoftwareFeature, WorkspaceRole } from "@momo/platform-contracts";
import type { RuntimeSettings } from "@momo/platform-contracts/runtime-settings";
import { transaction } from "../src/database.ts";
import { bindWorkspaceRuntime, databaseTime, replaceWorkspaceEntitlementSource, setWorkspaceMember } from "../src/workspace-access.ts";
import { fixtureAccountWorkspace, fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";

const prefix = "/api/platform/v1";
const settingsPath = (id: string) => `${prefix}/workspaces/${id}/settings`;
const defaults: RuntimeSettings = { brand: null, budgets: {}, billing: {} };
const operator = { kind: "operator", id: "workspace-console-fixture" } as const;
const defaultInstalled = { branding: "default", budget: "off", pricing: "unset" } as const;
const emptySync = { lastAppliedAt: null, lastSeenAt: null, snapshotRevision: null, appliedSettingsRevision: null, installed: null, expiresAt: null };

export async function openWorkspaceConsoleFixture() {
  const platform = await startRuntimePlatformFixture({ runtimeSnapshots: true });
  try {
    const [a, member, b] = await Promise.all([platform.login("settings-owner-a@example.test"), platform.login("settings-member-a@example.test"), platform.login("settings-owner-b@example.test")]);
    const [workspace, other] = await Promise.all([fixtureAccountWorkspace(platform, a.cookie, "Settings A"), fixtureAccountWorkspace(platform, b.cookie, "Settings B")]);
    await platform.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [workspace.organizationId, member.userId]);
    const role = (value: WorkspaceRole | null) => transaction(platform.pool, db => setWorkspaceMember(db, { kind: "user", userId: a.userId }, workspace.id, member.userId, value));
    const account = (user: typeof a) => ({ ...user,
      getSettings: (id = workspace.id) => platform.request(settingsPath(id), { headers: { cookie: user.cookie } }),
      patchSettings: (body: unknown, id = workspace.id) => platform.request(settingsPath(id), { ...fixtureJson(body, { cookie: user.cookie }), method: "PATCH" }),
    });
    const grant = (features: SoftwareFeature[], replace = false) => transaction(platform.pool, async db => {
      const now = await databaseTime(db);
      await replaceWorkspaceEntitlementSource(db, { workspaceId: workspace.id, sourceKind: "direct_operator", actor: operator, now,
        previousSourceId: replace ? workspace.id : null, nextSource: features.length ? { id: workspace.id,
          grants: features.map(feature => ({ feature, expiresAt: new Date(now.getTime() + 3_600_000) })) } : null });
    });
    const bind = (hostname: string) => transaction(platform.pool, db => bindWorkspaceRuntime(db, operator, workspace.id, `https://${hostname}.example.test`));
    const runtime = (token: string) => {
      const authorization = `Bearer ${token}`;
      const runtimeUrl = `${platform.platformOrigin}${prefix}/runtime/self`;
      return {
        async snapshot(): Promise<RuntimeSnapshot> {
          const response = await fetch(runtimeUrl, { headers: { authorization } });
          assert.equal(response.status, 200);
          return await response.json() as RuntimeSnapshot;
        },
        applied: (snapshot: RuntimeSnapshot, installed: SettingsApplied["installed"] = defaultInstalled) => fetch(`${runtimeUrl}/applied`, fixtureJson({
          version: 1, snapshotRevision: snapshot.revision, settingsRevision: snapshot.settingsRevision, issuedAt: snapshot.issuedAt,
          receipt: snapshot.applyReceipt, installed,
        }, { authorization })),
      };
    };
    const audit = async () => (await platform.pool.query(`SELECT organization_id, actor_user_id, operator_id, action, resource_id FROM momo_audit_events
      WHERE resource_id = $1 AND action = 'workspace.settings_changed'`, [workspace.id])).rows;
    return { ...platform, workspace, other, ownerA: account(a), memberA: account(member), ownerB: account(b), role, grant, bind, runtime, audit };
  } catch (error) {
    await platform.close();
    throw error;
  }
}

type Fixture = Awaited<ReturnType<typeof openWorkspaceConsoleFixture>>;

async function expectError(response: Response, status: number, code: string) {
  assert.equal(response.status, status);
  assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/u);
  const value = await response.json();
  assert.deepEqual(Object.keys(value), ["error"]);
  assert.deepEqual(Object.keys(value.error).sort(), ["code", "message"]);
  assert.equal(value.error.code, code);
  assert.equal(typeof value.error.message, "string");
  return value;
}

async function expectView(response: Response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/u);
  const body = await response.json();
  assert.deepEqual(Object.keys(body).sort(), ["canManage", "desired", "editableSections", "sync", "workspace"]);
  assert.deepEqual(Object.keys(body.workspace).sort(), ["id", "name", "organizationId", "slug"]);
  assert.deepEqual(Object.keys(body.sync).sort(), [...Object.keys(emptySync), "state"].sort());
  if (body.sync.installed) assert.deepEqual(Object.keys(body.sync.installed).sort(), ["branding", "budget", "pricing"]);
  if (body.desired) {
    assert.deepEqual(Object.keys(body.desired).sort(), ["revision", "updatedAt", "value"]);
    assert.deepEqual(Object.keys(body.desired.value).sort(), ["billing", "brand", "budgets"]);
  }
  return body;
}

async function dropSuccessfulSave(fixture: Fixture, body: unknown) {
  const path = settingsPath(fixture.workspace.id);
  let status: number | undefined;
  const proxy = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const saved = await fetch(`${fixture.platformOrigin}${path}`, { method: "PATCH",
        headers: { cookie: fixture.ownerA.cookie, origin: fixture.consoleOrigin, "content-type": "application/json" }, body: Buffer.concat(chunks) });
      status = saved.status;
      await saved.arrayBuffer();
    } finally { response.destroy(); }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(0, "127.0.0.1", () => { proxy.off("error", reject); resolve(); });
    });
    await assert.rejects(fetch(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}${path}`, { ...fixtureJson(body), method: "PATCH" }));
    assert.equal(status, 200);
  } finally { await new Promise<void>((resolve, reject) => { proxy.close(error => error ? reject(error) : resolve()); proxy.closeAllConnections(); }); }
}

test("workspace settings enforce tenant authority, validate full replacements and replay one audited save", { timeout: 75_000 }, async t => {
  const fixture = await openWorkspaceConsoleFixture();
  t.after(() => fixture.close());
  const { ownerA, memberA, ownerB, workspace, other } = fixture;
  const initial = await expectView(await ownerA.getSettings());
  assert.deepEqual(initial, { workspace: { id: workspace.id, organizationId: workspace.organizationId, name: workspace.name, slug: workspace.slug },
    canManage: true, desired: { revision: 0, updatedAt: null, value: defaults }, sync: { ...emptySync, state: "not_bound" }, editableSections: [] });
  const untouched = { expectedRevision: 0, value: defaults };
  const forged = { expectedRevision: 0, value: { ...defaults, brand: { name: "Fixture brand" } } };
  const hidden = await expectError(await ownerA.getSettings(randomUUID()), 404, "workspace_not_found");
  for (const result of [await ownerB.getSettings(), await ownerA.getSettings(other.id), await memberA.getSettings(), await ownerB.patchSettings(forged)]) {
    assert.deepEqual(await expectError(result, 404, "workspace_not_found"), hidden);
  }
  for (const role of ["member", "admin"] as const) {
    await fixture.role(role);
    assert.deepEqual(await expectView(await memberA.getSettings()), { ...initial, canManage: false, desired: null });
    await expectError(await memberA.patchSettings(untouched), 403, "permission_denied");
  }
  const path = `${fixture.platformOrigin}${settingsPath(workspace.id)}`;
  await expectError(await fetch(path, { ...fixtureJson(forged, { cookie: ownerA.cookie }), method: "PATCH" }), 403, "origin_required");
  await expectError(await fixture.request(settingsPath(workspace.id), { ...fixtureJson(forged, { cookie: ownerA.cookie, origin: "https://wrong-origin.example.test" }), method: "PATCH" }), 403, "origin_not_allowed");
  await expectError(await fixture.request(settingsPath(workspace.id), { ...fixtureJson(forged), method: "PATCH" }), 401, "sign_in_required");
  for (const input of [{ ...forged, organizationId: other.organizationId }, { expectedRevision: 0 }, { ...forged, expectedRevision: -1 },
    { ...forged, value: { ...defaults, brand: { name: "Fixture brand", secret: "fixture-secret" } } },
    { ...forged, value: { ...defaults, brand: { name: "Fixture brand", logo: "javascript:fixture" } } },
    { ...forged, value: { ...defaults, billing: { prices: { "example/model": { inputPerMillion: 1, outputPerMillion: 2 },
      " example/model ": { inputPerMillion: 1, outputPerMillion: 2 } } } } }]) {
    await expectError(await ownerA.patchSettings(input), 400, "invalid_request");
  }
  await expectError(await ownerA.patchSettings(forged), 403, "feature_unavailable");
  assert.deepEqual(await expectView(await ownerA.getSettings()), initial);
  await fixture.grant(["branding", "pricing"]);
  const value = { ...defaults, brand: { name: "  Fixture brand  " }, billing: { currency: "USD", prices: { " example/model ": { inputPerMillion: 0, outputPerMillion: 2 } } } };
  const save = { expectedRevision: 0, value };
  await dropSuccessfulSave(fixture, save);
  const replayed = await expectView(await ownerA.patchSettings(save));
  assert.deepEqual(replayed.editableSections, ["brand", "billing"]);
  assert.deepEqual(replayed.desired.value, { ...value, brand: { name: "Fixture brand" }, billing: { ...value.billing, prices: { "example/model": { inputPerMillion: 0, outputPerMillion: 2 } } } });
  assert.equal(replayed.desired.revision, 1);
  assert.match(replayed.desired.updatedAt, /^\d{4}-\d\d-\d\dT/u);
  assert.deepEqual(replayed.sync, initial.sync);
  assert.deepEqual(await expectView(await ownerA.patchSettings({ expectedRevision: 0, value: replayed.desired.value })), replayed);
  await expectError(await ownerA.patchSettings({ expectedRevision: 0, value: { ...value, brand: { name: "A different draft" } } }), 409, "settings_revision_conflict");
  await fixture.grant(["pricing"], true);
  await expectError(await ownerA.patchSettings({ expectedRevision: 1, value: { ...value, brand: null } }), 403, "feature_unavailable");
  assert.deepEqual((await expectView(await ownerA.getSettings())).desired, replayed.desired);
  assert.deepEqual(await expectView(await ownerA.patchSettings(save)), { ...replayed, editableSections: ["billing"] });
  assert.deepEqual(await fixture.audit(), [{ organization_id: workspace.organizationId, actor_user_id: ownerA.userId, operator_id: null,
    action: "workspace.settings_changed", resource_id: workspace.id }]);
  await fixture.role(null);
  assert.deepEqual(await expectError(await memberA.getSettings(), 404, "workspace_not_found"), hidden);
});

test("workspace settings distinguish observed, applied, pending, expired, rotated and inaccessible runtime states", { timeout: 75_000 }, async t => {
  const fixture = await openWorkspaceConsoleFixture();
  t.after(() => fixture.close());
  const { ownerA, memberA, workspace } = fixture;
  await fixture.role("member");
  await fixture.grant(["branding"]);
  const first = await fixture.bind("runtime-private-a");
  const runtime = fixture.runtime(first.token);
  assert.deepEqual((await expectView(await ownerA.getSettings())).sync, { ...emptySync, state: "awaiting_runtime" });
  const snapshot = await runtime.snapshot();
  const observed = (await expectView(await ownerA.getSettings())).sync;
  assert.equal(observed.state, "awaiting_runtime");
  assert.match(observed.lastSeenAt, /^\d{4}-\d\d-\d\dT/u);
  assert.equal(observed.lastAppliedAt, null);
  assert.equal((await runtime.applied(snapshot)).status, 204);
  const applied = (await expectView(await ownerA.getSettings())).sync;
  assert.equal(applied.state, "applied");
  assert.equal(applied.lastSeenAt, observed.lastSeenAt);
  assert.match(applied.lastAppliedAt, /^\d{4}-\d\d-\d\dT/u);
  assert.equal(applied.snapshotRevision, snapshot.revision);
  assert.equal(applied.appliedSettingsRevision, 0);
  assert.equal(applied.expiresAt, new Date(snapshot.expiresAt).toISOString());
  assert.deepEqual(applied.installed, defaultInstalled);
  const saved = await expectView(await ownerA.patchSettings({ expectedRevision: 0, value: { ...defaults, brand: { name: "Private desired brand" } } }));
  assert.deepEqual(saved.sync, { ...applied, state: "pending" });
  const summary = await expectView(await memberA.getSettings());
  assert.deepEqual(summary, { ...saved, canManage: false, desired: null, editableSections: [] });
  for (const forbidden of [first.token, first.bindingId, snapshot.applyReceipt, "runtime-private-a.example.test", "Private desired brand"]) {
    assert.ok(!JSON.stringify(summary).includes(forbidden));
  }
  const expired = Date.now() - 1_000;
  await fixture.pool.query("UPDATE momo_runtime_applied_settings SET issued_at_ms = $2::bigint - 60000, expires_at_ms = $2 WHERE binding_id = $1", [first.bindingId, expired]);
  assert.deepEqual((await expectView(await ownerA.getSettings())).sync, { ...applied, expiresAt: new Date(expired).toISOString(), state: "stale" });
  await fixture.bind("runtime-private-b");
  assert.deepEqual((await expectView(await ownerA.getSettings())).sync, { ...emptySync, state: "awaiting_runtime" });
  assert.equal((await runtime.applied(snapshot)).status, 401);
  for (const status of ["suspended", "error", "retained"]) {
    await fixture.pool.query("UPDATE momo_workspaces SET status = $2 WHERE id = $1", [workspace.id, status]);
    const unavailable = await expectView(await ownerA.getSettings());
    assert.deepEqual(unavailable.sync, { ...emptySync, state: "unavailable" });
    assert.deepEqual(unavailable.editableSections, []);
    assert.deepEqual(unavailable.desired, saved.desired);
    await expectError(await ownerA.patchSettings({ expectedRevision: 1, value: defaults }), 409, "workspace_unavailable");
  }
});

function submitRawBody(origin: string, path: string, size: number, chunked = false) {
  return new Promise<number>((resolve, reject) => {
    const request = httpRequest(origin, { path, method: "PATCH", headers: { "content-type": "application/json", ...(chunked ? {} : { "content-length": size }) } }, response => {
      response.resume();
      response.once("end", () => { resolve(response.statusCode!); request.destroy(); });
    });
    request.once("error", reject);
    request.setTimeout(4_000, () => request.destroy(new Error("Settings request did not respond")));
    if (!chunked) { request.flushHeaders(); return; }
    request.write(Buffer.alloc(300_000));
    request.end(Buffer.alloc(size - 300_000));
  });
}

test("workspace settings allow the asset payload only on the exact path and enforce the aggregate limit", { timeout: 60_000 }, async t => {
  const fixture = await openWorkspaceConsoleFixture();
  t.after(() => fixture.close());
  await fixture.grant(["branding"]);
  const inline = (length: number) => `data:image/svg+xml,${"a".repeat(length - "data:image/svg+xml,".length)}`;
  const brand = { name: "Settings images", logo: inline(300_000), favicon: inline(120_000) };
  const result = await expectView(await fixture.ownerA.patchSettings({ expectedRevision: 0, value: { ...defaults, brand } }));
  assert.equal(result.desired.value.brand.logo.length, 300_000);
  assert.equal(result.desired.value.brand.favicon.length, 120_000);
  const path = settingsPath(fixture.workspace.id);
  for (const invalidPath of [`${path}?ignored`, path.replace("settings", "%73ettings"), path.replace("settings", "%2e/settings"), `${prefix}/organizations/${fixture.workspace.organizationId}/invitations`]) {
    assert.equal(await submitRawBody(fixture.platformOrigin, invalidPath, 65_537), 413, invalidPath);
  }
  assert.equal(await submitRawBody(fixture.platformOrigin, path, 524_289), 413);
  assert.equal(await submitRawBody(fixture.platformOrigin, path, 524_289, true), 413);
});
