import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DesktopEnrollment, DesktopSessionReply, DesktopTokenReply, OrganizationSummary } from "@momo/platform-contracts";
import type { ManagedDesktopState } from "../../../electron/managed-desktop.mjs";
import { hashRuntimeToken, setModelAssignment } from "../src/model-access.ts";
import { createNewApiGateway } from "../src/new-api-gateway.ts";
import type { RuntimePlatformFixture } from "./runtime-fixture.ts";
import { startRuntimePlatformFixture } from "./runtime-fixture.ts";

const electronClientModule: unknown = await import("../../../electron/managed-desktop.mjs");
const { createManagedDesktopClient } = electronClientModule as { createManagedDesktopClient(options: {
  store: { read(): Promise<unknown>; write(value: unknown): Promise<void> };
  applyConnection(value: { organizationName: string } | null): Promise<void>;
  openBrowser(uri: string): Promise<void>;
  platform: "linux";
  deviceName: string;
}): { begin(input: { portalOrigin: string }): Promise<ManagedDesktopState>; state(): ManagedDesktopState; close(): void } };

test("account and installation credentials cannot read a desktop session", async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const account = await fixture.login("owner@example.test");
    const response = await fixture.request("/api/desktop/session", { headers: { cookie: account.cookie } });
    assert.equal(response.status, 401);
    const wrong = await fixture.request("/api/desktop/session", { headers: { authorization: "Bearer omb_install_fixture.invalid" } });
    assert.equal(wrong.status, 401);
  } finally { await fixture.close(); }
});

test("enrollment uses distinct codes, ten minutes of validity and native poll errors", async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const config = await fixture.request("/api/public/config");
    assert.equal(config.status, 200);
    assert.deepEqual(await config.json(), { desktopContractVersion: 1, capabilities: { desktopEnrollment: true, deviceRenewal: 1 } });
    const started = await fixture.request("/api/desktop/enrollment", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceName: "Test desktop", platform: "win32" }),
    });
    assert.equal(started.status, 200);
    const flow = await started.json();
    assert.match(flow.deviceCode, /^[A-Za-z0-9_-]{43}$/);
    assert.match(flow.userCode, /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);
    assert.equal(flow.verificationUriComplete, `${fixture.platformOrigin}/enroll?code=${flow.userCode}`);
    assert.equal(flow.expiresIn, 600);
    assert.equal(flow.interval, 5);
    const poll = (code: string) => fixture.request("/api/desktop/enrollment/token", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ deviceCode: code }),
    });
    assert.deepEqual(await (await poll(flow.userCode)).json(), { error: "expired_token" });
    assert.deepEqual(await (await poll(flow.deviceCode)).json(), { error: "authorization_pending" });
    assert.deepEqual(await (await poll(flow.deviceCode)).json(), { error: "slow_down", interval: 10 });
  } finally { await fixture.close(); }
});

test("Electron connects through the platform HTTP fixture and rejects legacy incompatible organization names before approval", async () => {
  const fixture = await startRuntimePlatformFixture();
  let client: { close(): void } | undefined;
  try {
    const owner = await fixture.login("owner@example.test");
    const organization = await makeOrg(fixture, owner.cookie, "Electron-compatible org");
    const rename = (name: string) => fixture.pool.query("UPDATE momo_organizations SET name = $2 WHERE id = $1", [organization.id, name]);
    const rejected = await fixture.request(`${platform}/organizations`, json({ name: "Legacy\norganization" }, { cookie: owner.cookie }));
    assert.equal(rejected.status, 400);
    const pending = await start(fixture);
    assert.equal((await approve(fixture, pending, owner.cookie, organization.id)).status, 200);
    const delivered = await issue(fixture, await start(fixture), owner.cookie, organization.id);
    await rename("Legacy\norganization");
    assert.deepEqual(await (await poll(fixture, pending)).json(), { error: "access_denied" });
    assert.equal((await fixture.request(`${desktop}/session`, { headers: bearer(delivered.accessToken) })).status, 409);
    const delivery = await fixture.pool.query("SELECT id FROM momo_desktop_enrollments WHERE device_id = $1 AND state = 'issued' AND sealed_delivery IS NOT NULL", [delivered.device.id]);
    assert.equal(delivery.rowCount, 1);
    assert.equal((await fixture.request(`${desktop}/session`, { method: "DELETE", headers: bearer(delivered.accessToken) })).status, 200);

    let userCode: string | undefined;
    let persisted: unknown = null;
    const appliedOrganizationNames: string[] = [];
    const desktopClient = createManagedDesktopClient({
      store: { async read() { return persisted; }, async write(value: unknown) { persisted = value; } },
      applyConnection: async value => { if (value) appliedOrganizationNames.push(value.organizationName); },
      openBrowser: async uri => { userCode = new URL(uri).searchParams.get("code") ?? undefined; },
      platform: "linux", deviceName: "Electron HTTP fixture",
    });
    client = desktopClient;
    await desktopClient.begin({ portalOrigin: fixture.platformOrigin });
    assert.ok(userCode);
    const flow = { userCode };
    const approval = await approve(fixture, flow, owner.cookie, organization.id);
    assert.equal(approval.status, 409);
    assert.equal((await approval.json()).error.code, "desktop_organization_name_unsupported");
    assert.equal(desktopClient.state().status, "connecting");
    assert.deepEqual(appliedOrganizationNames, []);
    assert.equal((await fixture.pool.query("SELECT id FROM momo_desktop_devices WHERE organization_id = $1 AND revoked_at IS NULL", [organization.id])).rowCount, 0);
    await rename("Electron-compatible org");
    assert.equal((await approve(fixture, flow, owner.cookie, organization.id)).status, 200);
    const deadline = Date.now() + 8_000;
    while (desktopClient.state().status === "connecting" && Date.now() < deadline) await delay(100);
    assert.equal(desktopClient.state().status, "connected");
    assert.deepEqual(appliedOrganizationNames, ["Electron-compatible org"]);
  } finally {
    client?.close();
    await fixture.close();
  }
});

