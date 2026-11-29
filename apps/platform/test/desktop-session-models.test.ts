import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { DesktopEnrollment, DesktopSessionReply, DesktopTokenReply, OrganizationSummary } from "@momo/platform-contracts";
import { createManagementGatewayFixture } from "../../../scripts/platform-gateway/management-fixture.mjs";
import { setModelAssignment } from "../src/model-access.ts";
import { createNewApiGateway, NewApiGatewayError } from "../src/new-api-gateway.ts";
import type { NewApiGateway } from "../src/new-api-gateway.ts";
import { fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";
import type { RuntimePlatformFixture } from "./runtime-fixture.ts";
import { verifiedManagementBinary } from "../../../scripts/platform-runtime/fixture.ts";

const binary = process.env.MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY;
const assignment = { catalog: { anthropic: ["claude-3-5-sonnet-20241022"], openai: ["gpt-4o"], openrouter: ["gpt-4o"] }, credentialQuota: "10000", credentialTtlSeconds: 300 };
const expected = [
  { id: "anthropic", configured: true, models: ["claude-3-5-sonnet-20241022"] },
  { id: "openai", configured: true, models: ["gpt-4o"] },
  { id: "openrouter", configured: true, models: ["gpt-4o"] },
];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function eventually(read: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) { if (await read()) return; await delay(50); }
  assert.fail(`Timed out waiting for ${label}`);
}
async function enroll(fixture: RuntimePlatformFixture, cookie: string, organizationId: string) {
  const begin = () => fixture.request("/api/desktop/enrollment", fixtureJson({ deviceName: "Session catalog fixture", platform: "linux" }));
  let begun = await begin();
  for (let attempt = 0; begun.status === 429 && attempt < 2; attempt++) { await delay(30_500); begun = await begin(); }
  assert.equal(begun.status, 200);
  const flow = await begun.json() as DesktopEnrollment;
  assert.equal((await fixture.request(`/api/platform/v1/desktop-enrollments/${flow.userCode}/approve`, fixtureJson({ organizationId }, { cookie }))).status, 200);
  const issued = await fixture.request("/api/desktop/enrollment/token", fixtureJson({ deviceCode: flow.deviceCode }));
  assert.equal(issued.status, 200);
  return await issued.json() as DesktopTokenReply;
}

