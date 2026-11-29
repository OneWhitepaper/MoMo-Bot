import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import type { PlatformMail } from "../src/mail.ts";
import { createPlatformServer } from "../src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";

const prefix = "/api/platform/v1";
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server) {
  server.closeIdleConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
async function waitForQuery(pool: Pool, fragment: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query ILIKE $1", [`%${fragment}%`]);
    if (result.rowCount) return;
    await setTimeout(10);
  }
  assert.fail(`Expected blocked database query: ${fragment}`);
}
function requester(url: string, secret?: string) {
  return async (path: string, options: { body?: unknown; cookie?: string; method?: string; ip?: string; headers?: Record<string, string> } = {}) => {
    const headers = new Headers({ origin: "http://127.0.0.1:3001", ...options.headers });
    if (secret) headers.set("x-momo-proxy-secret", secret);
    if (options.ip) headers.set("x-momo-client-ip", options.ip);
    if (options.cookie) headers.set("cookie", options.cookie);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    return fetch(`${url}${path}`, { method: options.method ?? (options.body === undefined ? "GET" : "POST"), headers, ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
  };
}
type Requester = ReturnType<typeof requester>;
const send = (request: Requester, email: string, ip?: string) => request("/api/auth/email-otp/send-verification-otp", { body: { email, type: "sign-in" }, ip });
const signIn = (request: Requester, email: string, otp: string) => request("/api/auth/sign-in/email-otp", { body: { email, otp } });
const code = (messages: PlatformMail[], email: string) => messages.filter(message => message.to === email).at(-1)!.text.match(/\b\d{8}\b/)![0];

test("review regression workflows use isolated PostgreSQL", { timeout: 120_000 }, async t => {
  const db = await createFixtureDatabase();
  const mailbox = createMailbox();
  const config = createTestConfig("http://127.0.0.1:3001");
  const secret = randomBytes(32).toString("hex");
  Object.assign(config, { trustedProxyPeers: ["127.0.0.1"], proxySecret: secret });
  const server = createPlatformServer({ config, pool: db.pool, sendMail: mailbox.sendMail });
  const url = await listen(server);
  const request = requester(url, secret);
  const login = async (email: string) => {
    assert.equal((await send(request, email)).status, 200);
    const response = await signIn(request, email, code(mailbox.messages, email));
    assert.equal(response.status, 200);
    return { cookie: response.headers.getSetCookie().map(item => item.split(";")[0]).join("; "), user: (await response.json() as { user: { id: string } }).user };
  };
  try {
    await t.test("trusted clients receive independent OTP limits while forged identity is ignored", async () => {
      await db.pool.query('DELETE FROM "rateLimit"');
      for (let index = 0; index < 5; index++) {
        assert.equal((await send(request, `a-${index}@example.test`, "203.0.113.1")).status, 200);
        assert.equal((await send(request, `b-${index}@example.test`, "203.0.113.2")).status, 200);
      }
      assert.equal((await send(request, "a-final@example.test", "203.0.113.1")).status, 429);
      assert.equal((await send(request, "b-final@example.test", "203.0.113.2")).status, 429);
      assert.equal((await send(request, "invalid@example.test", "203.0.113.1, 203.0.113.2")).status, 400);
      await db.pool.query('DELETE FROM "rateLimit"');
      const direct = requester(url, "incorrect-secret");
      for (let index = 0; index < 5; index++) assert.equal((await send(direct, `direct-${index}@example.test`, `198.51.100.${index + 1}`)).status, 200);
      assert.equal((await send(direct, "direct-final@example.test", "198.51.100.20")).status, 429);
      const untrustedConfig = { ...config, trustedProxyPeers: ["192.0.2.20"] };
      const untrustedServer = createPlatformServer({ config: untrustedConfig, pool: db.pool, sendMail: mailbox.sendMail });
      try {
        const untrusted = requester(await listen(untrustedServer), secret);
        assert.equal((await send(untrusted, "untrusted@example.test", "198.51.100.30")).status, 429);
      } finally { await close(untrustedServer); }
    });
    await t.test("session refresh forwards the replacement browser cookie and database expiry", async () => {
      await db.pool.query('DELETE FROM "rateLimit"');
      const account = await login("refresh@example.test");
      const previous = await db.pool.query<{ expiresAt: Date }>('UPDATE "session" SET "expiresAt" = now() + interval \'5 days\', "updatedAt" = now() - interval \'2 days\' WHERE "userId" = $1 RETURNING "expiresAt"', [account.user.id]);
      const response = await request(`${prefix}/session`, { cookie: account.cookie });
      assert.equal(response.status, 200);
      assert.ok(response.headers.getSetCookie().some(cookie => cookie.includes("session_token=") && cookie.includes("Max-Age=604800")), "Refreshed browser session must include its replacement cookie");
      const current = await db.pool.query<{ expiresAt: Date }>('SELECT "expiresAt" FROM "session" WHERE "userId" = $1', [account.user.id]);
      assert.ok(current.rows[0].expiresAt.getTime() > previous.rows[0].expiresAt.getTime() + 86_400_000);
      assert.equal((await response.json() as { expiresAt: string }).expiresAt, current.rows[0].expiresAt.toISOString());
    });
    await t.test("resending keeps exactly one challenge and invalidates the previous OTP", async () => {
      await db.pool.query('DELETE FROM "rateLimit"');
      const email = "resend@example.test";
      assert.equal((await send(request, email)).status, 200);
      const old = code(mailbox.messages, email);
      assert.equal((await send(request, email)).status, 200);
      const latest = code(mailbox.messages, email);
      const rows = await db.pool.query('SELECT id FROM "verification" WHERE identifier = $1', [`sign-in-otp-${email}`]);
      assert.equal(rows.rowCount, 1, "A resend must not retain older challenge generations");
      assert.equal((await signIn(request, email, old)).status, 400);
      assert.equal((await signIn(request, email, latest)).status, 200);
    });
    await t.test("expired OTP and exhausted attempts cannot create sessions", async () => {
      await db.pool.query('DELETE FROM "rateLimit"');
      const email = "expiry@example.test";
      assert.equal((await send(request, email)).status, 200);
      const expired = code(mailbox.messages, email);
      await db.pool.query('UPDATE "verification" SET "expiresAt" = now() - interval \'1 second\' WHERE identifier = $1', [`sign-in-otp-${email}`]);
      assert.equal((await signIn(request, email, expired)).status, 400);
      assert.equal((await db.pool.query('SELECT id FROM "user" WHERE email = $1', [email])).rowCount, 0);
      assert.equal((await send(request, email)).status, 200);
      const latest = code(mailbox.messages, email);
      const wrong = `${latest[0] === "0" ? "1" : "0"}${latest.slice(1)}`;
      for (let index = 0; index < 5; index++) assert.equal((await signIn(request, email, wrong)).status, 400);
      assert.equal((await signIn(request, email, latest)).status, 403);
    });
    await t.test("workspace creation and an invitation by the same actor cannot deadlock", async () => {
      await db.pool.query('DELETE FROM "rateLimit"');
      const account = await login("concurrent-owner@example.test");
      const created = await request(`${prefix}/organizations`, { cookie: account.cookie, body: { name: "Concurrent fixture" } });
      const organizationId = (await created.json() as { organization: { id: string } }).organization.id;
      await db.pool.query("CREATE FUNCTION fixture_workspace_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(84519721); RETURN NEW; END $$");
      await db.pool.query("CREATE TRIGGER fixture_workspace_barrier BEFORE INSERT ON momo_workspaces FOR EACH ROW EXECUTE FUNCTION fixture_workspace_barrier()");
      const control = await db.pool.connect();
      await control.query("SELECT pg_advisory_lock(84519721)");
      try {
        const workspace = request(`${prefix}/workspaces`, { cookie: account.cookie, body: { organizationId, name: "Concurrent workspace", slug: "concurrent-workspace" } });
        await waitForQuery(db.pool, "INSERT INTO momo_workspaces");
        const invitation = request(`${prefix}/organizations/${organizationId}/invitations`, { cookie: account.cookie, body: { email: "concurrent-member@example.test", role: "member" } });
        await waitForQuery(db.pool, "SELECT id FROM momo_organizations");
        await control.query("SELECT pg_advisory_unlock(84519721)");
        assert.deepEqual((await Promise.all([workspace, invitation])).map(response => response.status), [201, 201]);
      } finally {
        await control.query("SELECT pg_advisory_unlock(84519721)");
        control.release();
        await db.pool.query("DROP TRIGGER fixture_workspace_barrier ON momo_workspaces; DROP FUNCTION fixture_workspace_barrier()");
      }
    });
    await t.test("active devices stay visible after revoked history grows and expired credentials stop working", async () => {
      await db.pool.query('DELETE FROM "rateLimit"');
      const account = await login("device-history@example.test");
      const created = await request(`${prefix}/installations`, { cookie: account.cookie, body: { clientInstanceId: "old-active-fixture", name: "Old active device", platform: "darwin" } });
      const device = await created.json() as { installation: { id: string }; credential: string };
      await db.pool.query("UPDATE momo_installations SET created_at = now() - interval '1 year' WHERE id = $1", [device.installation.id]);
      await db.pool.query("INSERT INTO momo_installations(id, owner_user_id, client_instance_id, name, platform, credential_hash, credential_expires_at, revoked_at) SELECT gen_random_uuid(), $1, 'history-' || n, 'Revoked device', 'darwin', 'history-hash-' || n, now() + interval '1 day', now() FROM generate_series(1, 120) n", [account.user.id]);
      const listed = await request(`${prefix}/installations`, { cookie: account.cookie });
      const devices = (await listed.json() as { installations: { id: string; revokedAt: string | null }[] }).installations;
      assert.equal(devices[0].id, device.installation.id, "Active installations must remain discoverable before capped history");
      assert.equal(devices.filter(item => item.revokedAt).length, 100);
      const self = () => request("/v1/installations/self", { headers: { authorization: `Bearer ${device.credential}` } });
      assert.equal((await self()).status, 200);
      await db.pool.query("UPDATE momo_installations SET credential_expires_at = now() - interval '1 second' WHERE id = $1", [device.installation.id]);
      assert.equal((await self()).status, 401);
    });
  } finally { await close(server); await db.close(); }
});

test("concurrent resend cannot restore a stale OTP across independent processes", { timeout: 60_000 }, async () => {
  const db = await createFixtureDatabase();
  const config = createTestConfig("http://127.0.0.1:3001");
  const messages: PlatformMail[] = [];
  const workers: ReturnType<typeof fork>[] = [];
  const start = async () => {
    const worker = fork(fileURLToPath(new URL("./server-worker.ts", import.meta.url)), [], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    workers.push(worker);
    const ready = new Promise<string>((resolve, reject) => {
      worker.on("message", (message: { type: string; url?: string; mail?: PlatformMail }) => {
        if (message.type === "ready") resolve(message.url!);
        if (message.type === "mail") messages.push(message.mail!);
      });
      worker.once("error", reject);
      worker.once("exit", code => { if (code) reject(new Error("Fixture worker failed")); });
    });
    worker.send({ config, databaseUrl: db.databaseUrl });
    return requester(await ready);
  };
  try {
    const first = await start();
    const second = await start();
    const email = "cross-process@example.test";
    assert.equal((await send(first, email)).status, 200);
    const old = code(messages, email);
    await db.pool.query(`CREATE FUNCTION fixture_otp_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.identifier = 'sign-in-otp-cross-process@example.test' AND NEW.value LIKE '%:1' THEN PERFORM pg_advisory_xact_lock(84519722); END IF; RETURN NEW; END $$`);
    await db.pool.query('CREATE TRIGGER fixture_otp_barrier BEFORE INSERT ON "verification" FOR EACH ROW EXECUTE FUNCTION fixture_otp_barrier()');
    const control = await db.pool.connect();
    await control.query("SELECT pg_advisory_lock(84519722)");
    try {
      const wrong = `${old[0] === "0" ? "1" : "0"}${old.slice(1)}`;
      const verifying = signIn(first, email, wrong);
      await waitForQuery(db.pool, 'insert into "verification"');
      const resending = send(second, email);
      const beforeRelease = await Promise.race([resending.then(() => "completed"), setTimeout(150, "pending")]);
      await control.query("SELECT pg_advisory_unlock(84519722)");
      const responses = await Promise.all([verifying, resending]);
      assert.equal(beforeRelease, "pending", "Resend must wait until the in-flight challenge attempt has settled in the other process");
      assert.deepEqual(responses.map(response => response.status), [400, 200]);
      assert.equal((await db.pool.query('SELECT id FROM "verification" WHERE identifier = $1', [`sign-in-otp-${email}`])).rowCount, 1);
      const latest = code(messages, email);
      assert.equal((await signIn(first, email, old)).status, 400);
      assert.equal((await signIn(second, email, latest)).status, 200);
      await db.pool.query('DELETE FROM "rateLimit"');
      const saturated = await Promise.all(Array.from({ length: 12 }, (_, index) => send(index % 2 ? first : second, "saturation@example.test")));
      assert.equal(saturated.filter(response => response.status === 200).length, 5);
      assert.equal(saturated.filter(response => response.status === 429).length, 7);
    } finally {
      await control.query("SELECT pg_advisory_unlock(84519722)");
      control.release();
    }
  } finally {
    await Promise.all(workers.map(async worker => {
      const exited = new Promise<void>(resolve => worker.once("exit", () => resolve()));
      worker.send({ stop: true });
      await exited;
    }));
    await db.close();
  }
});
