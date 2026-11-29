import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { parseRechargeReceipt, parseRechargeReceiptPage } from "../../console/app/utils/recharge-receipts.ts";
import { createBillingOperations } from "../src/billing-operations.ts";
import { handleBillingRoute } from "../src/billing-routes.ts";
import { createRechargeReadGateway } from "../src/recharge-read-gateway.ts";
import { createFixtureDatabase } from "./fixture.ts";

const accountId = "11111111-1111-4111-8111-111111111111";
const otherAccount = "22222222-2222-4222-8222-222222222222";
const receiptId = "33333333-3333-4333-8333-333333333333";
const olderReceipt = "44444444-4444-4444-8444-444444444444";
const organization = "55555555-5555-4555-8555-555555555555";
const binding = { accountId, walletId: "71" };
const credential = randomBytes(32).toString("base64url");
const listPath = `/internal/momo/v1/recharge/accounts/${accountId}/orders`;
const offersPath = `/internal/momo/v1/recharge/accounts/${accountId}/offers`;
const publicPath = `/billing-accounts/${accountId}/recharge/orders`;
const baseReceipt = { receiptId, offerId: "starter", method: "alipay", currency: "CNY", amountMinor: "6800", quotaUnits: "9007199254740991",
  state: "credited", createdAt: "2026-11-22T03:01:01.000000012Z", paidAt: "2026-11-22T03:02:00Z", creditedAt: "2026-11-22T03:02:01Z",
  canResume: false, resolution: "none", recovery: "not_required", recordedReturnMinor: "0" };
const nativeReceipt = { ...baseReceipt, externalAccountId: accountId, walletId: binding.walletId };
const pageCursor = Buffer.from(`${accountId}|${baseReceipt.createdAt}|${receiptId}`).toString("base64url");
const nativeOffers = { externalAccountId: accountId, walletId: binding.walletId, items: [] };

function send(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function gatewayFixture(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => { void Promise.resolve().then(() => handler(req, res)).catch(error => res.destroy(error as Error)); });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    assert.equal(server.listening, false);
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  return { origin: `http://127.0.0.1:${address.port}`, serviceCredential: credential, fixtureLoopback: true as const };
}

test("one private GET per nonempty read emits the existing browser receipt shape without wallet IDs", async t => {
  const calls: string[] = [];
  const config = await gatewayFixture(t, (request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.headers.authorization, `Bearer ${credential}`);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers.origin, undefined);
    calls.push(request.url!);
    if (request.url === `${listPath}?limit=1`) return send(response, 200, { items: [nativeReceipt], nextCursor: pageCursor });
    if (request.url === `${listPath}?limit=1&cursor=${pageCursor}`) return send(response, 200, {
      items: [{ ...nativeReceipt, receiptId: olderReceipt, createdAt: "2026-11-22T03:01:01.000000011Z" }], nextCursor: null,
    });
    if (request.url === `${listPath}/${receiptId}`) return send(response, 200, nativeReceipt);
    return send(response, 404, { error: { code: "not_found" } });
  });
  const gateway = createRechargeReadGateway(config);
  const page = await gateway.list(binding, { limit: 1 });
  assert.deepEqual(page, { items: [baseReceipt], nextCursor: pageCursor });
  assert.deepEqual(parseRechargeReceiptPage(page), page);
  const nextPage = await gateway.list(binding, { limit: 1, cursor: pageCursor });
  assert.equal(nextPage.items[0].receiptId, olderReceipt);
  assert.equal(nextPage.nextCursor, null);
  const detail = await gateway.read(binding, receiptId);
  assert.deepEqual(detail, baseReceipt);
  assert.deepEqual(parseRechargeReceipt(detail), detail);
  assert.deepEqual(calls, [`${listPath}?limit=1`, `${listPath}?limit=1&cursor=${pageCursor}`, `${listPath}/${receiptId}`]);
});

test("an empty page or missing receipt requires an independently bound wallet read", async t => {
  let offersBinding = nativeOffers;
  const calls: string[] = [];
  const gateway = createRechargeReadGateway(await gatewayFixture(t, (request, response) => {
    calls.push(request.url!);
    if (request.url === offersPath) return send(response, 200, offersBinding);
    if (request.url === `${listPath}?limit=25`) return send(response, 200, { items: [], nextCursor: null });
    return send(response, 404, { error: { code: "not_found" } });
  }));
  assert.deepEqual(await gateway.list(binding, { limit: 25 }), { items: [], nextCursor: null });
  await assert.rejects(gateway.read(binding, receiptId), { code: "not_found" });
  assert.deepEqual(calls, [`${listPath}?limit=25`, offersPath, `${listPath}/${receiptId}`, offersPath]);
  offersBinding = { ...nativeOffers, walletId: "72" };
  await assert.rejects(gateway.list(binding, { limit: 25 }), { code: "recharge_unavailable" });
  await assert.rejects(gateway.read(binding, receiptId), { code: "recharge_unavailable" });
});