const desktop = "/api/desktop";
const platform = "/api/platform/v1";
const enrollment = (code: string) => `${platform}/desktop-enrollments/${code}`;
const devices = (org: string, id?: string) => `${platform}/desktop-devices${id ? `/${id}` : ""}?organizationId=${org}`;
const modelPath = `${desktop}/gateway/openai/v1/responses`;
const json = (body: unknown, headers?: Record<string, string>): RequestInit => ({
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});
const bearer = (value: string) => ({ authorization: `Bearer ${value}` });

async function start(fixture: RuntimePlatformFixture, headers?: Record<string, string>) {
  const response = await fixture.request(`${desktop}/enrollment`, json({ deviceName: "Fixture workstation", platform: "win32" }, headers));
  assert.equal(response.status, 200);
  return await response.json() as DesktopEnrollment;
}

async function makeOrg(fixture: RuntimePlatformFixture, cookie: string, name: string) {
  const response = await fixture.request(`${platform}/organizations`, json({ name }, { cookie }));
  assert.equal(response.status, 201);
  return (await response.json()).organization as OrganizationSummary;
}

async function approve(fixture: RuntimePlatformFixture, flow: Pick<DesktopEnrollment, "userCode">, cookie: string, organizationId: string) {
  return fixture.request(`${enrollment(flow.userCode)}/approve`, json({ organizationId }, { cookie }));
}

async function poll(fixture: RuntimePlatformFixture, flow: DesktopEnrollment) {
  return fixture.request(`${desktop}/enrollment/token`, json({ deviceCode: flow.deviceCode }));
}

async function issue(fixture: RuntimePlatformFixture, flow: DesktopEnrollment, cookie: string, organizationId: string) {
  assert.equal((await approve(fixture, flow, cookie, organizationId)).status, 200);
  const response = await poll(fixture, flow);
  assert.equal(response.status, 200);
  return await response.json() as DesktopTokenReply;
}

function fact(ok: unknown, message: string) {
  if (!ok) assert.fail(message);
}

function assertRedacted(value: unknown) {
  fact(!/\b(?:omd|omg)_[A-Za-z0-9_-]{43}\b/.test(JSON.stringify(value)), "Credential leaked into a browser payload");
}

