import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { SlackManagementView, SlackOperationReceipt, SlackOperatorPage } from "../../../packages/platform-contracts/src/workspace-portal.ts";
import { consoleProbeRedeemPath, type ProbeInput, type ProbeWork, type SlackProbeResult } from "../../../packages/platform-contracts/src/workspace-console-probe.ts";
import { transaction } from "../src/database.ts";
import type { RuntimeProbeTransport } from "../src/runtime-probe-transport.ts";
import { bindWorkspaceRuntime, replaceWorkspaceEntitlementSource, setWorkspaceMember } from "../src/workspace-access.ts";
import { fixtureAccountWorkspace, fixtureHandoffReview, fixtureJson, requestFixtureHandoff, startRuntimePlatformFixture } from "./runtime-fixture.ts";

const api = "/api/platform/v1";
const ops = `${api}/operations/slack-management`;
const bot = "resource-a";
const target = "https://slack-target.example.test/management/start";

test("Slack routes require the same live account, explicit workspace member, Bot access, and current binding", { timeout: 75_000 }, async t => {
  let f: Awaited<ReturnType<typeof startRuntimePlatformFixture>>;
  const bindings = new Map<string, string>();
  const targets = new Map([["setup-main", target]]);
  let runtimeResult: SlackProbeResult = { decision: "allowed", botId: bot, level: "edit" };
  let beforeReply: (() => Promise<void>) | undefined;
  let outage = false;
  let calls = 0;
  const transport: RuntimeProbeTransport = async (origin, input, signal) => {
    calls++;
    signal.throwIfAborted();
    if (outage || !bindings.has(origin)) throw new Error("Fixture runtime unavailable");
    const result = await redeem(input, bindings.get(origin)!);
    assert.equal(result.status, 200);
    const work = await result.json() as ProbeWork;
    assert.match(work.purpose.kind, /^slack-/u);
    await beforeReply?.();
    return Response.json({ version: 1, workspaceId: work.workspaceId, bindingId: work.bindingId, nonce: input.nonce, result: runtimeResult });
  };
  async function redeem(input: ProbeInput, token: string) {
    return fetch(`${f.platformOrigin}${consoleProbeRedeemPath}`, { ...fixtureJson(input, { authorization: `Bearer ${token}` }), signal: AbortSignal.timeout(5_000) });
  }
  f = await startRuntimePlatformFixture({ runtimeSnapshots: true, runtimeProbeTransport: transport, slackTargets: targets });
  t.after(f.close);
  const [ownerA, ownerB, member, operator] = await Promise.all([
    "slack-owner-a", "slack-owner-b", "slack-member", "slack-operator",
  ].map(name => f.login(`${name}@example.test`)));
  const [a, b] = await Promise.all([fixtureAccountWorkspace(f, ownerA.cookie, "Slack A"), fixtureAccountWorkspace(f, ownerB.cookie, "Slack B")]);
  await f.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [a.organizationId, member.userId]);
  await f.pool.query("INSERT INTO momo_platform_operators(user_id) VALUES ($1)", [operator.userId]);
  async function bind(w: typeof a, origin: string) {
    const now = new Date(), actor = { kind: "operator", id: "fixture-slack" } as const;
    const binding = await transaction(f.pool, async db => {
      const result = await bindWorkspaceRuntime(db, actor, w.id, origin);
      const existing = await db.query("SELECT 1 FROM momo_product_entitlement_sources WHERE workspace_id=$1", [w.id]);
      if (!existing.rowCount) await replaceWorkspaceEntitlementSource(db, { workspaceId: w.id, sourceKind: "direct_operator", previousSourceId: null,
        nextSource: { id: w.id, grants: [{ feature: "hostedAccess", expiresAt: new Date(now.getTime() + 600_000) }] }, actor, now });
      await db.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [w.id]);
      return result;
    });
    bindings.set(origin, binding.token);
    return binding;
  }
  const workspaceOrigin = "https://runtime-a.example.test";
  await Promise.all([bind(a, workspaceOrigin), bind(b, "https://runtime-b.example.test")]);
  const ownerRole = { kind: "user", userId: ownerA.userId } as const;
  const role = (value: "member" | "admin" | null) => transaction(f.pool, db => setWorkspaceMember(db, ownerRole, a.id, member.userId, value));
  const lookup = `${api}/portal/slack?workspace=${a.slug}&bot=${bot}`;
  const resource = `${api}/workspaces/${a.id}/slack/${bot}`;
  const read = (path: string, cookie: string) => f.request(path, { headers: { cookie } });
  const post = (action: string, cookie = member.cookie) => f.request(`${resource}/${action}`, fixtureJson({}, { cookie }));
  const put = (value: unknown, cookie = operator.cookie, botId = bot) => f.request(`${ops}/${a.id}/${botId}`, { ...fixtureJson(value, { cookie }), method: "PUT" });
  const clearProbeRates = () => f.pool.query("DELETE FROM momo_workspace_console_probe_issues");
  async function handoff(cookie: string) {
    const flow = await requestFixtureHandoff(f, a.id);
    const { reviewProof } = await fixtureHandoffReview(f, flow.endpoint, cookie);
    const approved = await f.request(`${flow.endpoint}/complete`, fixtureJson({ reviewProof }, { cookie }));
    assert.equal(approved.status, 200);
    const callback = new URL((await approved.json()).callback);
    assert.equal(callback.origin, workspaceOrigin);
    const consumed = await flow.consume(callback.searchParams.get("code")!);
    assert.equal(consumed.status, 200);
    return (await consumed.json()).grant as string;
  }

  assert.equal((await f.request(lookup)).status, 401);
  assert.equal((await read(lookup, ownerA.cookie)).status, 404);
  assert.equal((await read(lookup, ownerB.cookie)).status, 404);
  await role("member");
  const requiresSignIn = await read(lookup, member.cookie);
  assert.equal(requiresSignIn.status, 403);
  assert.deepEqual(await requiresSignIn.json(), { error: { code: "runtime_sign_in_required", message: "请先登录此工作区。", entryUrl: `${workspaceOrigin}/api/auth/hosted/start` } });
  assert.equal(calls, 0);
  await handoff(member.cookie);
  const replacement = await f.login("slack-member@example.test");
  assert.equal((await read(lookup, replacement.cookie)).status, 403);
  assert.equal(calls, 0);
  const view = await read(lookup, member.cookie);
  assert.equal(view.status, 200);
  assert.deepEqual(await view.json(), { workspace: { id: a.id, organizationId: a.organizationId, name: a.name }, botId: bot, state: "unconfigured", recordedAt: null, canRequestSetup: false, canContinue: false });
  assert.equal((await post("setup-request")).status, 403);
  assert.equal((await read(`${api}/portal/slack?workspace=${b.slug}&bot=${bot}`, member.cookie)).status, 404);
  await role("admin");
  runtimeResult = { decision: "allowed", botId: bot, level: "view" };
  const viewOnly = await read(resource, member.cookie);
  assert.equal(viewOnly.status, 200);
  assert.equal((await viewOnly.json() as SlackManagementView).canRequestSetup, false);
  assert.equal((await post("setup-request")).status, 404);
  runtimeResult = { decision: "denied" };
  assert.equal((await read(resource, member.cookie)).status, 404);
  runtimeResult = { decision: "sign_in_required" };
  assert.equal((await read(resource, member.cookie)).status, 403);
  runtimeResult = { decision: "allowed", botId: bot, level: "edit" };
  const setup = await post("setup-request");
  assert.equal(setup.status, 202);
  assert.equal((await setup.json() as SlackManagementView).state, "setup_requested");
  assert.equal((await post("setup-request")).status, 202);
  assert.equal((await post("continue")).status, 409);
  assert.equal((await read(ops, member.cookie)).status, 403);
  const pending = await read(`${ops}?state=setup_requested`, operator.cookie);
  assert.equal(pending.status, 200);
  const { items, targetIds } = await pending.json() as SlackOperatorPage;
  assert.equal(items.length, 1);
  assert.deepEqual(targetIds, ["setup-main"]);
  const input = { requestId: randomUUID(), expectedRevision: items[0].revision, state: "recorded_connected", targetId: "setup-main" };
  assert.equal((await put(input, member.cookie)).status, 403);
  assert.equal((await put(input, operator.cookie, "not-requested")).status, 404);
  assert.equal((await put({ ...input, targetId: "unavailable" })).status, 400);
  const configured = await put(input);
  assert.equal(configured.status, 200);
  const receipt = await configured.json() as SlackOperationReceipt;
  assert.equal(receipt.record.revision, 2);
  assert.equal(receipt.record.state, "recorded_connected");
  assert.deepEqual(await (await put(input)).json(), receipt);
  assert.equal((await put({ ...input, state: "configured" })).status, 409);
  assert.equal((await put({ ...input, requestId: randomUUID() })).status, 409);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM momo_audit_events WHERE resource_id=$1", [receipt.record.id])).rows[0].n, 2);
  const continued = await post("continue");
  assert.equal(continued.status, 200);
  assert.deepEqual(await continued.json(), { url: `${target}?workspace=${a.slug}&bot=${bot}` });
  targets.delete("setup-main");
  assert.equal((await (await read(resource, member.cookie)).json() as SlackManagementView).state, "unconfigured");
  assert.equal((await post("continue")).status, 409);
  targets.set("setup-main", target);
  await clearProbeRates();
  outage = true;
  assert.equal((await read(resource, member.cookie)).status, 503);
  outage = false;
  beforeReply = async () => {
    beforeReply = undefined;
    await role(null);
  };
  assert.equal((await post("continue")).status, 404);
  assert.equal((await read(resource, member.cookie)).status, 404);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM momo_workspace_console_probes WHERE purpose->>'kind' LIKE 'slack-%' AND consumed_at IS NOT NULL")).rows[0].n, 0);
  await bind(a, workspaceOrigin);
  assert.equal((await put({ ...input, requestId: randomUUID(), expectedRevision: 2 })).status, 404);
  await f.pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [operator.userId]);
  assert.equal((await put(input)).status, 403);
  assert.equal((await read(ops, operator.cookie)).status, 403);
});
