import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { listBillingAccounts } from "../src/billing-accounts.ts";
import type { RechargeCaseGateway } from "../src/recharge-cases-gateway.ts";
import { runFixturePlatformOperator } from "./platform-operator-fixture.ts";
import { fixtureAccountWorkspace, fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";

const execute = promisify(execFile);
test("support HTTP requires separate grants, binds queues and refuses forged actors and provider fields", { timeout: 60_000 }, async t => {
  const receipt = { externalAccountId: "", walletId: "42", receiptId: randomUUID(), offerId: "fixture-pack", method: "alipay" as const, currency: "CNY" as const, amountMinor: "6800", quotaUnits: "5000000",
    state: "credited" as const, createdAt: new Date().toISOString(), paidAt: new Date().toISOString(), creditedAt: new Date().toISOString(), canResume: false, resolution: "none" as const, recovery: "not_required" as const, recordedReturnMinor: "0" };
  const item = { caseId: randomUUID(), receiptId: receipt.receiptId, kind: "refund" as const, revision: 1, updatedAt: new Date().toISOString(), state: "open" as const, recovery: "not_required" as const, evidence: null, writeOff: null };
  let afterRead = async () => {}, posts = 0, actor = "";
  const gateway: RechargeCaseGateway = { cases: async () => ({ items: [item] }),
    caseQueue: async () => { await afterRead(); return { items: [{ receipt, case: item }], nextCursor: null }; },
    attentionQueue: async () => ({ items: [], nextCursor: null }),
    openCase: async (_binding, _receipt, input) => { actor = input.operatorId; posts++; return item; },
    actOnCase: async (_binding, _receipt, _case, input) => { actor = input.operatorId; posts++; return { ...item, revision: 2 }; } };
  const f = await startRuntimePlatformFixture({ rechargeCaseGateway: gateway }); t.after(() => f.close());
  const home = await mkdtemp(join(tmpdir(), "momo-recharge-operator-")); t.after(() => rm(home, { recursive: true, force: true }));
  const dbFile = join(home, "database-url"), cli = fileURLToPath(new URL("../scripts/recharge-operator.ts", import.meta.url));
  await writeFile(dbFile, f.pool.options.connectionString!, { mode: 0o600 });
  const bootstrap = (command: "grant" | "revoke", userId: string) => execute(process.execPath, ["--experimental-strip-types", cli, command, "--database-url-file", dbFile, "--user", userId], { env: { PATH: process.env.PATH, HOME: home }, timeout: 10_000 });
  const [operator, owner] = await Promise.all([f.login("support-operator@example.test"), f.login("support-owner@example.test")]);
  const workspace = await fixtureAccountWorkspace(f, owner.cookie, "Support HTTP");
  const account = (await listBillingAccounts(f.pool, owner.userId)).find(value => value.organizationId === workspace.organizationId)!;
  receipt.externalAccountId = account.id;
  await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES($1,'42')", [account.id]);
  const prefix = "/api/platform/v1/operations/recharge";
  const get = (path: string, cookie = operator.cookie) => f.request(prefix + path, { headers: { cookie } });
  assert.equal((await get("/cases", owner.cookie)).status, 403);
  await assert.rejects(bootstrap("grant", operator.userId));
  await runFixturePlatformOperator(home, dbFile, "grant", operator.userId);
  assert.equal((await get("/cases")).status, 403);
  assert.equal(JSON.parse((await bootstrap("grant", operator.userId)).stdout).changed, true);
  assert.equal(JSON.parse((await bootstrap("grant", operator.userId)).stdout).changed, false);
  const queue = await get("/cases"); assert.equal(queue.status, 200); assert.equal(queue.headers.get("cache-control"), "private, no-store");
  const data = await queue.json(); assert.equal(data.items[0].accountId, account.id); assert.ok(!("walletId" in data.items[0].receipt)); assert.ok(!("externalAccountId" in data.items[0].receipt));
  for (const query of ["?walletId=42", "?limit=1&limit=2", "?limit=51", "?state=bogus", "?cursor=%2Fbad"]) assert.equal((await get("/cases" + query)).status, 400);
  assert.equal((await get("/attention?state=open")).status, 400);
  const path = `/accounts/${account.id}/orders/${receipt.receiptId}/cases`;
  const input = { operationId: randomUUID(), kind: "refund" };
  for (const extra of [{ operatorId: owner.userId }, { walletId: "42" }, { paid: true }]) assert.equal((await f.request(prefix + path, fixtureJson({ ...input, ...extra }, { cookie: operator.cookie }))).status, 400);
  assert.equal((await fetch(f.platformOrigin + prefix + path, fixtureJson(input, { cookie: operator.cookie }))).status, 403);
  const opened = await f.request(prefix + path, fixtureJson(input, { cookie: operator.cookie })); assert.equal(opened.status, 200); assert.equal((await opened.json()).command.status, "applied");
  assert.equal(posts, 1); assert.equal(actor, operator.userId);
  receipt.walletId = "43"; assert.equal((await get("/cases")).status, 503); receipt.walletId = "42";
  afterRead = async () => { await bootstrap("revoke", operator.userId); };
  const revoked = await get("/cases"); assert.equal(revoked.status, 403); assert.doesNotMatch(await revoked.text(), new RegExp(item.caseId));
  assert.equal(JSON.parse((await bootstrap("revoke", operator.userId)).stdout).changed, false);
  await chmod(dbFile, 0o644); await assert.rejects(bootstrap("grant", operator.userId));
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM momo_recharge_operators WHERE revoked_at IS NULL")).rows[0].n, 0);
});