test("verified membership binds approval; delivery is repeatable until the first session and credential purposes stay separate", async () => {
  let walletCalls = 0;
  const gateway = {
    ...createNewApiGateway({ origin: "http://127.0.0.1:1", serviceCredential: randomBytes(32).toString("base64url") }),
    async createAccount(_operationId: string, accountId: string) {
      walletCalls++;
      return { externalAccountId: accountId, walletId: "123", quota: "0", quotaSource: "persisted" as const, usedQuota: "0", usedQuotaSource: "persisted" as const, quotaPerUnit: "500000" };
    },
  };
  const consoleOrigin = "http://127.0.0.1:2";
  const fixture = await startRuntimePlatformFixture({ consoleOrigin, managementGateway: gateway });
  try {
    const owner = await fixture.login("owner@example.test");
    const outsider = await fixture.login("outsider@example.test");
    const a = await makeOrg(fixture, owner.cookie, "First organization");
    const b = await makeOrg(fixture, owner.cookie, "Second organization");
    const other = await makeOrg(fixture, outsider.cookie, "Unrelated organization");
    await setModelAssignment(fixture.pool, { organizationId: b.id }, { catalog: { anthropic: [], openai: ["fixture-model"], openrouter: [] }, credentialQuota: "100", credentialTtlSeconds: 3600 });
    const startedAt = Date.now();
    const flow = await start(fixture);
    const redirect = await fixture.request(`/enroll?code=${flow.userCode}&next=https://redirect.invalid`);
    assert.equal(redirect.status, 303);
    assert.equal(redirect.headers.get("location"), `${consoleOrigin}/enroll?code=${flow.userCode}`);
    assert.equal((await fixture.request(`/enroll?code=${flow.userCode}&code=${flow.userCode}`)).status, 400);
    assert.equal((await fixture.request(enrollment(flow.userCode))).status, 401);
    assert.equal((await approve(fixture, flow, outsider.cookie, a.id)).status, 404);
    assert.equal((await approve(fixture, flow, owner.cookie, other.id)).status, 404);
    assert.equal((await fixture.request(`${enrollment(flow.userCode)}/approve`, json({ organizationId: b.id, userId: outsider.userId }, { cookie: owner.cookie }))).status, 400);
    const review = await (await fixture.request(enrollment(flow.userCode), { headers: { cookie: owner.cookie } })).json();
    assert.deepEqual(review, { device: { name: "Fixture workstation", platform: "windows" }, organizations: [{ id: a.id, name: a.name }, { id: b.id, name: b.name }] });
    assertRedacted(review);
    assert.equal((await approve(fixture, flow, owner.cookie, b.id)).status, 200);
    assert.equal((await approve(fixture, flow, owner.cookie, b.id)).status, 200);
    assert.equal((await approve(fixture, flow, owner.cookie, a.id)).status, 410);

    const firstResponse = await poll(fixture, flow);
    assert.equal(firstResponse.status, 200);
    const first = await firstResponse.json() as DesktopTokenReply;
    fact(/^omd_[A-Za-z0-9_-]{43}$/.test(first.accessToken), "Delivery is missing a desktop token");
    const early = await poll(fixture, flow);
    assert.equal(early.status, 429);
    assert.deepEqual(await early.json(), { error: "slow_down", interval: 10 });
    await fixture.pool.query("UPDATE momo_desktop_enrollments SET poll_after = now() - interval '1 second' WHERE device_id = $1", [first.device.id]);
    const recoveredResponse = await poll(fixture, flow);
    assert.equal(recoveredResponse.status, 200);
    const recovered = await recoveredResponse.json() as DesktopTokenReply;
    fact(recovered.accessToken === first.accessToken, "Recovery changed the token");
    assert.deepEqual(recovered.device, first.device);
    assert.deepEqual(await (await poll(fixture, flow)).json(), { error: "slow_down", interval: 15 });
    assert.equal(first.device.organizationId, b.id);
    assert.equal(first.device.email, "owner@example.test");
    assert.equal(first.device.revokedAt, null);
    assert.equal(first.device.expiresAt, first.expiresAt);
    assert.ok(first.expiresAt >= startedAt + 30 * 86400_000 && first.expiresAt <= Date.now() + 30 * 86400_000);
    const stored = (await fixture.pool.query(`SELECT d.platform, d.authorization_version, m.authorization_version AS member_version, d.credential_hash, e.sealed_delivery,
      extract(epoch FROM e.delivery_until - (d.credential_expires_at - interval '30 days'))::integer AS delivery_ttl,
      extract(epoch FROM e.expires_at - e.created_at)::integer AS ttl
      FROM momo_desktop_enrollments e JOIN momo_desktop_devices d ON d.id = e.device_id
      JOIN momo_memberships m ON m.organization_id = d.organization_id AND m.user_id = d.user_id WHERE d.organization_id = $1`, [b.id])).rows;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].platform, "win32");
    assert.equal(stored[0].authorization_version, stored[0].member_version);
    assert.ok(stored[0].member_version > 1);
    fact(stored[0].credential_hash === hashRuntimeToken(first.accessToken), "Device lookup does not use SHA-256");
    fact(stored[0].sealed_delivery && !stored[0].sealed_delivery.includes(first.accessToken), "Unexpected delivery ciphertext");
    assert.equal(stored[0].ttl, 600);
    assert.equal(stored[0].delivery_ttl, 120);

    const headers = bearer(first.accessToken);
    const sessionResponse = await fixture.request(`${desktop}/session`, { headers });
    assert.equal(sessionResponse.status, 200);
    const session = await sessionResponse.json() as DesktopSessionReply;
    assert.equal(session.desktopContractVersion, 1);
    assert.deepEqual(session.device, first.device);
    assert.deepEqual(session.organization, { id: b.id, name: b.name });
    assert.deepEqual(session.providers, []);
    assert.equal(session.cloudBackups, false);
    fact(/^omg_[A-Za-z0-9_-]{43}$/.test(session.modelAccessToken), "Session is missing a model bearer");
    const again = await (await fixture.request(`${desktop}/session`, { headers })).json() as DesktopSessionReply;
    fact(again.modelAccessToken === session.modelAccessToken, "Concurrent session refresh must reuse a live model bearer");
    assert.deepEqual(await (await poll(fixture, flow)).json(), { error: "expired_token" });
    assert.deepEqual((await fixture.pool.query("SELECT state, sealed_delivery FROM momo_desktop_enrollments WHERE device_id = $1", [first.device.id])).rows[0], { state: "closed", sealed_delivery: null });
    assert.equal((await fixture.request(`${desktop}/session`, { headers: bearer(session.modelAccessToken) })).status, 401);
    assert.equal((await fixture.request(`${platform}/session`, { headers })).status, 401);
    assert.equal((await fixture.request(`${enrollment(flow.userCode)}/deny`, json({}, headers))).status, 401);
    assert.equal((await fixture.request(modelPath, json({ model: "fixture-model" }, headers))).status, 401);
    for (const active of [false, true]) {
      if (active) {
        const accounts = (await (await fixture.request(`${platform}/billing-accounts`, { headers: { cookie: owner.cookie } })).json()).accounts as { id: string; organizationId: string }[];
        const account = accounts.find(row => row.organizationId === b.id);
        assert.ok(account);
        assert.equal((await fixture.request(`${platform}/billing-accounts/${account.id}/activate`, json({}, { cookie: owner.cookie }))).status, 200);
      }
      const pending = await fixture.request(modelPath, json({ model: "fixture-model" }, bearer(session.modelAccessToken)));
      assert.equal(pending.status, 503);
      assert.equal((await pending.json()).error.code, "runtime_credential_pending");
      assert.equal(walletCalls, Number(active));
    }
    assert.equal((await fixture.request(devices(b.id), { headers: { cookie: outsider.cookie } })).status, 404);
    const teammate = await fixture.login("teammate@example.test");
    await fixture.pool.query("INSERT INTO momo_memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')", [b.id, teammate.userId]);
    assert.deepEqual(await (await fixture.request(devices(b.id), { headers: { cookie: teammate.cookie } })).json(), { devices: [] });
    assert.equal((await fixture.request(devices(b.id, first.device.id), { method: "DELETE", headers: { cookie: teammate.cookie } })).status, 404);
    await fixture.pool.query("UPDATE momo_memberships SET role = 'admin' WHERE organization_id = $1 AND user_id = $2", [b.id, teammate.userId]);
    assert.deepEqual(await (await fixture.request(devices(b.id), { headers: { cookie: teammate.cookie } })).json(), { devices: [] });
    const listing = await (await fixture.request(devices(b.id), { headers: { cookie: owner.cookie } })).json();
    assert.equal(listing.devices.length, 1);
    assert.equal(listing.devices[0].platform, "windows");
    assertRedacted(listing);
    assert.deepEqual(await (await fixture.request(`${platform}/installations`, { headers: { cookie: owner.cookie } })).json(), { installations: [] });
    assert.equal((await fixture.request(`${desktop}/heartbeat`, json({ platform: "win32", appVersion: "1.2.3", policyVersion: 0 }, headers))).status, 200);
    assert.equal((await fixture.request(`${desktop}/heartbeat`, json({ platform: "linux" }, headers))).status, 400);
    const renewal = await (await fixture.request(`${desktop}/session/renew`, json({ platform: "win32", appVersion: "1.2.3" }, headers))).json();
    assert.ok(renewal.expiresAt > first.expiresAt);
    assert.equal(renewal.device.id, first.device.id);
    assert.equal(renewal.accessToken, undefined);
    const scheduled = (await fixture.pool.query<{ id: string; status: string; device_id: string; create_request: { creatorId: string; models: string[]; quota: string } }>(`SELECT c.id,c.status,c.device_id,c.create_request FROM momo_runtime_credentials c
      JOIN momo_billing_accounts a ON a.id = c.account_id AND a.organization_id = c.organization_id
      WHERE c.device_id = $1 AND c.organization_id = $2 AND c.status = 'pending'`, [first.device.id, b.id])).rows;
    assert.equal(scheduled.length, 1);
    const credentialId = scheduled[0].id;
    assert.equal(scheduled[0].device_id, first.device.id);
    assert.equal(scheduled[0].create_request.creatorId, `runtime:${credentialId}`);
    assert.deepEqual(scheduled[0].create_request.models, ["fixture-model"]);
    assert.equal(scheduled[0].create_request.quota, "100");
    assert.equal((await fixture.request(devices(a.id, first.device.id), { method: "DELETE", headers: { cookie: owner.cookie } })).status, 404);
    assert.equal((await fixture.request(devices(b.id, first.device.id), { method: "DELETE", headers: { cookie: teammate.cookie } })).status, 200);
    for (let retry = 0; retry < 2; retry++) {
      const canceled = await fixture.request(`${desktop}/session`, { method: "DELETE", headers });
      assert.equal(canceled.status, 200);
      assert.deepEqual(await canceled.json(), { ok: true });
    }
    assert.equal((await fixture.request(`${desktop}/session/renew`, json({ platform: "win32" }, headers))).status, 401);
    assert.equal((await fixture.request(`${desktop}/session`, { headers })).status, 401);
    assert.equal((await fixture.request(modelPath, json({}, bearer(session.modelAccessToken)))).status, 401);
    const { rows } = await fixture.pool.query("SELECT count(*)::int AS count FROM momo_audit_events WHERE action = 'desktop_device.revoked' AND resource_id = $1", [first.device.id]);
    assert.equal(rows[0].count, 1);
    assert.deepEqual((await fixture.pool.query(`SELECT c.status,
      (SELECT count(*)::int FROM momo_runtime_jobs j WHERE j.credential_id = c.id AND j.kind = 'revoke') AS revoke_jobs,
      (SELECT count(*)::int FROM momo_runtime_jobs j WHERE j.credential_id = c.id AND j.kind = 'provision') AS provision_jobs
      FROM momo_runtime_credentials c WHERE c.id = $1`, [credentialId])).rows, [{ status: "revoking", revoke_jobs: 1, provision_jobs: 1 }]);
  } finally { await fixture.close(); }
});

