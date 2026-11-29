import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createRechargeGateway } from "../src/recharge-gateway.ts";

async function fixture() {
  const binding = { accountId: randomUUID(), walletId: "42" }, receiptId = randomUUID(), quoteId = randomUUID();
  const bound = { externalAccountId: binding.accountId, walletId: binding.walletId };
  const offer = { offerId: "fixture-pack", methods: ["alipay", "wxpay"], currency: "CNY", amountMinor: "1000", quotaUnits: "5000000" };
  const receipt = { ...bound, receiptId, offerId: offer.offerId, method: "alipay", currency: "CNY", amountMinor: offer.amountMinor, quotaUnits: offer.quotaUnits,
    state: "awaiting_payment", createdAt: "2026-11-22T01:02:03Z", paidAt: null, creditedAt: null, canResume: true, resolution: "none", recovery: "not_required", recordedReturnMinor: "0" };
  const calls: Array<{ path: string; method: string; body: string }> = [];
  let handler: (path: string) => { status: number; body: unknown; raw?: string } | null = () => ({ status: 200, body: { ...bound, items: [offer] } });
  const secret = randomBytes(32).toString("base64url");
  const server = createServer(async (incoming, outgoing) => {
    const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
    assert.equal(incoming.headers.authorization, `Bearer ${secret}`);
    calls.push({ path: incoming.url!, method: incoming.method!, body: Buffer.concat(chunks).toString() });
    const result = handler(incoming.url!);
    if (result) outgoing.writeHead(result.status, { "content-type": "application/json" }).end(result.raw ?? JSON.stringify(result.body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const config = { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, serviceCredential: secret, fixtureLoopback: true };
  return { binding, bound, receiptId, quoteId, offer, receipt, calls, config, gateway: createRechargeGateway(config), set: (next: typeof handler) => { handler = next; },
    close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }) };
}

test("recharge client binds offers, quotes, receipts and operation recovery to the expected native wallet", async t => {
  const f = await fixture(); t.after(() => f.close());
  assert.deepEqual(await f.gateway.offers(f.binding), { items: [f.offer] });
  const quote = { ...f.bound, quoteId: f.quoteId, offerId: f.offer.offerId, method: "alipay", currency: "CNY", amountMinor: f.offer.amountMinor,
    quotaUnits: f.offer.quotaUnits, expiresAt: new Date(Date.now() + 120_000).toISOString() };
  f.set(() => ({ status: 201, body: quote }));
  const quoted = await f.gateway.quote(f.binding, { offerId: f.offer.offerId, method: "alipay" });
  assert.equal(quoted.quoteId, f.quoteId); assert.ok(!("walletId" in quoted));
  assert.deepEqual(JSON.parse(f.calls.at(-1)!.body), { offerId: f.offer.offerId, method: "alipay" });
  const operationId = randomUUID(); f.set(() => ({ status: 201, body: f.receipt }));
  const created = await f.gateway.create(f.binding, { operationId, quoteId: f.quoteId });
  assert.equal(created.receiptId, f.receiptId); assert.equal(created.canResume, true); assert.ok(!("externalAccountId" in created));
  assert.deepEqual(JSON.parse(f.calls.at(-1)!.body), { operationId, quoteId: f.quoteId });
  f.set(() => ({ status: 200, body: f.receipt }));
  assert.deepEqual(await f.gateway.operation(f.binding, operationId), created);
  assert.deepEqual(await f.gateway.read(f.binding, f.receiptId), created);
  f.set(path => path.endsWith("/offers") ? { status: 200, body: { ...f.bound, items: [] } } : { status: 404, body: { error: { code: "not_found" } } });
  assert.equal(await f.gateway.operation(f.binding, operationId), null);
  assert.match(f.calls.at(-1)!.path, /\/offers$/u);
  f.set(() => ({ status: 200, body: { items: [f.receipt], nextCursor: null } }));
  assert.deepEqual(await f.gateway.list(f.binding, { limit: 25 }), { items: [created], nextCursor: null });
});

test("recharge client refuses mismatched, ambiguous, duplicate and nonportable upstream responses", async t => {
  const f = await fixture(); t.after(() => f.close());
  f.set(() => ({ status: 200, body: { ...f.bound, walletId: "43", items: [f.offer] } }));
  await assert.rejects(f.gateway.offers(f.binding), { code: "recharge_unavailable" });
  f.set(() => ({ status: 200, body: {}, raw: `{"externalAccountId":"${f.binding.accountId}","walletId":"42","walletId":"43","items":[]}` }));
  await assert.rejects(f.gateway.offers(f.binding), { code: "recharge_unavailable" });
  f.set(() => ({ status: 401, body: { error: { code: "not_found" } } }));
  await assert.rejects(f.gateway.operation(f.binding, randomUUID()), { code: "recharge_unavailable" });
  f.set(path => ({ status: path.endsWith("/offers") ? 200 : 404, body: path.endsWith("/offers") ? { ...f.bound, walletId: "43", items: [] } : { error: { code: "not_found" } } }));
  await assert.rejects(f.gateway.operation(f.binding, randomUUID()), { code: "recharge_unavailable" });
  f.set(() => ({ status: 409, body: { error: { code: "open_order_exists" }, receipt: f.receipt } }));
  await assert.rejects(f.gateway.create(f.binding, { operationId: randomUUID(), quoteId: f.quoteId }), error => {
    assert.ok(error instanceof Error && "code" in error && "receipt" in error); assert.equal(error.code, "open_order_exists");
    assert.equal((error.receipt as { receiptId: string }).receiptId, f.receiptId); return true;
  });
  f.set(() => ({ status: 409, body: { error: { code: "open_order_exists" }, receipt: { ...f.receipt, walletId: "43" } } }));
  await assert.rejects(f.gateway.create(f.binding, { operationId: randomUUID(), quoteId: f.quoteId }), { code: "recharge_unavailable" });
  f.set(() => ({ status: 200, body: { ...f.receipt, receiptId: randomUUID() } }));
  await assert.rejects(f.gateway.read(f.binding, f.receiptId), { code: "recharge_unavailable" });
  const before = f.calls.length;
  await assert.rejects(f.gateway.quote(f.binding, { offerId: "../bad", method: "alipay" }), { code: "invalid_request" });
  assert.equal(f.calls.length, before);
});

test("recharge client has bounded cancellation and never retries a creation request", async t => {
  const f = await fixture(); t.after(() => f.close()); f.set(() => null);
  const gateway = createRechargeGateway({ ...f.config, timeoutMs: 30 });
  await assert.rejects(gateway.create(f.binding, { operationId: randomUUID(), quoteId: f.quoteId }), { code: "recharge_unavailable" });
  assert.equal(f.calls.length, 1);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(gateway.offers(f.binding, cancelled.signal), { code: "recharge_unavailable" });
  assert.equal(f.calls.length, 1);
});