test("malformed, off-wallet and stale gateway responses fail closed", async t => {
  let output: unknown = nativeReceipt;
  let raw: string | undefined;
  const gateway = createRechargeReadGateway(await gatewayFixture(t, (_request, response) => {
    if (raw !== undefined) return void response.writeHead(200, { "content-type": "application/json" }).end(raw);
    send(response, 200, output);
  }));
  for (const candidate of [
    { ...nativeReceipt, externalAccountId: otherAccount }, { ...nativeReceipt, walletId: "72" }, { ...nativeReceipt, receiptId: olderReceipt },
    { ...nativeReceipt, sign: "synthetic-private" }, { ...nativeReceipt, amountMinor: 6800 }, { ...nativeReceipt, amountMinor: "06800" },
    { ...nativeReceipt, quotaUnits: "9007199254740992" }, { ...nativeReceipt, createdAt: "2026-02-30T03:01:01Z" },
    { ...nativeReceipt, state: "credited", paidAt: null }, { ...nativeReceipt, recordedReturnMinor: "100" },
  ]) {
    output = candidate;
    await assert.rejects(gateway.read(binding, receiptId), { code: "recharge_unavailable", message: "recharge_unavailable" });
  }
  raw = `{"walletId":"72",${JSON.stringify(nativeReceipt).slice(1)}`;
  await assert.rejects(gateway.read(binding, receiptId), { code: "recharge_unavailable" });
  raw = `${" ".repeat(65_536)}${JSON.stringify(nativeReceipt)}`;
  await assert.rejects(gateway.read(binding, receiptId), { code: "recharge_unavailable" });
  raw = undefined;
  for (const candidate of [
    { items: [nativeReceipt, nativeReceipt], nextCursor: null }, { items: [nativeReceipt], nextCursor: `${pageCursor}=` },
    { items: [{ ...nativeReceipt, walletId: "72" }], nextCursor: pageCursor },
    { items: [nativeReceipt], nextCursor: Buffer.from(`${otherAccount}|${baseReceipt.createdAt}|${receiptId}`).toString("base64url") },
    { items: [{ ...nativeReceipt, receiptId: olderReceipt, createdAt: "2026-11-22T03:01:01.000000011Z" }, nativeReceipt], nextCursor: null },
  ]) {
    output = candidate;
    await assert.rejects(gateway.list(binding, { limit: 2 }), { code: "recharge_unavailable" });
  }
  output = { items: [nativeReceipt], nextCursor: pageCursor };
  await assert.rejects(gateway.list(binding, { limit: 1, cursor: pageCursor }), { code: "recharge_unavailable" });
  output = { ...nativeReceipt, state: "awaiting_payment", paidAt: null, creditedAt: null, canResume: true };
  assert.deepEqual(await gateway.read(binding, receiptId), { ...baseReceipt, state: "awaiting_payment", paidAt: null, creditedAt: null, canResume: false });
});

test("transport uses a distinct fixture-only loopback origin, rejects redirects and honors deadlines", async t => {
  let calls = 0;
  let targetCalls = 0;
  let respond = true;
  const target = await gatewayFixture(t, (_request, response) => { targetCalls++; send(response, 200, nativeReceipt); });
  const config = await gatewayFixture(t, (_request, response) => {
    calls++;
    if (respond) response.writeHead(302, { location: target.origin }).end();
  });
  assert.throws(() => createRechargeReadGateway({ ...config, fixtureLoopback: false }));
  assert.throws(() => createRechargeReadGateway({ ...config, origin: `${config.origin}/` }));
  assert.throws(() => createRechargeReadGateway({ ...config, serviceCredential: "not-a-recharge-credential" }));
  const gateway = createRechargeReadGateway({ ...config, timeoutMs: 150 });
  await assert.rejects(gateway.read(binding, receiptId), { code: "recharge_unavailable" });
  assert.equal(calls, 1);
  assert.equal(targetCalls, 0);
  respond = false;
  await assert.rejects(gateway.read(binding, receiptId), { code: "recharge_unavailable" });
  assert.equal(calls, 2);
  const aborted = AbortSignal.abort();
  await assert.rejects(gateway.read(binding, receiptId, aborted), { code: "recharge_unavailable" });
  assert.equal(calls, 2);
});

