import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createRechargeCaseGateway } from "../src/recharge-cases-gateway.ts";

async function fixture() {
  const binding = { accountId: randomUUID(), walletId: "42" }, receiptId = randomUUID(), caseId = randomUUID();
  const receipt = { externalAccountId: binding.accountId, walletId: binding.walletId, receiptId, offerId: "fixture-pack", method: "alipay", currency: "CNY", amountMinor: "6800", quotaUnits: "5000000",
    state: "credited", createdAt: "2026-11-22T01:02:03Z", paidAt: "2026-11-22T01:03:03Z", creditedAt: "2026-11-22T01:03:04Z", canResume: false, resolution: "none", recovery: "not_required", recordedReturnMinor: "0" };
  const item = { caseId, receiptId, kind: "refund", revision: 1, updatedAt: "2026-11-22T01:05:03Z", state: "open", recovery: "not_required", evidence: null, writeOff: null };
  const calls: Array<{ path: string; method: string; body: string }> = [], credential = randomBytes(32).toString("base64url");
  let handler: (path: string) => { status: number; body: unknown; raw?: string } | null = () => ({ status: 200, body: { items: [item] } });
  const server = createServer(async (incoming, outgoing) => {
    assert.equal(incoming.headers.authorization, `Bearer ${credential}`);
    const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
    calls.push({ path: incoming.url!, method: incoming.method!, body: Buffer.concat(chunks).toString() });
    const result = incoming.url?.endsWith(`/orders/${receiptId}`) ? { status: 200, body: receipt } : handler(incoming.url!);
    if (result) outgoing.writeHead(result.status, { "content-type": "application/json" }).end("raw" in result && result.raw ? result.raw : JSON.stringify(result.body));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const config = { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, serviceCredential: credential, fixtureLoopback: true };
  return { binding, receipt, receiptId, caseId, item, calls, config, gateway: createRechargeCaseGateway(config), set: (next: typeof handler) => { handler = next; },
    close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }) };
}

test("recharge support client binds receipt reads and sends only the authenticated actor and strict action", async t => {
  const f = await fixture(); t.after(() => f.close());
  assert.deepEqual(await f.gateway.cases(f.binding, f.receiptId), { items: [f.item] });
  f.set(() => ({ status: 201, body: f.item }));
  const operationId = randomUUID();
  assert.deepEqual(await f.gateway.openCase(f.binding, f.receiptId, { operationId, operatorId: "actor-A", kind: "refund" }), f.item);
  assert.deepEqual(JSON.parse(f.calls.at(-1)!.body), { operationId, operatorId: "actor-A", kind: "refund" });
  f.set(() => ({ status: 200, body: { ...f.item, revision: 2 } }));
  const action = { type: "requery" as const, expectedRevision: 1 };
  assert.equal((await f.gateway.actOnCase(f.binding, f.receiptId, f.caseId, { operationId: randomUUID(), operatorId: "actor-A", action })).revision, 2);
  const before = f.calls.length;
  await assert.rejects(f.gateway.actOnCase(f.binding, f.receiptId, f.caseId, { operationId: randomUUID(), operatorId: "actor-A", action: { ...action, paid: true } } as never), { code: "invalid_request" });
  assert.equal(f.calls.length, before);
  f.receipt.walletId = "43";
  await assert.rejects(f.gateway.cases(f.binding, f.receiptId), { code: "recharge_unavailable" });
});

test("support queues verify cursor scope, current filters and receipt-case correspondence", async t => {
  const f = await fixture(); t.after(() => f.close());
  const cursor = Buffer.from(`cases|open|${f.item.updatedAt}|${f.caseId}`).toString("base64url");
  f.set(() => ({ status: 200, body: { items: [{ receipt: f.receipt, case: f.item }], nextCursor: cursor } }));
  const page = await f.gateway.caseQueue({ state: "open", limit: 1 });
  assert.equal(page.nextCursor, cursor); assert.equal(page.items[0].receipt.externalAccountId, f.binding.accountId);
  await assert.rejects(f.gateway.caseQueue({ state: "evidence_review", limit: 1, cursor }), { code: "invalid_request" });
  f.set(() => ({ status: 200, body: { items: [{ receipt: f.receipt, case: { ...f.item, receiptId: randomUUID() } }], nextCursor: null } }));
  await assert.rejects(f.gateway.caseQueue({ limit: 25 }), { code: "recharge_unavailable" });
  f.set(() => ({ status: 200, body: { items: [{ receipt: f.receipt, reason: "paid_credit_overdue", since: f.item.updatedAt, lastVerifiedAt: f.receipt.paidAt }], nextCursor: null } }));
  assert.equal((await f.gateway.attentionQueue({ limit: 25 })).items[0].reason, "paid_credit_overdue");
  f.set(() => ({ status: 200, body: {}, raw: '{"items":[],"items":[],"nextCursor":null}' }));
  await assert.rejects(f.gateway.attentionQueue({ limit: 25 }), { code: "recharge_unavailable" });
});

test("support mutations preserve portable conflicts and never retry after a missing response", async t => {
  const f = await fixture(); t.after(() => f.close());
  f.set(() => ({ status: 409, body: { error: { code: "state_conflict" } } }));
  await assert.rejects(f.gateway.openCase(f.binding, f.receiptId, { operationId: randomUUID(), operatorId: "actor-A", kind: "refund" }), { code: "state_conflict" });
  f.set(() => null);
  const gateway = createRechargeCaseGateway({ ...f.config, timeoutMs: 50 });
  const before = f.calls.filter(call => call.method === "POST").length;
  await assert.rejects(gateway.openCase(f.binding, f.receiptId, { operationId: randomUUID(), operatorId: "actor-A", kind: "refund" }), { code: "recharge_unavailable" });
  assert.equal(f.calls.filter(call => call.method === "POST").length, before + 1);
});
