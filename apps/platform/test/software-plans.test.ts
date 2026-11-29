import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createManagementGatewayFixture } from "../../../scripts/platform-gateway/management-fixture.mjs";
import { transaction } from "../src/database.ts";
import { createNewApiGateway, type NewApiGateway } from "../src/new-api-gateway.ts";
import { bindWorkspaceRuntime, databaseTime, replaceWorkspaceEntitlementSource, revokeWorkspaceAccess, setWorkspaceMember } from "../src/workspace-access.ts";
import { fixtureAccountWorkspace, fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";
import { runFixturePlatformOperator } from "./platform-operator-fixture.ts";

const api = "/api/platform/v1";
const plans = `${api}/operations/software/plans`;
const workspaces = `${api}/operations/software/workspaces`;
const grants = (id: string) => `${workspaces}/${id}/grants`;
const grant = (id: string) => `${workspaces}/${id}/grant`;
const tenant = (id: string) => `${api}/organizations/${id}/software-entitlements`;

async function fixture(managementGateway?: NewApiGateway) {
  const platform = await startRuntimePlatformFixture({ runtimeSnapshots: true, ...(managementGateway ? { managementGateway } : {}) });
  let home: string | undefined;
  async function close() {
    try { if (home) await rm(home, { recursive: true, force: true }); }
    finally { await platform.close(); }
  }
  try {
    const [operator, disabled, a, b, member] = await Promise.all(["operator", "disabled", "owner-a", "owner-b", "member-a"]
      .map(label => platform.login(`software-${label}@example.test`)));
    const [alpha, beta] = await Promise.all([fixtureAccountWorkspace(platform, a.cookie, "Software Alpha"),
      fixtureAccountWorkspace(platform, b.cookie, "Software Beta")]);
    await platform.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [alpha.organizationId, member.userId]);
    const databaseUrl = platform.pool.options.connectionString;
    if (!databaseUrl || new URL(databaseUrl).hostname !== "127.0.0.1") throw new Error("Fixture database expected.");
    const operatorHome = home = await mkdtemp(join(tmpdir(), "momo-software-operator-"));
    const databaseFile = join(operatorHome, "database-url");
    await writeFile(databaseFile, `${databaseUrl}\n`, { mode: 0o600 });
    const changeOperator = (userId: string, enabled: boolean) => runFixturePlatformOperator(operatorHome, databaseFile, enabled ? "grant" : "revoke", userId);
    const http = ({ cookie }: typeof a) => (path: string, method = "GET", body?: unknown) => platform.request(path, {
      ...(body === undefined ? { headers: { cookie } } : fixtureJson(body, { cookie })), method,
    });
    const plan = { requestId: randomUUID(), planKey: "workspace-standard", expectedLatestRevision: 0,
      label: "Workspace standard", features: ["managedModels", "budgets", "hostedAccess"], maxGrantDays: 30 };
    const until = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
    const issue = { requestId: randomUUID(), expectedRevision: 0, intent: "grant", planKey: plan.planKey, planRevision: 1, expiresAt: until(7) };
    return { ...platform, close, operator, disabled, a, b, member, alpha, beta, http, changeOperator, plan, issue, until };
  } catch (error) {
    await close();
    throw error;
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function json(response: Response, status = 200) {
  assert.equal(response.status, status, await response.clone().text());
  assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/u);
  return response.json();
}

async function denied(response: Response, status: number, code?: string) {
  const body = await json(response, status);
  if (code) assert.equal(body.error.code, code);
}

async function loseReply(f: Fixture, path: string, payload: unknown) {
  let platformStatus: number | undefined;
  const proxy = createServer(async (incoming, outgoing) => {
    try {
      for await (const _ of incoming) continue;
      const response = await f.http(f.operator)(path, "PUT", payload);
      platformStatus = response.status;
      await response.arrayBuffer();
    } finally { outgoing.destroy(); }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(0, "127.0.0.1", resolve);
    });
    await assert.rejects(fetch(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}/`, { ...fixtureJson(payload), method: "PUT" }));
    assert.equal(platformStatus, 200);
  } finally {
    await new Promise<void>((resolve, reject) => { proxy.close(error => error ? reject(error) : resolve()); proxy.closeAllConnections(); });
  }
}

const auditActions = async (f: Fixture, ids: string[]) => (await f.pool.query<{ action: string }>(`SELECT action FROM momo_audit_events
  WHERE organization_id = $1 AND resource_id = ANY($2::text[]) AND action LIKE 'software_grant.%' ORDER BY created_at,id`, [f.alpha.organizationId, ids])).rows.map(row => row.action);

async function nativeRows(f: Fixture) {
  const { rows: [row] } = await f.pool.query(`SELECT
    (SELECT count(*)::int FROM momo_gateway_bindings) AS wallets,
    (SELECT count(*)::int FROM momo_gateway_operations) AS gateway_operations,
    (SELECT count(*)::int FROM momo_runtime_credentials) AS runtime_keys,
    (SELECT count(*)::int FROM momo_model_assignments) AS assignments`);
  return row;
}

test("software plans verify real account authority and tenant scope before exposing grants or saving operations", { timeout: 75_000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { operator, disabled, a, b, member, alpha, beta, http, plan, issue } = f;
  await denied(await f.request(plans), 401, "sign_in_required");
  for (const actor of [operator, a, b, member, disabled]) {
    await denied(await http(actor)(plans), 403);
    await denied(await http(actor)(plans, "POST", plan), 403);
    await denied(await http(actor)(grant(alpha.id), "PUT", issue), 403);
  }
  await f.changeOperator(operator.userId, true);
  await f.changeOperator(disabled.userId, true);
  await f.changeOperator(disabled.userId, false);
  await denied(await http(disabled)(plans), 403);
  await denied(await http(operator)(tenant(alpha.organizationId)), 404, "organization_not_found");
  await denied(await http(b)(tenant(alpha.organizationId)), 404, "organization_not_found");
  await denied(await http(a)(grant(alpha.id), "PUT", issue), 403);
  await denied(await f.request(grant(alpha.id), { ...fixtureJson(issue, { cookie: operator.cookie, origin: "https://foreign.example.test" }), method: "PUT" }), 403);
  for (const field of ["actorId", "organizationId", "seats", "balance", "amount", "fullAccess"]) {
    await denied(await http(operator)(plans, "POST", { ...plan, [field]: 1 }), 400, "invalid_request");
    await denied(await http(operator)(grant(alpha.id), "PUT", { ...issue, [field]: 1 }), 400, "invalid_request");
  }
  for (const features of [[], ["budgets", "budgets"], ["fullAccess"]]) {
    await denied(await http(operator)(plans, "POST", { ...plan, features }), 400, "invalid_request");
  }
  await denied(await http(operator)(`${plans}?limit=1000`), 400, "invalid_request");
  await denied(await http(operator)(`${grants(alpha.id)}?after=${randomUUID()}`), 400, "invalid_cursor");
  const listed = await json(await http(operator)(`${workspaces}?organizationId=${alpha.organizationId}`));
  assert.deepEqual(listed.items.map((row: { id: string }) => row.id), [alpha.id]);
  assert.notEqual(alpha.organizationId, beta.organizationId);
  const before = await nativeRows(f);
  const revision = await json(await http(operator)(plans, "POST", plan), 201);
  assert.deepEqual(revision, { plan: { planKey: plan.planKey, revision: 1, label: plan.label,
    features: ["budgets", "hostedAccess", "managedModels"], maxGrantDays: 30 } });
  assert.deepEqual(await json(await http(operator)(plans, "POST", { ...plan, features: [...plan.features].reverse() }), 201), revision);
  await denied(await http(operator)(plans, "POST", { ...plan, label: "Modified request" }), 409, "operation_conflict");
  await denied(await http(operator)(plans, "POST", { ...plan, requestId: randomUUID() }), 409, "plan_revision_conflict");
  await denied(await http(operator)(grant(alpha.id), "PUT", { ...issue, requestId: randomUUID(), expiresAt: f.until(31) }), 400, "invalid_grant_expiry");
  await denied(await http(operator)(grant(alpha.id), "PUT", { ...issue, requestId: randomUUID(), planRevision: 999 }), 404, "plan_revision_not_found");
  await loseReply(f, grant(alpha.id), issue);
  const committed = await json(await http(operator)(grant(alpha.id), "PUT", issue));
  assert.equal(committed.revision, 1);
  assert.equal(committed.grant.status, "active");
  assert.equal(committed.grant.expiresAt, issue.expiresAt);
  await denied(await http(operator)(grant(beta.id), "PUT", issue), 409, "operation_conflict");
  assert.deepEqual(await auditActions(f, [committed.grant.id]), ["software_grant.issued"]);
  const history = await json(await http(operator)(grants(alpha.id)));
  assert.equal(history.revision, 1);
  assert.deepEqual(history.items.map((row: { id: string }) => row.id), [committed.grant.id]);
  assert.equal(history.items[0].issuedBy, operator.userId);
  const own = await json(await http(a)(tenant(alpha.organizationId)));
  assert.equal(own.memberCount, 2);
  assert.equal(own.items[0].workspace.id, alpha.id);
  assert.deepEqual(own.items[0].features.map((row: { feature: string }) => row.feature), revision.plan.features);
  assert.equal(JSON.stringify(own).includes(operator.userId), false);
  const pendingInvitation = await f.request(`${api}/organizations/${alpha.organizationId}/invitations`, fixtureJson({ email: "software-invited@example.test", role: "member" }, { cookie: a.cookie }));
  assert.equal(pendingInvitation.status, 201);
  assert.deepEqual(await json(await http(member)(tenant(alpha.organizationId))), { memberCount: 2, items: [], nextCursor: null });
  const tenantHistory = (organizationId: string, workspaceId: string) => `${tenant(organizationId)}/workspaces/${workspaceId}/grants`;
  await denied(await http(member)(tenantHistory(alpha.organizationId, alpha.id)), 404, "workspace_not_found");
  await denied(await http(a)(tenantHistory(alpha.organizationId, beta.id)), 404, "workspace_not_found");
  await transaction(f.pool, db => setWorkspaceMember(db, { kind: "user", userId: a.userId }, alpha.id, member.userId, "member"));
  const memberHistory = await json(await http(member)(tenantHistory(alpha.organizationId, alpha.id)));
  assert.equal(memberHistory.items[0].id, committed.grant.id);
  assert.equal(JSON.stringify(memberHistory).includes(operator.userId), false);
  assert.equal((await json(await http(b)(tenant(beta.organizationId)))).items[0].currentGrant, null);
  await f.changeOperator(operator.userId, false);
  await denied(await http(operator)(grant(alpha.id), "PUT", issue), 403);
  await denied(await http(operator)(grants(alpha.id)), 403);
  assert.deepEqual(await nativeRows(f), before);
});

test("version conflicts, immutable plan revisions, expiry and revocation preserve independent sources and snapshot settings", { timeout: 75_000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { operator, alpha, http, plan, issue } = f;
  const ops = http(operator);
  await f.changeOperator(operator.userId, true);
  await json(await ops(plans, "POST", plan), 201);
  const changed = await json(await ops(plans, "POST", { ...plan, requestId: randomUUID(), expectedLatestRevision: 1,
    label: "Brand only", features: ["branding"], maxGrantDays: 2 }), 201);
  assert.equal(changed.plan.revision, 2);
  const { token: runtimeToken } = await transaction(f.pool, db => bindWorkspaceRuntime(db, { kind: "operator", id: operator.userId }, alpha.id, "https://software-runtime.example.test"));
  const snapshot = async () => {
    const response = await fetch(new URL(`${api}/runtime/self`, f.platformOrigin), { headers: { authorization: `Bearer ${runtimeToken}` } });
    await f.recordEvidence({ event: "runtime_snapshot_read", status: response.status });
    return json(response);
  };
  const first = await snapshot();
  const original = await json(await ops(grant(alpha.id), "PUT", issue));
  const installed = await snapshot();
  assert.ok(installed.revision > first.revision);
  assert.equal(installed.settingsRevision, first.settingsRevision);
  assert.deepEqual(installed.features, ["budgets", "hostedAccess", "managedModels"]);
  assert.equal(installed.models, null);
  const direct = await transaction(f.pool, async db => {
    const now = await databaseTime(db);
    const expiresAt = new Date(now.getTime() + 86_400_000);
    await replaceWorkspaceEntitlementSource(db, { workspaceId: alpha.id, sourceKind: "direct_operator", previousSourceId: null,
      nextSource: { id: alpha.id, grants: [{ feature: "hostedAccess", expiresAt }] }, now, actor: { kind: "operator", id: "fixture-direct-cli" } });
    return expiresAt.toISOString();
  });
  const change = { ...issue, expectedRevision: 1, planRevision: 2, expiresAt: f.until(1) };
  const outcomes = await Promise.all([ops(grant(alpha.id), "PUT", { ...change, requestId: randomUUID() }),
    ops(grant(alpha.id), "PUT", { ...change, requestId: randomUUID() })]);
  assert.deepEqual(outcomes.map(response => response.status).sort(), [200, 409]);
  await denied(outcomes.find(response => response.status === 409)!, 409, "grant_revision_conflict");
  const replacement = await json(outcomes.find(response => response.status === 200)!);
  assert.equal(replacement.revision, 2);
  assert.equal(replacement.grant.plan.revision, 2);
  const after = await snapshot();
  assert.ok(after.revision > installed.revision);
  assert.equal(after.settingsRevision, first.settingsRevision);
  assert.deepEqual(after.features, ["branding", "hostedAccess"]);
  const history = await json(await ops(grants(alpha.id)));
  assert.equal(history.items.length, 2);
  assert.deepEqual(history.items.map((row: { status: string }) => row.status), ["active", "replaced"]);
  assert.deepEqual(history.items[1].plan.features, ["budgets", "hostedAccess", "managedModels"]);
  assert.deepEqual(await json(await ops(grant(alpha.id), "PUT", issue)), original);
  const effective = await json(await http(f.a)(tenant(alpha.organizationId)));
  assert.deepEqual(effective.items[0].features.find((row: { feature: string }) => row.feature === "hostedAccess"), { feature: "hostedAccess", expiresAt: direct });
  const revoke = { requestId: randomUUID(), expectedRevision: 2, intent: "revoke" };
  const removed = await json(await ops(grant(alpha.id), "PUT", revoke));
  assert.deepEqual(removed, { revision: 3, grant: null });
  assert.deepEqual(await json(await ops(grant(alpha.id), "PUT", revoke)), removed);
  assert.deepEqual(await json(await ops(grant(alpha.id), "PUT", { ...revoke, requestId: randomUUID(), expectedRevision: 3 })), removed);
  await denied(await ops(grant(alpha.id), "PUT", { ...revoke, requestId: randomUUID() }), 409, "grant_revision_conflict");
  const finalSnapshot = await snapshot();
  assert.ok(finalSnapshot.revision > after.revision);
  assert.equal(finalSnapshot.settingsRevision, first.settingsRevision);
  assert.deepEqual(finalSnapshot.features, ["hostedAccess"]);
  assert.deepEqual(await auditActions(f, [original.grant.id]), ["software_grant.issued", "software_grant.replaced"]);
  assert.deepEqual(await auditActions(f, [replacement.grant.id]), ["software_grant.issued", "software_grant.revoked"]);
  const short = { ...issue, requestId: randomUUID(), expectedRevision: 3, planRevision: 2, expiresAt: new Date(Date.now() + 1_000).toISOString() };
  const brief = await json(await ops(grant(alpha.id), "PUT", short));
  await f.pool.query("SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM ($1::timestamptz-clock_timestamp()))) + 0.02)", [short.expiresAt]);
  const expired = await json(await ops(grants(alpha.id)));
  assert.equal(expired.items[0].status, "expired");
  assert.equal(expired.currentGrant, null);
  assert.deepEqual((await snapshot()).features, ["hostedAccess"]);
  const next = await json(await ops(grant(alpha.id), "PUT", { ...issue, requestId: randomUUID(), expectedRevision: brief.revision }));
  assert.ok(next.revision > brief.revision);
  assert.equal((await json(await ops(grants(alpha.id)))).items[1].status, "replaced");
});


test("workspace access retirement revokes the visible plan history and leaves a non-actionable tombstone", { timeout: 75_000 }, async t => {
  const f = await fixture();
  t.after(() => f.close());
  const { operator, alpha, http, plan, issue } = f;
  const ops = http(operator);
  await f.changeOperator(operator.userId, true);
  await json(await ops(plans, "POST", plan), 201);
  const issued = await json(await ops(grant(alpha.id), "PUT", issue));
  await transaction(f.pool, async db => {
    await revokeWorkspaceAccess(db, alpha.id, "deleted");
    await db.query("UPDATE momo_workspaces SET status = 'retained' WHERE id = $1", [alpha.id]);
  });
  const report = await json(await ops(grants(alpha.id)));
  assert.equal(report.currentGrant, null);
  assert.equal(report.items[0].status, "revoked");
  assert.equal(report.items[0].endedBy, null);
  assert.ok(report.items[0].endedAt);
  assert.deepEqual(await json(await ops(grant(alpha.id), "PUT", issue)), issued);
  await denied(await ops(grant(alpha.id), "PUT", { ...issue, requestId: randomUUID(), expectedRevision: issued.revision }), 409, "workspace_unavailable");
  assert.deepEqual((await json(await ops(`${workspaces}?organizationId=${alpha.organizationId}`))).items, []);
  const entitlements = await json(await http(f.a)(tenant(alpha.organizationId)));
  assert.deepEqual(entitlements.items[0].features, []);
  assert.equal(entitlements.items[0].latestGrant.status, "revoked");
});

const binary = process.env.MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY;
test("software plan events never change the settled New API wallet, usage or independent model key", {
  skip: !binary && "Set MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY to the isolated New API management build", timeout: 75_000,
}, async t => {
  const native = await createManagementGatewayFixture({ binary: binary!, signal: t.signal });
  t.after(() => native.close());
  const gateway = createNewApiGateway({ origin: native.managementOrigin, serviceCredential: native.serviceCredential });
  const f = await fixture(gateway);
  t.after(() => f.close());
  const { operator, alpha, http, plan, issue } = f;
  const ops = http(operator);
  await f.changeOperator(operator.userId, true);
  const { rows: [{ id: accountId }] } = await f.pool.query<{ id: string }>("SELECT id FROM momo_billing_accounts WHERE organization_id=$1", [alpha.organizationId]);
  const wallet = await gateway.createAccount(randomUUID(), accountId);
  await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [accountId, wallet.walletId]);
  await native.fundWallet(accountId, "1000000");
  const keyOperation = randomUUID();
  const key = await gateway.createKey(accountId, { operationId: keyOperation, creatorId: f.a.userId, name: "Independent fixture key", models: [native.modelId],
    expiresAt: Math.floor(Date.now() / 1000) + 300, quota: "100000" });
  const { secret } = await gateway.deliverKey(keyOperation, f.a.userId);
  await gateway.acknowledgeKey(keyOperation, f.a.userId);
  const relay = () => fetch(`${native.relayOrigin}/v1/chat/completions`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000),
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ model: native.modelId, messages: [{ role: "user", content: "isolated settlement" }] }),
  });
  const nativeState = async () => ({ wallet: await gateway.readAccount(accountId), keys: await gateway.listKeys(accountId), usage: await gateway.listUsage(accountId) });
  const settle = async () => {
    const response = await relay();
    assert.equal(response.status, 200);
    const id = response.headers.get("x-oneapi-request-id");
    assert.ok(id);
    await response.arrayBuffer();
    const deadline = Date.now() + 8_000;
    do {
      const usage = await gateway.listUsage(accountId);
      if (usage.items.some(item => item.requestId === id)) {
        return { usage, wallet: await gateway.readAccount(accountId), keys: await gateway.listKeys(accountId) };
      }
      await delay(50, undefined, { signal: t.signal });
    } while (Date.now() < deadline);
    assert.fail("No native settlement recorded for the fixture request.");
  };
  const before = await settle();
  assert.ok(BigInt(before.wallet.usedQuota) > 0n);
  assert.equal(before.keys.items[0].keyId, key.keyId);
  const writes = [() => ops(plans, "POST", plan), () => ops(grant(alpha.id), "PUT", issue), () => ops(grant(alpha.id), "PUT", issue),
    () => ops(grant(alpha.id), "PUT", { intent: "revoke", requestId: randomUUID(), expectedRevision: 1 })];
  for (const [index, write] of writes.entries()) {
    await json(await write(), index === 0 ? 201 : 200);
    assert.deepEqual(await nativeState(), before);
  }
  const after = await settle();
  assert.equal(after.keys.items.length, before.keys.items.length);
  assert.equal(after.keys.items[0].status, "active");
  const additionalQuota = BigInt(after.wallet.usedQuota) - BigInt(before.wallet.usedQuota);
  assert.ok(additionalQuota > 0n);
  assert.equal(BigInt(before.wallet.quota) - BigInt(after.wallet.quota), additionalQuota);
  const additionalUsage = after.usage.items.filter(item => !before.usage.items.some(prior => prior.id === item.id));
  assert.equal(additionalUsage.length, 1);
  assert.equal(BigInt(additionalUsage[0].quota), additionalQuota);
});
