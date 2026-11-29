import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { listBillingAccounts } from "../src/billing-accounts.ts";
import { createRechargeGateway } from "../src/recharge-gateway.ts";
import { createRechargeOperations } from "../src/recharge-operations.ts";
import { fixtureAccountWorkspace, startRuntimePlatformFixture } from "./runtime-fixture.ts";

async function fixture() {
  const platform = await startRuntimePlatformFixture();
  let server: ReturnType<typeof createServer> | undefined;
  const close = async () => { try { if (server) await new Promise<void>((resolve, reject) => { server!.close(error => error ? reject(error) : resolve()); server!.closeAllConnections(); }); } finally { await platform.close(); } };
  try {
    const [owner, other, admin] = await Promise.all(["owner", "other", "admin"].map(role => platform.login(`recharge-command-${role}@example.test`)));
    const workspace = await fixtureAccountWorkspace(platform, owner.cookie, "Recharge commands");
    await platform.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES($1,$2,'admin')", [workspace.organizationId, admin.userId]);
    const account = (await listBillingAccounts(platform.pool, owner.userId)).find(item => item.organizationId === workspace.organizationId)!;
    await platform.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES($1,'42')", [account.id]);
    const bound = { externalAccountId: account.id, walletId: "42" };
    const ledger = new Map<string, object>(); let creates = 0, lookups = 0, lose = false;
    let holdLookup: { started(): void; wait: Promise<void> } | undefined;
    const credential = randomBytes(32).toString("base64url");
    server = createServer(async (incoming, outgoing) => {
      assert.equal(incoming.headers.authorization, `Bearer ${credential}`);
      const chunks = []; for await (const chunk of incoming) chunks.push(chunk);
      outgoing.setHeader("content-type", "application/json");
      if (incoming.url?.endsWith("/offers")) { outgoing.end(JSON.stringify({ ...bound, items: [] })); return; }
      if (incoming.method === "GET" && incoming.url?.includes("/operations/")) {
        lookups++; const receipt = ledger.get(incoming.url.split("/").at(-1)!);
        const hold = holdLookup; holdLookup = undefined;
        if (hold) { hold.started(); await hold.wait; }
        outgoing.writeHead(receipt ? 200 : 404).end(JSON.stringify(receipt ?? { error: { code: "not_found" } })); return;
      }
      if (incoming.method === "GET" && incoming.url?.includes("/orders/")) {
        const receipt = [...ledger.values()].find(row => (row as { receiptId: string }).receiptId === incoming.url!.split("/").at(-1));
        outgoing.writeHead(receipt ? 200 : 404).end(JSON.stringify(receipt ?? { error: { code: "not_found" } })); return;
      }
      if (incoming.method === "POST" && incoming.url?.endsWith("/orders")) {
        const { operationId } = JSON.parse(Buffer.concat(chunks).toString());
        let receipt = ledger.get(operationId);
        if (!receipt) {
          creates++; receipt = { ...bound, receiptId: randomUUID(), offerId: "fixture-pack", method: "alipay", currency: "CNY", amountMinor: "1000", quotaUnits: "5000000",
            state: "awaiting_payment", createdAt: new Date().toISOString(), paidAt: null, creditedAt: null, canResume: true, resolution: "none", recovery: "not_required", recordedReturnMinor: "0" };
          ledger.set(operationId, receipt);
        }
        if (lose) { lose = false; outgoing.destroy(); return; }
        outgoing.writeHead(201).end(JSON.stringify(receipt)); return;
      }
      outgoing.writeHead(404).end(JSON.stringify({ error: { code: "not_found" } }));
    });
    await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
    const gateway = createRechargeGateway({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, serviceCredential: credential, fixtureLoopback: true });
    const first = createRechargeOperations(platform.pool, gateway), second = createRechargeOperations(platform.pool, gateway);
    return { ...platform, close, account, owner, other, admin, workspace, first, second, ledger, count: () => ({ creates, lookups }), loseNext: () => { lose = true; },
      holdNextLookup() {
        let announce!: () => void, release!: () => void;
        const started = new Promise<void>(resolve => { announce = resolve; });
        const wait = new Promise<void>(resolve => { release = resolve; });
        holdLookup = { started: announce, wait }; return { started, release };
      },
      due: () => platform.pool.query("UPDATE momo_model_recharge_commands SET next_attempt_at=clock_timestamp() WHERE state IN ('queued','checking')") };
  } catch (error) { await close(); throw error; }
}