test("capped polling recovers a lost grant after 80 seconds and expires unacknowledged grants at 120 seconds", async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const owner = await fixture.login("owner@example.test");
    const org = await makeOrg(fixture, owner.cookie, "Capped polling fixture");
    await fixture.pool.query(`CREATE SCHEMA enrollment_clock;
      CREATE TABLE enrollment_clock.current_time (value timestamptz NOT NULL);
      INSERT INTO enrollment_clock.current_time VALUES (pg_catalog.clock_timestamp());
      CREATE FUNCTION enrollment_clock.clock_timestamp() RETURNS timestamptz VOLATILE LANGUAGE sql
        AS 'SELECT value FROM enrollment_clock.current_time'`);
    const clockErrors: unknown[] = [];
    fixture.pool.on("acquire", client => {
      void client.query("SET search_path TO enrollment_clock, public, pg_catalog").catch(error => { clockErrors.push(error); });
    });
    const advance = async (seconds: number) => {
      await fixture.pool.query("UPDATE enrollment_clock.current_time SET value = value + $1::int * interval '1 second'", [seconds]);
      assert.deepEqual(clockErrors, []);
    };
    const readDelivery = async (flow: DesktopEnrollment) => (await fixture.pool.query<{
      state: string; poll_interval: number; delivery_until: Date | null; sealed_delivery: string | null; device_id: string;
      revoked_at: Date | null; delivery_ttl: number | null; wait_seconds: number;
    }>(`SELECT e.state, e.poll_interval, e.delivery_until, e.sealed_delivery, e.device_id, d.revoked_at,
      extract(epoch FROM e.delivery_until - (d.credential_expires_at - interval '30 days'))::int AS delivery_ttl,
      extract(epoch FROM e.poll_after - clock_timestamp())::int AS wait_seconds
      FROM momo_desktop_enrollments e JOIN momo_desktop_devices d ON d.id = e.device_id
      WHERE e.device_code_hash = $1`, [hashRuntimeToken(flow.deviceCode)])).rows[0];

    const flow = await start(fixture);
    assert.deepEqual(await (await poll(fixture, flow)).json(), { error: "authorization_pending" });
    for (const interval of [10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 60]) {
      const early = await poll(fixture, flow);
      assert.equal(early.status, 429);
      assert.deepEqual(await early.json(), { error: "slow_down", interval });
    }
    assert.equal((await approve(fixture, flow, owner.cookie, org.id)).status, 200);
    await advance(60);
    const initialResponse = await poll(fixture, flow);
    assert.equal(initialResponse.status, 200);
    const lostGrant = await initialResponse.json() as DesktopTokenReply;
    const issued = await readDelivery(flow);
    assert.equal(issued.poll_interval, 60);
    assert.equal(issued.wait_seconds, 60);
    fact(issued.sealed_delivery, "Issued delivery was not sealed");

    await advance(20);
    await advance(60);
    const replay = await poll(fixture, flow);
    assert.equal(replay.status, 200, "Grant must remain recoverable after one timed-out request and a capped retry");
    const recovered = await replay.json() as DesktopTokenReply;
    fact(recovered.accessToken === lostGrant.accessToken, "Recovery changed the token");
    assert.deepEqual(recovered.device, lostGrant.device);
    assert.equal(recovered.expiresAt, lostGrant.expiresAt);
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS count FROM momo_desktop_devices")).rows[0].count, 1);
    const replayed = await readDelivery(flow);
    assert.equal(replayed.device_id, lostGrant.device.id);
    assert.equal(issued.delivery_ttl, 120);
    assert.deepEqual(replayed.delivery_until, issued.delivery_until);
    fact(replayed.sealed_delivery === issued.sealed_delivery, "Recovery changed the sealed grant");
    const earlyReplay = await poll(fixture, flow);
    assert.equal(earlyReplay.status, 429);
    assert.deepEqual(await earlyReplay.json(), { error: "slow_down", interval: 60 });
    assert.equal((await fixture.request(`${desktop}/session`, { headers: bearer(recovered.accessToken) })).status, 200);
    assert.deepEqual(await (await poll(fixture, flow)).json(), { error: "expired_token" });
    const acknowledged = await readDelivery(flow);
    assert.equal(acknowledged.state, "closed");
    assert.equal(acknowledged.delivery_until, null);
    assert.equal(acknowledged.sealed_delivery, null);
    assert.equal(acknowledged.revoked_at, null);

    const orphan = await start(fixture);
    const orphanGrant = await issue(fixture, orphan, owner.cookie, org.id);
    const orphanDeadline = (await readDelivery(orphan)).delivery_until;
    assert.ok(orphanDeadline);
    await advance(119);
    const stillRecoverable = await poll(fixture, orphan);
    assert.equal(stillRecoverable.status, 200);
    fact((await stillRecoverable.json()).accessToken === orphanGrant.accessToken, "Unacknowledged delivery changed before expiry");
    await advance(1);
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await readDelivery(orphan)).revoked_at) break;
      await delay(150);
    }
    const expired = await readDelivery(orphan);
    assert.deepEqual(expired.revoked_at, orphanDeadline, "Server cleanup must revoke the orphan at its original deadline without another request");
    assert.equal(expired.state, "closed");
    assert.equal(expired.delivery_until, null);
    assert.equal(expired.sealed_delivery, null);
    assert.equal((await fixture.request(`${desktop}/session`, { headers: bearer(orphanGrant.accessToken) })).status, 401);
    assert.deepEqual(await (await poll(fixture, orphan)).json(), { error: "expired_token" });
    assert.equal((await readDelivery(flow)).revoked_at, null);
  } finally { await fixture.close(); }
});

