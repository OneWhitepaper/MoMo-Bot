import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { InstallationSummary, OrganizationSummary, PlatformSession, WorkspaceSummary } from "@momo/platform-contracts";
import { connectDatabase, migrate } from "../src/database.ts";
import { createPlatformServer } from "../src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";

const prefix = "/api/platform/v1";
async function listen(server: Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server): Promise<void> {
  server.closeIdleConnections();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
interface Account { cookie: string; bearer: string; unsigned: string; session: PlatformSession }

test("platform HTTP workflows use isolated PostgreSQL and real email OTP authentication", { timeout: 120_000 }, async t => {
  const database = await createFixtureDatabase();
  const mailbox = createMailbox();
  const config = createTestConfig("http://127.0.0.1:3001");
  let server = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail });
  let baseURL = await listen(server);
  const request = async (path: string, options: { method?: string; body?: unknown; account?: Account; bearer?: string; origin?: string | null; headers?: Record<string, string> } = {}) => {
    const headers = new Headers(options.headers);
    if (options.origin !== null) headers.set("origin", options.origin ?? config.origin);
    if (options.account) headers.set("cookie", options.account.cookie);
    if (options.bearer) headers.set("authorization", `Bearer ${options.bearer}`);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    return fetch(`${baseURL}${path}`, { method: options.method ?? "GET", headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  };
  const login = async (email: string): Promise<Account> => {
    const sent = await request("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email, type: "sign-in" }, headers: { "x-momo-client-ip": "203.0.113.10", "x-forwarded-for": "203.0.113.10" } });
    assert.equal(sent.status, 200, await sent.text());
    const otp = mailbox.messages.filter(message => message.to === email).at(-1)?.text.match(/\b\d{8}\b/)?.[0];
    assert.ok(otp);
    const verification = await database.pool.query<{ value: string }>('SELECT value FROM "verification"');
    assert.ok(verification.rows.every(row => !row.value.includes(otp)));
    if (email === "owner@example.test") {
      const wrong = `${otp[0] === "0" ? "1" : "0"}${otp.slice(1)}`;
      assert.equal((await request("/api/auth/sign-in/email-otp", { method: "POST", body: { email, otp: wrong } })).status, 400);
    }
    const signedIn = await request("/api/auth/sign-in/email-otp", { method: "POST", body: { email, otp } });
    assert.equal(signedIn.status, 200, signedIn.status === 200 ? "" : await signedIn.text());
    const payload = await signedIn.json() as { token: string };
    const cookie = signedIn.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const bearer = signedIn.headers.get("set-auth-token");
    assert.ok(cookie);
    assert.ok(bearer);
    assert.equal((await request("/api/auth/sign-in/email-otp", { method: "POST", body: { email, otp } })).status, 400);
    const response = await request(`${prefix}/session`, { headers: { cookie } });
    assert.equal(response.status, 200, response.status === 200 ? "" : await response.text());
    return { cookie, bearer, unsigned: payload.token, session: await response.json() as PlatformSession };
  };
  let owner: Account;
  let member: Account;
  let outsider: Account;
  let organization: OrganizationSummary;
  let workspace: WorkspaceSummary;
  let installation: InstallationSummary;
  let deviceToken: string;
  try {
    await t.test("email OTP creates persisted verified users and signed account sessions", async () => {
      owner = await login("owner@example.test");
      member = await login("member@example.test");
      outsider = await login("outsider@example.test");
      assert.deepEqual(owner.session.organizations, []);
      assert.equal((await request(`${prefix}/session`, { bearer: owner.bearer, origin: null })).status, 200);
      assert.equal((await request(`${prefix}/session`, { bearer: owner.unsigned, origin: null })).status, 401);
      assert.equal((await request(`${prefix}/session`)).status, 401);
      const sessions = await database.pool.query<{ ipAddress: string }>('SELECT "ipAddress" FROM "session"');
      assert.ok(sessions.rows.every(row => !row.ipAddress.includes("203.0.113")));
      const rateKeys = await database.pool.query<{ key: string }>('SELECT key FROM "rateLimit"');
      assert.ok(rateKeys.rows.length > 0);
      assert.ok(rateKeys.rows.every(row => !row.key.includes("203.0.113")));
    });
    await t.test("cookie mutations require trusted origins; malformed fields and oversized bodies are refused", async () => {
      assert.equal((await request(`${prefix}/organizations`, { method: "POST", account: owner, body: { name: "CSRF" }, origin: null })).status, 403);
      assert.equal((await request(`${prefix}/organizations`, { method: "POST", account: owner, body: { name: "CSRF" }, origin: "https://attacker.example" })).status, 403);
      assert.equal((await request(`${prefix}/organizations`, { method: "POST", account: owner, body: { name: "", role: "owner" } })).status, 400);
      assert.equal((await request(`${prefix}/organizations`, { method: "POST", account: owner, body: { name: "x".repeat(70_000) } })).status, 413);
      const created = await request(`${prefix}/organizations`, { method: "POST", bearer: owner.bearer, origin: null, body: { name: "MoMo fixture" } });
      assert.equal(created.status, 201);
      organization = (await created.json() as { organization: OrganizationSummary }).organization;
      assert.equal(organization.role, "owner");
    });
    await t.test("organization reads and writes remain isolated across users", async () => {
      assert.equal((await request(`${prefix}/organizations/${organization.id}/members`, { account: outsider })).status, 404);
      assert.equal((await request(`${prefix}/overview?organizationId=${organization.id}`, { account: outsider })).status, 404);
      assert.equal((await request(`${prefix}/workspaces?organizationId=${organization.id}`, { account: outsider })).status, 404);
      assert.equal((await request(`${prefix}/organizations/${organization.id}/members/${owner.session.user.id}`, { method: "DELETE", account: outsider })).status, 404);
      const response = await request(`${prefix}/organizations`, { account: outsider });
      assert.deepEqual(await response.json(), { organizations: [] });
    });
    await t.test("invitation secrets are hashed, restricted to the recipient, consumed once, and never returned", async () => {
      const sent = await request(`${prefix}/organizations/${organization.id}/invitations`, { method: "POST", account: owner, body: { email: "member@example.test", role: "member" } });
      assert.equal(sent.status, 201);
      const payload = await sent.json() as { invitation: { id: string } };
      const text = mailbox.messages.filter(message => message.to === "member@example.test").at(-1)!.text;
      const token = new URL(text.match(/http[^\s]+/)![0]).searchParams.get("token")!;
      assert.equal(JSON.stringify(payload).includes(token), false);
      const stored = await database.pool.query<{ token_hash: string }>("SELECT token_hash FROM momo_invitations WHERE id = $1", [payload.invitation.id]);
      assert.notEqual(stored.rows[0].token_hash, token);
      assert.equal((await request(`${prefix}/invitations/accept`, { method: "POST", account: outsider, body: { token } })).status, 403);
      const accepted = await request(`${prefix}/invitations/accept`, { method: "POST", account: member, body: { token } });
      assert.equal(accepted.status, 200);
      assert.equal((await request(`${prefix}/invitations/accept`, { method: "POST", account: member, body: { token } })).status, 409);
      assert.equal((await request(`${prefix}/organizations/${organization.id}/invitations`, { method: "POST", account: member, body: { email: "outsider@example.test", role: "admin" } })).status, 403);
      assert.equal((await request(`${prefix}/workspaces`, { method: "POST", account: member, body: { organizationId: organization.id, name: "Denied", slug: "denied" } })).status, 403);
    });
    await t.test("revoked and expired invitations cannot create memberships", async () => {
      for (const action of ["revoke", "expire"] as const) {
        const sent = await request(`${prefix}/organizations/${organization.id}/invitations`, { method: "POST", account: owner, body: { email: "outsider@example.test", role: "member" } });
        assert.equal(sent.status, 201);
        const id = (await sent.json() as { invitation: { id: string } }).invitation.id;
        const token = new URL(mailbox.messages.at(-1)!.text.match(/http[^\s]+/)![0]).searchParams.get("token");
        if (action === "revoke") assert.equal((await request(`${prefix}/organizations/${organization.id}/invitations/${id}`, { method: "DELETE", account: owner })).status, 204);
        else await database.pool.query("UPDATE momo_invitations SET expires_at = now() - interval '1 second' WHERE id = $1", [id]);
        assert.equal((await request(`${prefix}/invitations/accept`, { method: "POST", account: outsider, body: { token } })).status, 409);
      }
    });
    await t.test("concurrent owner demotions cannot remove the final owner", async () => {
      const base = `${prefix}/organizations/${organization.id}/members`;
      assert.equal((await request(`${base}/${member.session.user.id}`, { method: "PATCH", account: owner, body: { role: "owner" } })).status, 204);
      const results = await Promise.all([
        request(`${base}/${owner.session.user.id}`, { method: "PATCH", account: owner, body: { role: "admin" } }),
        request(`${base}/${member.session.user.id}`, { method: "PATCH", account: member, body: { role: "admin" } }),
      ]);
      assert.deepEqual(results.map(response => response.status).sort(), [204, 409]);
      const owners = await database.pool.query<{ user_id: string }>("SELECT user_id FROM momo_memberships WHERE organization_id = $1 AND role = 'owner'", [organization.id]);
      assert.equal(owners.rowCount, 1);
      const currentOwner = owners.rows[0].user_id === owner.session.user.id ? owner : member;
      assert.equal((await request(`${base}/${owner.session.user.id}`, { method: "PATCH", account: currentOwner, body: { role: "owner" } })).status, 204);
      assert.equal((await request(`${base}/${member.session.user.id}`, { method: "PATCH", account: owner, body: { role: "admin" } })).status, 204);
      assert.equal((await request(`${base}/${owner.session.user.id}`, { method: "PATCH", account: member, body: { role: "member" } })).status, 403);
      assert.equal((await request(`${base}/${owner.session.user.id}`, { method: "DELETE", account: owner })).status, 409);
    });
    await t.test("workspaces are real persistent metadata with registered status", async () => {
      const input = { organizationId: organization.id, name: "MoMo workspace", slug: "momo-fixture" };
      const created = await request(`${prefix}/workspaces`, { method: "POST", account: owner, body: input });
      assert.equal(created.status, 201);
      workspace = (await created.json() as { workspace: WorkspaceSummary }).workspace;
      assert.equal(workspace.status, "registered");
      assert.equal((await request(`${prefix}/workspaces`, { method: "POST", account: owner, body: input })).status, 409);
    });
    await t.test("device credentials are separate from account sessions and can be rotated and revoked", async () => {
      const input = { clientInstanceId: "fixture-desktop-instance", name: "Fixture Mac", platform: "darwin" };
      const created = await request(`${prefix}/installations`, { method: "POST", account: owner, body: input });
      assert.equal(created.status, 201);
      const payload = await created.json() as { installation: InstallationSummary; credential: string };
      installation = payload.installation;
      deviceToken = payload.credential;
      assert.equal((await request(`${prefix}/installations`, { method: "POST", account: owner, body: input })).status, 409);
      assert.equal((await request(`${prefix}/session`, { bearer: deviceToken })).status, 401);
      assert.equal((await request("/v1/installations/self", { bearer: owner.bearer })).status, 401);
      assert.equal((await request("/v1/installations/self", { bearer: deviceToken })).status, 200);
      assert.equal((await request(`${prefix}/installations/${installation.id}`, { method: "DELETE", account: outsider })).status, 404);
      assert.equal((await request(`${prefix}/installations/${installation.id}/credentials/rotate`, { method: "POST", account: outsider })).status, 404);
      const listed = await request(`${prefix}/installations`, { account: owner });
      assert.equal((await listed.text()).includes(deviceToken), false);
      const rotated = await request(`${prefix}/installations/${installation.id}/credentials/rotate`, { method: "POST", account: owner });
      assert.equal(rotated.status, 200);
      const next = (await rotated.json() as { credential: string }).credential;
      assert.equal((await request("/v1/installations/self", { bearer: deviceToken })).status, 401);
      assert.equal((await request("/v1/installations/self", { bearer: next })).status, 200);
      assert.equal((await request(`${prefix}/installations/${installation.id}/credentials/rotate`, { method: "POST", account: owner })).status, 429);
      assert.equal((await request(`${prefix}/installations/${installation.id}`, { method: "DELETE", account: owner })).status, 204);
      assert.equal((await request("/v1/installations/self", { bearer: next })).status, 401);
    });
    await t.test("missing gateway returns unknown balances and usage with no fabricated records", async () => {
      const response = await request(`${prefix}/overview?organizationId=${organization.id}`, { account: owner });
      const payload = await response.json() as { counts: unknown; gateway: unknown; recentActivity: unknown[] };
      assert.deepEqual(payload.counts, { members: 2, workspaces: 1, devices: 0 });
      assert.deepEqual(payload.gateway, { status: "unavailable", balance: null, models: [] });
      assert.ok(payload.recentActivity.length > 0);
      const usage = await request(`${prefix}/usage?organizationId=${organization.id}`, { account: owner });
      assert.deepEqual(await usage.json(), { status: "unavailable", records: [], total: null, currency: null });
      assert.equal((await request(`${prefix}/usage?organizationId=${organization.id}`, { account: outsider })).status, 404);
    });
    await t.test("authentication rate limits cannot be bypassed by forged forwarding headers", async () => {
      const statuses = [];
      for (let index = 0; index < 3; index++) {
        const response = await request("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email: `rate-${index}@example.test`, type: "sign-in" }, headers: { "x-forwarded-for": `203.0.113.${index}`, "x-momo-client-ip": `203.0.113.${index}` } });
        statuses.push(response.status);
      }
      assert.deepEqual(statuses, [200, 200, 429]);
    });
    await t.test("server restart retains memberships, workspace, revoked devices, and sessions", async () => {
      await close(server);
      const freshPool = connectDatabase(database.databaseUrl);
      await migrate(freshPool);
      server = createPlatformServer({ config, pool: freshPool, sendMail: mailbox.sendMail });
      baseURL = await listen(server);
      try {
        const response = await request(`${prefix}/workspaces?organizationId=${organization.id}`, { account: owner });
        assert.deepEqual(await response.json(), { workspaces: [workspace] });
        const devices = await request(`${prefix}/installations`, { account: owner });
        const payload = await devices.json() as { installations: InstallationSummary[] };
        assert.ok(payload.installations.find(device => device.id === installation.id)?.revokedAt);
        const signedOut = await request("/api/auth/sign-out", { method: "POST", account: owner, body: {} });
        assert.equal(signedOut.status, 200);
        assert.equal((await request(`${prefix}/session`, { account: owner })).status, 401);
        assert.equal((await request(`${prefix}/session`, { bearer: owner.bearer })).status, 401);
      } finally { await close(server); await freshPool.end(); }
    });
    await t.test("migration checksums reject modified applied migrations", async () => {
      await database.pool.query("UPDATE momo_schema_migrations SET checksum = 'tampered'");
      await assert.rejects(migrate(database.pool), /Migration checksum changed/);
    });
  } finally {
    if (server.listening) await close(server);
    await database.close();
  }
});
