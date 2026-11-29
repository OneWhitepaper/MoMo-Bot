import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { RechargeCase } from "@momo/platform-contracts";
import { listBillingAccounts } from "../src/billing-accounts.ts";
import { createRechargeCaseCommands } from "../src/recharge-case-commands.ts";
import { RechargeCaseGatewayError, type RechargeCaseGateway } from "../src/recharge-cases-gateway.ts";
import { fixtureAccountWorkspace, startRuntimePlatformFixture } from "./runtime-fixture.ts";

async function fixture() {
  const f = await startRuntimePlatformFixture();
  try {
    const [first, second, ordinary] = await Promise.all(["first", "second", "ordinary"].map(role => f.login(`case-command-${role}@example.test`)));
    const workspace = await fixtureAccountWorkspace(f, ordinary.cookie, "Case commands");
    const account = (await listBillingAccounts(f.pool, ordinary.userId)).find(item => item.organizationId === workspace.organizationId)!;
    await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES($1,'42')", [account.id]);
    await f.pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1),($2)", [first.userId, second.userId]);
    await f.pool.query("INSERT INTO momo_recharge_operators(user_id) VALUES($1),($2)", [first.userId, second.userId]);
    const item: RechargeCase = { caseId: randomUUID(), receiptId: randomUUID(), kind: "refund", revision: 1, updatedAt: new Date().toISOString(), state: "open", recovery: "not_required", evidence: null, writeOff: null };
    let beforeSend = async () => {}, afterSend = async () => {}, lost = false, calls = 0;
    const results = new Map<string, RechargeCase>();
    const unused = async (): Promise<never> => { throw new Error("Unused gateway method"); };
    const gateway: RechargeCaseGateway = { cases: async () => ({ items: [structuredClone(item)] }), caseQueue: unused, attentionQueue: unused,
      openCase: async (_binding, _receipt, input) => {
        calls++; await beforeSend();
        if (!results.has(input.operationId)) results.set(input.operationId, structuredClone(item));
        await afterSend(); if (lost) { lost = false; throw new RechargeCaseGatewayError("recharge_unavailable"); }
        return structuredClone(results.get(input.operationId)!);
      },
      actOnCase: async (_binding, _receipt, _case, input) => {
        calls++; await beforeSend();
        if (!results.has(input.operationId)) { item.revision++; results.set(input.operationId, structuredClone(item)); }
        await afterSend(); return structuredClone(results.get(input.operationId)!);
      } };
    return { ...f, first, second, ordinary, account, item, results, commands: createRechargeCaseCommands(f.pool, gateway), calls: () => calls,
      beforeSend(fn: typeof beforeSend) { beforeSend = fn; }, afterSend(fn: typeof afterSend) { afterSend = fn; }, loseNext() { lost = true; } };
  } catch (error) { await f.close(); throw error; }
}

test("case commands require both operator grants, serialize replay and retain only a nonfinancial receipt", { timeout: 60_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const input = { operationId: randomUUID(), kind: "refund" as const };
  await assert.rejects(f.commands.run(f.ordinary.userId, f.account.id, f.item.receiptId, null, input), { status: 403 });
  await f.pool.query("UPDATE momo_recharge_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [f.second.userId]);
  await assert.rejects(f.commands.run(f.second.userId, f.account.id, f.item.receiptId, null, input), { code: "recharge_operator_required" });
  const pair = await Promise.all([f.commands.run(f.first.userId, f.account.id, f.item.receiptId, null, input), f.commands.run(f.first.userId, f.account.id, f.item.receiptId, null, input)]);
  assert.ok(pair.some(result => result.status === "applied")); assert.equal(f.calls(), 1);
  const result = await f.commands.run(f.first.userId, f.account.id, f.item.receiptId, null, input);
  assert.equal(result.status, "applied"); assert.equal(result.result?.caseId, f.item.caseId); assert.equal(f.calls(), 1);
  await assert.rejects(f.commands.run(f.first.userId, f.account.id, f.item.receiptId, null, { ...input, kind: "dispute" }), { code: "operation_conflict" });
  const stored = (await f.pool.query("SELECT result_json FROM momo_recharge_case_commands WHERE operation_id=$1", [input.operationId])).rows[0].result_json;
  assert.doesNotMatch(stored, /wallet|money|quota|evidence|attestation|trade|merchant/iu);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM momo_audit_events WHERE action='recharge.case.applied' AND resource_id=$1", [input.operationId])).rows[0].n, 1);
});

test("a lost case response recovers through the original operation without claiming completion", { timeout: 60_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const input = { operationId: randomUUID(), kind: "refund" as const }; f.loseNext();
  const pending = await f.commands.run(f.first.userId, f.account.id, f.item.receiptId, null, input); assert.equal(pending.status, "pending");
  assert.equal(f.results.size, 1);
  const recovered = await f.commands.run(f.first.userId, f.account.id, f.item.receiptId, null, input);
  assert.equal(recovered.status, "applied"); assert.equal(f.results.size, 1);
  f.afterSend(async () => { await f.pool.query("UPDATE momo_recharge_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [f.first.userId]); });
  const late = { operationId: randomUUID(), action: { type: "requery" as const, expectedRevision: 1 } };
  await assert.rejects(f.commands.run(f.first.userId, f.account.id, f.item.receiptId, f.item.caseId, late), { status: 403 });
  assert.equal((await f.pool.query("SELECT state FROM momo_recharge_case_commands WHERE operation_id=$1", [late.operationId])).rows[0].state, "applied");
});

test("approval requires the server-read distinct submitter to still have both active operator grants", { timeout: 60_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  f.item.evidence = { outcome: "full_return", evidenceId: "fixture-evidence", digest: "1".repeat(64), amountMinor: "6800", submittedBy: f.first.userId, approvedBy: null,
    observedAt: new Date().toISOString(), attestation: { sourceKind: "provider_final_record", artifactRef: "fixture-artifact", settlementDomain: "zpay", originalTradeNo: "12345",
      providerTradeId: "fixture-trade", merchantId: "fixture-merchant", currency: "CNY", originalAmountMinor: "6800", finalStatus: "return_final" } };
  const input = { operationId: randomUUID(), action: { type: "approve_evidence" as const, expectedRevision: 1, evidenceId: "fixture-evidence",
    attestation: { sourceKind: "provider_final_record" as const, artifactRef: "fixture-artifact", digest: "1".repeat(64) } } };
  await assert.rejects(f.commands.run(f.first.userId, f.account.id, f.item.receiptId, f.item.caseId, input), { code: "independent_review_required" });
  await f.pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [f.first.userId]);
  await assert.rejects(f.commands.run(f.second.userId, f.account.id, f.item.receiptId, f.item.caseId, input), { status: 403 });
  assert.equal(f.calls(), 0);
  await f.pool.query("UPDATE momo_platform_operators SET revoked_at=NULL WHERE user_id=$1", [f.first.userId]);
  const result = await f.commands.run(f.second.userId, f.account.id, f.item.receiptId, f.item.caseId, input); assert.equal(result.status, "applied");
});