test("denial, expiry, revoked membership, and unacknowledged delivery are terminal", async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const owner = await fixture.login("owner@example.test");
    const member = await fixture.login("member@example.test");
    const org = await makeOrg(fixture, owner.cookie, "Revocation fixture");
    await fixture.pool.query("INSERT INTO momo_memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')", [org.id, member.userId]);
    const denied = await start(fixture);
    assert.equal((await fixture.request(`${enrollment(denied.userCode)}/deny`, json({ userId: owner.userId }, { cookie: member.cookie }))).status, 400);
    assert.equal((await fixture.request(`${enrollment(denied.userCode)}/deny`, { method: "POST", headers: { cookie: member.cookie } })).status, 200);
    assert.equal((await approve(fixture, denied, owner.cookie, org.id)).status, 410);
    assert.deepEqual(await (await poll(fixture, denied)).json(), { error: "access_denied" });
    const expired = await start(fixture);
    await fixture.pool.query("UPDATE momo_desktop_enrollments SET created_at = now() - interval '601 seconds', expires_at = now() - interval '1 second' WHERE device_code_hash = $1", [hashRuntimeToken(expired.deviceCode)]);
    assert.equal((await approve(fixture, expired, owner.cookie, org.id)).status, 410);
    assert.deepEqual(await (await poll(fixture, expired)).json(), { error: "expired_token" });
    const stale = await start(fixture);
    assert.equal((await approve(fixture, stale, member.cookie, org.id)).status, 200);
    const removed = await fixture.request(`${platform}/organizations/${org.id}/members/${member.userId}`, { method: "DELETE", headers: { cookie: owner.cookie } });
    assert.equal(removed.status, 204);
    await fixture.pool.query("INSERT INTO momo_memberships (organization_id, user_id, role) VALUES ($1, $2, 'member')", [org.id, member.userId]);
    assert.deepEqual(await (await poll(fixture, stale)).json(), { error: "access_denied" });
    assert.deepEqual(await (await poll(fixture, stale)).json(), { error: "expired_token" });
    const orphan = await start(fixture);
    const result = await issue(fixture, orphan, owner.cookie, org.id);
    await fixture.pool.query("UPDATE momo_desktop_enrollments SET delivery_until = now() - interval '1 second' WHERE device_id = $1", [result.device.id]);
    assert.equal((await fixture.request(`${desktop}/session`, { headers: bearer(result.accessToken) })).status, 401);
    let revoked = false;
    for (let attempt = 0; attempt < 50 && !revoked; attempt++) {
      const { rows } = await fixture.pool.query(`SELECT d.revoked_at, e.sealed_delivery, e.state FROM momo_desktop_devices d
        JOIN momo_desktop_enrollments e ON e.device_id = d.id WHERE d.id = $1`, [result.device.id]);
      revoked = Boolean(rows[0]?.revoked_at && rows[0].sealed_delivery === null && rows[0].state === "closed");
      if (!revoked) await delay(150);
    }
    assert.ok(revoked, "Server lifecycle must revoke abandoned delivery without a follow-up poll");
    assert.deepEqual(await (await poll(fixture, orphan)).json(), { error: "expired_token" });
    assert.equal((await fixture.pool.query("SELECT count(*)::int AS count FROM momo_desktop_devices")).rows[0].count, 1);
    const canceled = await start(fixture);
    const cancelReceipt = await issue(fixture, canceled, owner.cookie, org.id);
    await fixture.pool.query("UPDATE momo_desktop_enrollments SET poll_after = now() - interval '1 second' WHERE device_id = $1", [cancelReceipt.device.id]);
    const requests = await Promise.all([
      fixture.request(`${desktop}/session`, { method: "DELETE", headers: bearer(cancelReceipt.accessToken) }),
      poll(fixture, canceled),
    ]);
    assert.equal(requests[0].status, 200);
    assert.deepEqual(await requests[0].json(), { ok: true });
    if (requests[1].ok) {
      const retry = await requests[1].json() as DesktopTokenReply;
      fact(retry.accessToken === cancelReceipt.accessToken, "Cancellation created a second credential");
    } else assert.deepEqual(await requests[1].json(), { error: "expired_token" });
    assert.equal((await fixture.request(`${desktop}/session`, { headers: bearer(cancelReceipt.accessToken) })).status, 401);
    assert.deepEqual(await (await poll(fixture, canceled)).json(), { error: "expired_token" });
  } finally { await fixture.close(); }
});