test("recharge intents serialize competing workers and recover the same gateway order after a lost reply", { timeout: 60_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const operationId = randomUUID(), quoteId = randomUUID();
  const requests = await Promise.all([f.first.submit(f.owner.userId, f.account.id, operationId, quoteId), f.second.submit(f.owner.userId, f.account.id, operationId, quoteId)]);
  assert.deepEqual(requests, [{ operationId, status: "pending", receiptId: null, errorCode: null }, { operationId, status: "pending", receiptId: null, errorCode: null }]);
  await assert.rejects(f.first.submit(f.owner.userId, f.account.id, operationId, randomUUID()), { code: "operation_conflict" });
  await assert.rejects(f.first.submit(f.admin.userId, f.account.id, operationId, quoteId), { code: "operation_conflict" });
  f.loseNext();
  await Promise.all([f.first.runOnce(), f.second.runOnce()]);
  assert.equal(f.count().creates, 1);
  const uncertain = (await f.pool.query("SELECT state FROM momo_model_recharge_commands WHERE operation_id=$1", [operationId])).rows[0];
  assert.equal(uncertain.state, "checking");
  await f.due(); await Promise.all([f.first.runOnce(), f.second.runOnce()]);
  const result = await f.first.lookup(f.owner.userId, f.account.id, operationId);
  assert.equal(result.status, "mapped"); assert.equal(typeof result.receiptId, "string");
  assert.equal(f.count().creates, 1); assert.equal(f.ledger.size, 1);
  assert.deepEqual(await f.first.submit(f.owner.userId, f.account.id, operationId, quoteId), result);
  assert.equal((await f.pool.query("SELECT count(*)::int AS count FROM momo_audit_events WHERE action='recharge.requested' AND resource_id=$1", [operationId])).rows[0].count, 1);
  await assert.rejects(f.first.lookup(f.admin.userId, f.account.id, operationId), { status: 404 });
});

test("an expired worker lease cannot dispatch after a replacement worker has resolved the intent", { timeout: 60_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const operationId = randomUUID(); await f.first.submit(f.owner.userId, f.account.id, operationId, randomUUID());
  const delayed = f.holdNextLookup();
  const firstRun = f.first.runOnce();
  try {
    await delayed.started;
    await f.pool.query("UPDATE momo_model_recharge_commands SET lease_until=clock_timestamp()-interval '1 second' WHERE operation_id=$1", [operationId]);
    await f.second.runOnce();
    const result = await f.first.lookup(f.owner.userId, f.account.id, operationId); assert.equal(result.status, "mapped");
    delayed.release(); await firstRun;
    assert.equal(f.count().creates, 1); assert.deepEqual(await f.first.lookup(f.owner.userId, f.account.id, operationId), result);
  } finally { delayed.release(); await firstRun; }
});

test("an uncertain dispatched command with a removed creator remains read-only even after an authenticated not-found", { timeout: 60_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const operationId = randomUUID(); await f.first.submit(f.admin.userId, f.account.id, operationId, randomUUID());
  await f.pool.query("UPDATE momo_model_recharge_commands SET state='checking' WHERE operation_id=$1", [operationId]);
  await f.pool.query("DELETE FROM momo_memberships WHERE organization_id=$1 AND user_id=$2", [f.workspace.organizationId, f.admin.userId]);
  await f.first.runOnce(); await f.due(); await f.second.runOnce();
  assert.equal(f.count().creates, 0); assert.equal(f.count().lookups, 2);
  assert.equal((await f.pool.query("SELECT state FROM momo_model_recharge_commands WHERE operation_id=$1", [operationId])).rows[0].state, "checking");
});

test("queued recharge intent is cancelled after authority loss without dispatch, while a dispatched outcome is recovered read-only", { timeout: 60_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const operationId = randomUUID();
  await f.first.submit(f.admin.userId, f.account.id, operationId, randomUUID());
  await f.pool.query("UPDATE momo_memberships SET role='member' WHERE organization_id=$1 AND user_id=$2", [f.workspace.organizationId, f.admin.userId]);
  await f.first.runOnce();
  assert.equal(f.count().creates, 0);
  assert.equal((await f.pool.query("SELECT state FROM momo_model_recharge_commands WHERE operation_id=$1", [operationId])).rows[0].state, "cancelled");
  await assert.rejects(f.first.lookup(f.admin.userId, f.account.id, operationId), { status: 403 });
  await f.pool.query("UPDATE momo_memberships SET role='admin' WHERE organization_id=$1 AND user_id=$2", [f.workspace.organizationId, f.admin.userId]);
  const dispatched = randomUUID();
  await f.first.submit(f.admin.userId, f.account.id, dispatched, randomUUID()); f.loseNext(); await f.first.runOnce();
  await f.pool.query("DELETE FROM momo_memberships WHERE organization_id=$1 AND user_id=$2", [f.workspace.organizationId, f.admin.userId]);
  await f.due(); await f.second.runOnce();
  const row = (await f.pool.query("SELECT state,receipt_id FROM momo_model_recharge_commands WHERE operation_id=$1", [dispatched])).rows[0];
  assert.equal(row.state, "mapped"); assert.ok(row.receipt_id); assert.equal(f.count().creates, 1);
  await assert.rejects(f.first.lookup(f.admin.userId, f.account.id, dispatched), { status: 404 });
});
