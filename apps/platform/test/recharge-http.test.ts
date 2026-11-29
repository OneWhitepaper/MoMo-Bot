import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { listBillingAccounts } from "../src/billing-accounts.ts";
import { readRechargeCommerceConfig } from "../src/recharge-config.ts";
import type { RechargeGateway } from "../src/recharge-gateway.ts";
import { fixtureAccountWorkspace, fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";

test("recharge HTTP routes preserve ownership, create intent and disable all mutation by default", { timeout: 60_000 }, async t => {
  const offers = { items: [{ offerId: "fixture-pack", methods: ["alipay", "wxpay"] as Array<"alipay" | "wxpay">, currency: "CNY" as const, amountMinor: "1000", quotaUnits: "5000000" }] };
  let offerRead = async () => offers;
  const quote = { quoteId: randomUUID(), offerId: "fixture-pack", method: "alipay" as const, currency: "CNY" as const, amountMinor: "1000", quotaUnits: "5000000", expiresAt: new Date(Date.now() + 120_000).toISOString() };
  const receipts = new Map<string, { receiptId: string; offerId: string; method: "alipay"; currency: "CNY"; amountMinor: string; quotaUnits: string; state: "awaiting_payment"; createdAt: string; paidAt: null; creditedAt: null; canResume: boolean; resolution: "none"; recovery: "not_required"; recordedReturnMinor: string }>();
  const gateway: RechargeGateway = { offers: () => offerRead(), quote: async () => quote, operation: async (_binding, id) => receipts.get(id) ?? null,
    create: async (_binding, { operationId }) => {
      const receipt = { receiptId: randomUUID(), offerId: quote.offerId, method: quote.method, currency: quote.currency, amountMinor: quote.amountMinor, quotaUnits: quote.quotaUnits,
        state: "awaiting_payment" as const, createdAt: new Date().toISOString(), paidAt: null, creditedAt: null, canResume: true, resolution: "none" as const, recovery: "not_required" as const, recordedReturnMinor: "0" };
      receipts.set(operationId, receipt); return receipt;
    },
    list: async () => ({ items: [...receipts.values()], nextCursor: null }), read: async () => [...receipts.values()][0], checkout: async () => { throw new Error("Checkout must not be used in this fixture"); } };
  const f = await startRuntimePlatformFixture({ rechargeGateway: gateway }); t.after(() => f.close());
  const [owner, member, other] = await Promise.all(["owner", "member", "other"].map(role => f.login(`recharge-http-${role}@example.test`)));
  const workspace = await fixtureAccountWorkspace(f, owner.cookie, "Recharge HTTP");
  await f.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES($1,$2,'member')", [workspace.organizationId, member.userId]);
  const account = (await listBillingAccounts(f.pool, owner.userId)).find(item => item.organizationId === workspace.organizationId)!;
  const base = `/api/platform/v1/billing-accounts/${account.id}/recharge`;
  const get = (path: string, actor = owner) => f.request(base + path, { headers: { cookie: actor.cookie } });
  assert.equal((await get("/offers")).status, 409);
  await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES($1,'42')", [account.id]);
  assert.equal((await f.request(base + "/offers")).status, 401);
  assert.equal((await get("/offers", member)).status, 403); assert.equal((await get("/offers", other)).status, 404);
  assert.deepEqual(await (await get("/offers")).json(), offers);
  for (const suffix of ["/offers?walletId=43", "/orders?limit=1&limit=2", "/orders?cursor=bad%2f", "/orders?limit=51"]) assert.equal((await get(suffix)).status, 400);
  const quoteInput = { offerId: "fixture-pack", method: "alipay" };
  assert.equal((await fetch(f.platformOrigin + base + "/quotes", fixtureJson(quoteInput, { cookie: owner.cookie }))).status, 403);
  assert.equal((await f.request(base + "/quotes", fixtureJson({ ...quoteInput, walletId: "43" }, { cookie: owner.cookie }))).status, 400);
  const quoted = await f.request(base + "/quotes", fixtureJson(quoteInput, { cookie: owner.cookie })); assert.equal(quoted.status, 201); assert.deepEqual(await quoted.json(), quote);
  const input = { operationId: randomUUID(), quoteId: quote.quoteId };
  const created = await f.request(base + "/orders", fixtureJson(input, { cookie: owner.cookie })); assert.equal(created.status, 202);
  let result;
  for (let index = 0; index < 50; index++) {
    result = await (await get(`/operations/${input.operationId}`)).json();
    if (result.operation.status === "mapped") break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(result.operation.status, "mapped"); assert.equal(receipts.size, 1);
  assert.equal((await f.request(base + "/orders", fixtureJson({ ...input, paid: true }, { cookie: owner.cookie }))).status, 400);
  assert.equal((await get(`/orders/${result.operation.receiptId}/checkout`)).status, 404);
  assert.equal((await f.request(base + `/orders/${result.operation.receiptId}/checkout`, fixtureJson({}, { cookie: owner.cookie }))).status, 400);
  assert.equal((await f.request(base + `/orders/${result.operation.receiptId}/checkout`, { method: "POST", headers: { cookie: owner.cookie, "content-type": "application/x-www-form-urlencoded" }, body: "" })).status, 503);
  offerRead = async () => { await f.pool.query("DELETE FROM momo_memberships WHERE organization_id=$1 AND user_id=$2", [workspace.organizationId, owner.userId]); return offers; };
  assert.equal((await get("/offers")).status, 404);
  const off = await startRuntimePlatformFixture(); t.after(() => off.close());
  const offAccount = await off.login("recharge-off@example.test");
  assert.equal((await off.request(base + "/offers", { headers: { cookie: offAccount.cookie } })).status, 404);
});

test("recharge admission configuration is explicit, bounded and distinct from receipt reads", () => {
  assert.equal(readRechargeCommerceConfig({}, false), undefined);
  assert.equal(readRechargeCommerceConfig({ MOMO_PLATFORM_MODEL_RECHARGE: "0" }, true), undefined);
  const entries = JSON.stringify([["https://cashier.example.test", "https://callbacks.example.test"]]);
  assert.throws(() => readRechargeCommerceConfig({ MOMO_PLATFORM_MODEL_RECHARGE: "1", MOMO_RECHARGE_CHECKOUT_ORIGINS: entries }, false));
  assert.deepEqual([...readRechargeCommerceConfig({ MOMO_PLATFORM_MODEL_RECHARGE: "1", MOMO_RECHARGE_CHECKOUT_ORIGINS: entries }, true)!.checkoutOrigins], JSON.parse(entries));
  for (const origins of ['[]', '{}', '[["http://127.0.0.1","https://callbacks.example.test"]]', '[["https://cashier.example.test/path","https://callbacks.example.test"]]',
    '[["https://cashier.example.test","https://callbacks.example.test"],["https://cashier.example.test","https://other.example.test"]]']) {
    assert.throws(() => readRechargeCommerceConfig({ MOMO_PLATFORM_MODEL_RECHARGE: "1", MOMO_RECHARGE_CHECKOUT_ORIGINS: origins }, true));
  }
});

test("checkout HTTP renders only a current owned receipt as a constrained manual form", { timeout: 60_000 }, async t => {
  const consoleOrigin = "https://127.0.0.1:19443";
  const cashier = "https://cashier.example.test", callback = "https://callbacks.example.test";
  const receipt = { receiptId: randomUUID(), offerId: "fixture-pack", method: "wxpay" as const, currency: "CNY" as const, amountMinor: "6800", quotaUnits: "5000000",
    state: "awaiting_payment" as const, createdAt: new Date().toISOString(), paidAt: null, creditedAt: null, canResume: true,
    resolution: "none" as const, recovery: "not_required" as const, recordedReturnMinor: "0" };
  let accountId = "", presentations = 0, formAvailable = true, beforeForm = async () => {};
  const unused = async (): Promise<never> => { throw new Error("Unused gateway operation"); };
  const gateway: RechargeGateway = { offers: unused, quote: unused, create: unused, operation: unused, list: unused, read: async () => receipt,
    checkout: async () => {
      presentations++; await beforeForm();
      return { action: `${cashier}/submit.php`, expiresAt: new Date(Date.now() + 120_000).toISOString(), fields: {
        pid: "synthetic-merchant", type: "wxpay", out_trade_no: "1234567890", notify_url: `${callback}/api/momo/payments/zpay/notify`,
        return_url: `${consoleOrigin}/billing/recharge/return/${accountId}/${receipt.receiptId}`, name: 'MoMo "<充值>"', money: formAvailable ? "68.00" : "67.00",
        param: receipt.receiptId, sign: "1".repeat(32), sign_type: "MD5" } };
    } };
  const f = await startRuntimePlatformFixture({ consoleOrigin, rechargeGateway: gateway, rechargeCheckoutOrigins: new Map([[cashier, callback]]) });
  t.after(() => f.close());
  const owner = await f.login("checkout-owner@example.test"), stranger = await f.login("checkout-other@example.test");
  const workspace = await fixtureAccountWorkspace(f, owner.cookie, "Checkout");
  accountId = (await listBillingAccounts(f.pool, owner.userId)).find(item => item.organizationId === workspace.organizationId)!.id;
  await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES($1,'43')", [accountId]);
  const path = `/api/platform/v1/billing-accounts/${accountId}/recharge/orders/${receipt.receiptId}/checkout`;
  const checkout = (cookie = owner.cookie, body = "") => f.request(path, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body });
  assert.equal((await checkout(stranger.cookie)).status, 404);
  assert.equal((await checkout(owner.cookie, "paid=true")).status, 400);
  assert.equal((await f.request(path, { headers: { cookie: owner.cookie } })).status, 404);
  assert.equal(presentations, 0);
  const response = await checkout(); assert.equal(response.status, 200);
  assert.equal(response.headers.get("location"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("content-security-policy"), `default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action ${cashier}`);
  const html = await response.text();
  assert.match(html, /<form method="post" action="https:\/\/cashier\.example\.test\/submit.php">/u);
  assert.match(html, /MoMo &quot;&lt;充值&gt;&quot;/u);
  assert.doesNotMatch(html, /<script|onload=|http-equiv|<iframe/iu);
  receipt.canResume = false; assert.equal((await checkout()).status, 409); assert.equal(presentations, 1);
  receipt.canResume = true; formAvailable = false;
  const mismatch = await checkout(); assert.equal(mismatch.status, 503); assert.doesNotMatch(await mismatch.text(), /1234567890|synthetic-merchant|sign/u);
  formAvailable = true;
  beforeForm = async () => { await f.pool.query("DELETE FROM momo_memberships WHERE organization_id=$1 AND user_id=$2", [workspace.organizationId, owner.userId]); };
  const revoked = await checkout(); assert.equal(revoked.status, 404); assert.doesNotMatch(await revoked.text(), /<form|1234567890|synthetic-merchant/u);
});