test("bearer cleanup preserves live rotation overlap and native revocation records", async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const owner = await fixture.login("owner@example.test");
    const organization = await makeOrg(fixture, owner.cookie, "Bearer cleanup");
    const flow = await start(fixture);
    const enrollmentGrant = await issue(fixture, flow, owner.cookie, organization.id);
    const deviceId = enrollmentGrant.device.id;
    const headers = bearer(enrollmentGrant.accessToken);
    const session = async () => {
      const response = await fixture.request(`${desktop}/session`, { headers });
      assert.equal(response.status, 200);
      return (await response.json() as DesktopSessionReply).modelAccessToken;
    };
    const shortenBearer = async (token: string) => {
      const result = await fixture.pool.query("UPDATE momo_model_bearers SET expires_at = now() + interval '90 seconds' WHERE token_hash = $1", [hashRuntimeToken(token)]);
      assert.equal(result.rowCount, 1);
    };
    const first = await session();
    await shortenBearer(first);
    const overlap = await session();
    await shortenBearer(overlap);
    const current = await session();

    const retiredDevice = await issue(fixture, await start(fixture), owner.cookie, organization.id);
    const retiredSession = await fixture.request(`${desktop}/session`, { headers: bearer(retiredDevice.accessToken) });
    assert.equal(retiredSession.status, 200);
    const revoked = (await retiredSession.json() as DesktopSessionReply).modelAccessToken;
    const nativeId = randomUUID();
    await fixture.pool.query(`INSERT INTO momo_runtime_credentials
      (id, account_id, organization_id, device_id, assignment_revision, authorization_version, operation_id, expires_at, status)
      SELECT $1, a.id, d.organization_id, d.id, 1, d.authorization_version, $2, now() + interval '1 hour', 'pending'
      FROM momo_desktop_devices d JOIN momo_billing_accounts a ON a.organization_id = d.organization_id WHERE d.id = $3`,
    [nativeId, randomUUID(), retiredDevice.device.id]);
    assert.equal((await fixture.request(devices(organization.id, retiredDevice.device.id), { method: "DELETE", headers: { cookie: owner.cookie } })).status, 200);

    await fixture.pool.query("UPDATE momo_model_bearers SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [hashRuntimeToken(first)]);
    const purgeableHashes = [first, revoked].map(hashRuntimeToken);
    const deadline = Date.now() + 8_000;
    let remaining = 2;
    while (remaining > 0 && Date.now() < deadline) {
      remaining = (await fixture.pool.query("SELECT id FROM momo_model_bearers WHERE token_hash = ANY($1)", [purgeableHashes])).rowCount ?? remaining;
      if (remaining > 0) await delay(100);
    }
    assert.equal(remaining, 0, "Desktop cleanup must purge expired and revoked bearer rows");
    assert.equal((await fixture.pool.query("SELECT id FROM momo_model_bearers WHERE device_id = $1 AND token_hash = ANY($2) AND revoked_at IS NULL AND expires_at > now()", [deviceId, [overlap, current].map(hashRuntimeToken)])).rowCount, 2);
    assert.deepEqual((await fixture.pool.query(`SELECT c.status, j.kind FROM momo_runtime_credentials c
      JOIN momo_runtime_jobs j ON j.credential_id = c.id WHERE c.id = $1`, [nativeId])).rows, [{ status: "revoking", kind: "revoke" }]);
    assert.equal((await fixture.pool.query("SELECT id FROM momo_audit_events WHERE action = 'desktop_device.revoked' AND resource_id = $1", [retiredDevice.device.id])).rowCount, 1);
  } finally { await fixture.close(); }
});

