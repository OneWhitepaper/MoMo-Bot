import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders, Server } from "node:http";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { promisify } from "node:util";
import type { BillingAccountsResponse, OrganizationResponse, PlatformSession } from "@momo/platform-contracts";
import { readConfig } from "../src/config.ts";
import { createPlatformServer } from "../src/server.ts";
import { createFixtureDatabase, createMailbox } from "./fixture.ts";

const execute = promisify(execFile);
const root = "/api/platform/v1";
const consoleOrigin = "http://127.0.0.1:3001";

async function listen(resources: AsyncDisposableStack, server: Server, scheme: "http" | "https") {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  resources.defer(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return `${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function response<T>(result: Response, status: number): Promise<T> {
  assert.equal(result.status, status, `${result.url} returned HTTP ${result.status}`);
  return result.json() as Promise<T>;
}

test("platform startup makes recharge history opt-in and exposes only owned, read-only receipts", { timeout: 120_000 }, async t => {
  const resources = new AsyncDisposableStack();
  t.after(() => resources.disposeAsync());
  const home = await mkdtemp(join(tmpdir(), "momo-recharge-http-"));
  resources.defer(() => rm(home, { recursive: true, force: true }));
  const keyPath = join(home, "gateway-key.pem"), certPath = join(home, "gateway-cert.pem");
  await execute("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { timeout: 10_000 });
  const certificate = await readFile(certPath, "utf8");
  const originalCAs = getCACertificates();
  setDefaultCACertificates([certificate]);
  resources.defer(() => setDefaultCACertificates(originalCAs));

  const database = await createFixtureDatabase(t.signal);
  resources.defer(database.close);
  const mailbox = createMailbox();
  const serviceSecret = randomBytes(32).toString("base64url");
  const serviceFile = join(home, "gateway-credential");
  const receiptId = randomUUID(), walletId = "7823804955125129871";
  const publicReceipt = {
    receiptId, offerId: "fixture", method: "wxpay", currency: "CNY", amountMinor: "1250", quotaUnits: "4500000",
    state: "checking_payment", createdAt: "2026-11-21T20:00:40Z", paidAt: null, creditedAt: null,
    canResume: false, resolution: "none", recovery: "not_required", recordedReturnMinor: "0",
  };
  const upstreamCalls: { method: string | undefined; path: string | undefined; headers: IncomingHttpHeaders }[] = [];
  let accountId: string | undefined;
  const gateway = createSecureServer({ key: await readFile(keyPath), cert: certificate }, (request, reply) => {
    upstreamCalls.push({ method: request.method, path: request.url, headers: request.headers });
    const orders = `/internal/momo/v1/recharge/accounts/${accountId}/orders`;
    const boundReceipt = { ...publicReceipt, externalAccountId: accountId, walletId, canResume: true };
    const path = request.url;
    let body: unknown;
    if (request.method === "GET" && request.headers.authorization === `Bearer ${serviceSecret}`) {
      if (path === `${orders}?limit=25`) body = { items: [boundReceipt], nextCursor: null };
      if (path === `${orders}/${receiptId}`) body = boundReceipt;
    }
    reply.writeHead(body ? 200 : 404, { "content-type": "application/json", "cache-control": "public, max-age=600" })
      .end(JSON.stringify(body ?? { error: { code: "not_found" } }));
  });
  const env = {
    MOMO_PLATFORM_ORIGIN: consoleOrigin, MOMO_PLATFORM_AUTH_SECRET: randomBytes(48).toString("base64url"),
    MOMO_PLATFORM_DATABASE_URL: database.databaseUrl, MOMO_PLATFORM_SMTP_URL: "smtp://127.0.0.1:1", MOMO_PLATFORM_EMAIL_FROM: "fixture@example.test",
    MOMO_RECHARGE_ORIGIN: await listen(resources, gateway, "https"), MOMO_RECHARGE_CLIENT_CREDENTIAL_FILE: serviceFile,
  };
  const start = (enabled?: "1") => listen(resources, createPlatformServer({
    config: readConfig({ ...env, MOMO_PLATFORM_RECHARGE_RECEIPTS: enabled }), pool: database.pool, sendMail: mailbox.sendMail,
  }), "http");
  const disabled = await start();
  const call = (base: string, path: string, cookie?: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (!headers.has("origin")) headers.set("origin", consoleOrigin);
    if (cookie) headers.set("cookie", cookie);
    return fetch(`${base}${path}`, { ...init, headers, redirect: "manual", signal: t.signal });
  };
  const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  async function login(label: string) {
    const email = `${label}@example.test`;
    const sent = await call(disabled, "/api/auth/email-otp/send-verification-otp", undefined, post({ email, type: "sign-in" }));
    assert.equal(sent.status, 200);
    await sent.body?.cancel();
    const otp = mailbox.messages.find(message => message.to === email)?.text.match(/\b\d{8}\b/)?.[0];
    assert.ok(otp, "the isolated mailbox received a real sign-in code");
    const signedIn = await call(disabled, "/api/auth/sign-in/email-otp", undefined, post({ email, otp }));
    assert.equal(signedIn.status, 200);
    const cookie = signedIn.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    assert.ok(cookie);
    await signedIn.body?.cancel();
    const session = await response<PlatformSession>(await call(disabled, `${root}/session`, cookie), 200);
    return { cookie, userId: session.user.id };
  }
  const owner = await login("receipt-owner"), admin = await login("receipt-admin");
  const member = await login("receipt-member"), outsider = await login("receipt-outsider");
  const { organization } = await response<OrganizationResponse>(await call(disabled, `${root}/organizations`, owner.cookie,
    post({ name: "Isolated recharge HTTP organization" })), 201);
  const { accounts } = await response<BillingAccountsResponse>(await call(disabled, `${root}/billing-accounts`, owner.cookie), 200);
  accountId = accounts.find(account => account.organizationId === organization.id)?.id;
  assert.ok(accountId);
  await database.pool.query("INSERT INTO momo_memberships (organization_id,user_id,role) VALUES ($1,$2,'admin'),($1,$3,'member')",
    [organization.id, admin.userId, member.userId]);
  await database.pool.query("INSERT INTO momo_gateway_bindings (account_id,wallet_id) VALUES ($1,$2)", [accountId, walletId]);
  const orders = `${root}/billing-accounts/${accountId}/recharge/orders`;
  const detail = `${orders}/${receiptId}`;
  const errorCode = async (result: Response, status: number, expected: string) => {
    assert.equal((await response<{ error: { code: string } }>(result, status)).error.code, expected);
  };
  await errorCode(await call(disabled, orders, owner.cookie), 404, "not_found");
  await errorCode(await call(disabled, detail, owner.cookie), 404, "not_found");
  assert.equal(upstreamCalls.length, 0);

  assert.throws(() => readConfig({ ...env, MOMO_PLATFORM_RECHARGE_RECEIPTS: "1" }), /invalid recharge receipts configuration/i);
  await writeFile(serviceFile, `${serviceSecret}\n`, { mode: 0o600 });
  const enabled = await start("1");
  for (const path of [orders, detail]) {
    await errorCode(await call(enabled, path), 401, "sign_in_required");
    await errorCode(await call(enabled, path, member.cookie), 403, "permission_denied");
    await errorCode(await call(enabled, path, outsider.cookie), 404, "billing_account_not_found");
    await errorCode(await call(enabled, path, owner.cookie, { headers: { origin: "https://outside.example.test" } }), 403, "origin_not_allowed");
  }
  for (const path of [orders, `${detail}/checkout`, `${detail}/resume`]) {
    await errorCode(await call(enabled, path, owner.cookie, post({})), 404, "not_found");
  }
  assert.equal(upstreamCalls.length, 0, "denied reads and payment writes must not reach the private gateway");

  const browserHeaders = { "x-momo-wallet-id": "forged-wallet", "x-momo-client-ip": "203.0.113.20" };
  for (const session of [owner, admin]) {
    const list = await call(enabled, orders, `${session.cookie}; fixture-browser=not-for-gateway`, { headers: browserHeaders });
    const item = await call(enabled, detail, session.cookie, { headers: browserHeaders });
    assert.deepEqual(await response(list, 200), { items: [publicReceipt], nextCursor: null });
    assert.deepEqual(await response(item, 200), publicReceipt);
    for (const result of [list, item]) {
      assert.match(result.headers.get("cache-control") ?? "", /^(?:private, )?no-store$/);
      assert.equal(result.headers.get("referrer-policy"), "no-referrer");
    }
  }
  const internal = `/internal/momo/v1/recharge/accounts/${accountId}/orders`;
  assert.deepEqual(upstreamCalls.map(call => [call.method, call.path]), [
    ["GET", `${internal}?limit=25`], ["GET", `${internal}/${receiptId}`], ["GET", `${internal}?limit=25`], ["GET", `${internal}/${receiptId}`],
  ]);
  for (const { headers } of upstreamCalls) {
    assert.ok(headers.authorization === `Bearer ${serviceSecret}`, "gateway uses a dedicated service credential");
    for (const name of ["cookie", "origin", "x-momo-wallet-id", "x-momo-client-ip"]) assert.equal(headers[name], undefined, name);
  }
});