test("desktop HTTP sessions publish only current assigned native models and fence delayed catalog reads", { timeout: 240_000, skip: !binary && process.env.MOMO_VERIFY_NATIVE_REQUIRED !== "1" ? "Set MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY for native desktop catalog verification" : false }, async t => {
  const native = await createManagementGatewayFixture({ binary: await verifiedManagementBinary(binary), signal: t.signal });
  t.after(() => native.close());
  const original = createNewApiGateway({ origin: native.managementOrigin, serviceCredential: native.serviceCredential });
  let mode: "native" | "pages" | "empty" | "subset" | "failure" = "native";
  let hold: { reached: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | undefined;
  let provisioning: ReturnType<typeof deferred> | undefined;
  const cursors: Array<string | undefined> = [];
  const gateway: NewApiGateway = { ...original,
    async createKey(accountId, input) { if (provisioning) await provisioning.promise; return original.createKey(accountId, input); },
    async listModels(accountId, page) {
      cursors.push(page?.cursor);
      const paused = hold;
      if (paused) { hold = undefined; paused.reached.resolve(); await paused.release.promise; }
      if (mode === "failure") throw new NewApiGatewayError("unavailable");
      if (mode === "empty") return { items: [], nextCursor: null };
      if (mode === "subset") return { items: [{ id: "claude-3-5-sonnet-20241022" }], nextCursor: null };
      if (mode === "pages") return page?.cursor ? { items: [{ id: "gpt-4o" }, { id: "native-unassigned" }], nextCursor: null }
        : { items: [{ id: "claude-3-5-sonnet-20241022" }], nextCursor: "fixture-page-2" };
      return original.listModels(accountId, page);
    },
  };
  const fixture = await startRuntimePlatformFixture({ managementGateway: gateway });
  t.after(() => fixture.close());
  await fixture.recordEvidence({ event: "desktop_session_native_fixture", evidence: native.evidence });
  const owner = await fixture.login("catalog-owner@example.test");
  const steward = await fixture.login("catalog-steward@example.test");
  async function subject(options: { assigned?: boolean; pending?: boolean } = {}) {
    const created = await fixture.request("/api/platform/v1/organizations", fixtureJson({ name: `Catalog ${randomUUID().slice(0, 8)}` }, { cookie: owner.cookie }));
    assert.equal(created.status, 201);
    const { organization } = await created.json() as { organization: OrganizationSummary };
    await fixture.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'owner')", [organization.id, steward.userId]);
    const accountId = (await fixture.pool.query<{ id: string }>("SELECT id FROM momo_billing_accounts WHERE organization_id=$1", [organization.id])).rows[0].id;
    const wallet = await original.createAccount(randomUUID(), accountId);
    await fixture.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [accountId, wallet.walletId]);
    await native.fundWallet(accountId, "1000000");
    if (options.assigned !== false) await setModelAssignment(fixture.pool, { organizationId: organization.id }, assignment);
    const device = await enroll(fixture, owner.cookie, organization.id);
    const session = () => fixture.request("/api/desktop/session", { headers: { authorization: `Bearer ${device.accessToken}` } });
    const first = await session();
    assert.equal(first.status, 200);
    const initial = await first.json() as DesktopSessionReply;
    if (options.assigned !== false && !options.pending) await eventually(async () => Boolean((await fixture.pool.query("SELECT 1 FROM momo_runtime_credentials WHERE device_id=$1 AND status='ready'", [device.device.id])).rowCount), "actual native ready credential");
    return { organization, accountId, device, session, initial };
  }
  await t.test("all three providers intersect native models, suppress unassigned and unavailable IDs, and paginate", async () => {
    const current = await subject();
    const response = await current.session();
    assert.equal(response.status, 200);
    const body = await response.json() as DesktopSessionReply;
    assert.deepEqual(body.providers, expected);
    assert.equal(/wallet|accountId|gateway_key|sealed_key/.test(JSON.stringify(body)), false);
    mode = "pages"; cursors.length = 0;
    assert.deepEqual((await (await current.session()).json()).providers, expected);
    assert.deepEqual(cursors, [undefined, "fixture-page-2"]);
    mode = "subset";
    assert.deepEqual((await (await current.session()).json()).providers, [expected[0]]);
    mode = "empty";
    assert.deepEqual((await (await current.session()).json()).providers, []);
    mode = "failure";
    const unavailable = await current.session();
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: { code: "desktop_models_unavailable", message: "组织模型列表暂时不可用，请稍后重试。" } });
    mode = "native";
  });
  await t.test("pending native provisioning and absent assignments stay unconfigured", async () => {
    provisioning = deferred();
    try {
      const pending = await subject({ pending: true });
      assert.deepEqual(pending.initial.providers, []);
      assert.deepEqual((await (await pending.session()).json()).providers, []);
    } finally { provisioning.resolve(); provisioning = undefined; }
    const missing = await subject({ assigned: false });
    assert.deepEqual(missing.initial.providers, []);
    assert.deepEqual((await (await missing.session()).json()).providers, []);
  });
  const mutations: Array<[string, (current: Awaited<ReturnType<typeof subject>>) => Promise<unknown>, number]> = [
    ["device revocation", async current => { assert.equal((await fixture.request(`/api/platform/v1/desktop-devices/${current.device.device.id}?organizationId=${current.organization.id}`, { method: "DELETE", headers: { cookie: steward.cookie } })).status, 200); }, 401],
    ["membership role change", async current => { assert.equal((await fixture.request(`/api/platform/v1/organizations/${current.organization.id}/members/${owner.userId}`, { ...fixtureJson({ role: "admin" }, { cookie: steward.cookie }), method: "PATCH" })).status, 204); }, 401],
    ["membership removal", async current => { assert.equal((await fixture.request(`/api/platform/v1/organizations/${current.organization.id}/members/${owner.userId}`, { method: "DELETE", headers: { cookie: steward.cookie } })).status, 204); }, 401],
    ["assignment withdrawal", async current => setModelAssignment(fixture.pool, { organizationId: current.organization.id }, { ...assignment, catalog: { anthropic: [], openai: [], openrouter: [] } }), 503],
    ["wallet binding change", async current => fixture.pool.query("UPDATE momo_gateway_bindings SET wallet_id=$2 WHERE account_id=$1", [current.accountId, "999999999"]), 503],
    ["native credential readiness loss", async current => fixture.pool.query("UPDATE momo_runtime_credentials SET status='revoking' WHERE device_id=$1", [current.device.device.id]), 503],
    ["model bearer revocation", async current => fixture.pool.query("UPDATE momo_model_bearers SET revoked_at=now() WHERE device_id=$1", [current.device.device.id]), 401],
  ];
  for (const [name, mutate, status] of mutations) await t.test(`${name} during native catalog I/O cannot publish a stale provider`, async () => {
    const current = await subject();
    const paused = { reached: deferred(), release: deferred() }; hold = paused;
    const requested = current.session();
    try {
      await Promise.race([paused.reached.promise, delay(10_000).then(() => { throw new Error("Native catalog read did not begin"); })]);
      await mutate(current);
    } finally { paused.release.resolve(); }
    const response = await requested;
    assert.equal(response.status, status);
    const body = await response.json();
    assert.equal("providers" in body, false);
    assert.equal(/omg_|omd_|wallet|accountId|gateway_key|sealed_key/.test(JSON.stringify(body)), false);
  });
});

test("desktop HTTP session without a management gateway stays unconfigured", async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const owner = await fixture.login("catalog-no-gateway@example.test");
    const response = await fixture.request("/api/platform/v1/organizations", fixtureJson({ name: "No gateway catalog" }, { cookie: owner.cookie }));
    assert.equal(response.status, 201);
    const { organization } = await response.json() as { organization: OrganizationSummary };
    await setModelAssignment(fixture.pool, { organizationId: organization.id }, assignment);
    const device = await enroll(fixture, owner.cookie, organization.id);
    const session = await fixture.request("/api/desktop/session", { headers: { authorization: `Bearer ${device.accessToken}` } });
    assert.equal(session.status, 200);
    assert.deepEqual((await session.json()).providers, []);
  } finally { await fixture.close(); }
});