test("trusted-source start rate, pending caps and poll backoff do not evict accepted flows", async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const inputs = Array.from({ length: 6 }, (_, index) => json({ deviceName: "Fixture", platform: "linux" }, {
      "x-forwarded-for": `192.0.2.${index + 1}`, "x-momo-client-ip": `192.0.2.${index + 1}`, "x-momo-proxy-secret": randomUUID(),
    }));
    const first = await Promise.all(inputs.map(input => fixture.request(`${desktop}/enrollment`, input)));
    assert.deepEqual(first.map(response => response.status).sort(), [200, 200, 200, 200, 200, 429]);
    const kept = await first.find(response => response.ok)!.json() as DesktopEnrollment;
    assert.deepEqual(await (await poll(fixture, kept)).json(), { error: "authorization_pending" });
    for (let interval = 10; interval <= 65; interval += 5) {
      const response = await poll(fixture, kept);
      assert.equal(response.status, 429);
      assert.deepEqual(await response.json(), { error: "slow_down", interval: Math.min(60, interval) });
    }
    for (let batch = 0; batch < 2; batch++) {
      await fixture.pool.query("UPDATE momo_desktop_enrollments SET created_at = now() - interval '61 seconds'");
      if (batch === 0) for (let index = 0; index < 5; index++) await start(fixture);
    }
    assert.equal((await fixture.request(`${desktop}/enrollment`, inputs[0])).status, 429);
    const { rows } = await fixture.pool.query("SELECT count(*)::int AS count FROM momo_desktop_enrollments");
    assert.equal(rows[0].count, 10);
    await fixture.pool.query(`UPDATE momo_desktop_enrollments SET source_hash = repeat('f', 64)`);
    await fixture.pool.query(`INSERT INTO momo_desktop_enrollments (id, user_code_hash, device_code_hash, source_hash, platform, device_name, created_at, expires_at)
      SELECT gen_random_uuid(), lpad(to_hex(n), 64, '0'), lpad(to_hex(n), 64, '0'), repeat('f', 64), 'linux', 'Fixture', now(), now() + interval '10 minutes'
      FROM generate_series(1, 9990) AS n`);
    assert.equal((await fixture.request(`${desktop}/enrollment`, inputs[0])).status, 429);
    assert.deepEqual(await (await poll(fixture, kept)).json(), { error: "slow_down", interval: 60 });
  } finally { await fixture.close(); }
});