test("billing route is disabled by default and scopes both reads and in-flight responses in PostgreSQL", { timeout: 120_000 }, async t => {
  const database = await createFixtureDatabase();
  t.after(() => database.close());
  const { pool } = database;
  await pool.query(`INSERT INTO "user" ("id", "name", "email", "createdAt", "updatedAt") VALUES
    ('owner', 'Owner', 'owner@example.test', now(), now()), ('admin', 'Admin', 'admin@example.test', now(), now()),
    ('member', 'Member', 'member@example.test', now(), now()), ('outsider', 'Other', 'other@example.test', now(), now())`);
  await pool.query("INSERT INTO momo_organizations(id,name) VALUES ($1, 'Recharge fixture')", [organization]);
  await pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,'owner','owner'),($1,'admin','admin'),($1,'member','member')", [organization]);
  await pool.query("INSERT INTO momo_billing_accounts(id,organization_id) VALUES ($1,$2)", [accountId, organization]);
  await pool.query("INSERT INTO momo_billing_accounts(id,owner_user_id) VALUES ($1,'outsider')", [otherAccount]);
  await pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [accountId, binding.walletId]);
  let calls = 0;
  let blocked: { arrived: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | null = null;
  const gateway = createRechargeReadGateway(await gatewayFixture(t, async (request, response) => {
    calls++;
    if (blocked) {
      const barrier = blocked;
      barrier.arrived.resolve();
      await barrier.release.promise;
    }
    if (request.url === `${listPath}?limit=25`) return send(response, 200, { items: [nativeReceipt], nextCursor: null });
    if (request.url === `${listPath}/${receiptId}`) return send(response, 200, nativeReceipt);
    return send(response, 404, { error: { code: "not_found" } });
  }));
  const operations = createBillingOperations(pool);
  const route = (userId: string, path = publicPath, { enabled = true, method = "GET", headers }: { enabled?: boolean; method?: string; headers?: HeadersInit } = {}) => {
    const url = new URL(path, "http://127.0.0.1:1");
    return handleBillingRoute({ path: url.pathname, url, request: new Request(url, { method, headers }), userId, pool, operations,
      ...(enabled ? { rechargeReads: gateway } : {}), jsonBody: async () => { throw new Error("Read route must not parse a body"); } });
  };
  assert.equal(await route("owner", publicPath, { enabled: false }), undefined);
  assert.equal(await route("owner", publicPath, { method: "POST" }), undefined);
  assert.equal(await route("owner", `${publicPath}/${receiptId}/checkout`, { method: "POST" }), undefined);
  await assert.rejects(route("outsider"), { status: 404, code: "billing_account_not_found" });
  await assert.rejects(route("member"), { status: 403, code: "permission_denied" });
  await assert.rejects(route("outsider", publicPath.replace(accountId, otherAccount)), { status: 409, code: "billing_account_not_ready" });
  const foreignCursor = Buffer.from(`${otherAccount}|${baseReceipt.createdAt}|${receiptId}`).toString("base64url");
  for (const query of ["?walletId=71", "?limit=0", "?limit=1&limit=2", "?cursor=", `?cursor=${foreignCursor}`]) {
    await assert.rejects(route("owner", publicPath + query), { status: 400 });
  }
  await assert.rejects(route("owner", `${publicPath}/${receiptId}?cursor=${pageCursor}`), { status: 400 });
  await assert.rejects(route("owner", publicPath, { headers: { "content-length": "12" } }), { status: 400 });
  assert.equal(calls, 0);
  const page = await route("owner");
  assert.equal(page?.status, 200);
  assert.equal(page?.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await page?.json(), { items: [baseReceipt], nextCursor: null });
  const detail = await route("admin", `${publicPath}/${receiptId}`);
  assert.equal(detail?.status, 200);
  assert.deepEqual(await detail?.json(), baseReceipt);
  blocked = { arrived: deferred(), release: deferred() };
  const delayed = route("admin", `${publicPath}/${receiptId}`);
  const rejected = assert.rejects(delayed, { status: 403, code: "permission_denied" });
  try {
    await blocked.arrived.promise;
    await pool.query("UPDATE momo_memberships SET role='member' WHERE organization_id=$1 AND user_id='admin'", [organization]);
  } finally { blocked.release.resolve(); }
  await rejected;
  blocked = { arrived: deferred(), release: deferred() };
  const rebound = route("owner");
  const fenced = assert.rejects(rebound, { status: 503, code: "recharge_unavailable" });
  try {
    await blocked.arrived.promise;
    await pool.query("UPDATE momo_gateway_bindings SET wallet_id='77' WHERE account_id=$1", [accountId]);
  } finally { blocked.release.resolve(); }
  await fenced;
  assert.equal(calls, 4);
});
