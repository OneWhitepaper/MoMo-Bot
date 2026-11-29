import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { PoolClient } from "pg";
import type { WorkspaceMemberMutationResponse, WorkspaceRole } from "@momo/platform-contracts";
import { transaction } from "../src/database.ts";
import { oidcProviderDigest } from "../src/oidc/repository.ts";
import { createPlatformServer } from "../src/server.ts";
import { hashWorkspaceSecret, setWorkspaceMember, workspaceRoleFor } from "../src/workspace-access.ts";
import { lockWorkspaceAuthority } from "../src/workspace-locks.ts";
import { createMailbox, createTestConfig } from "./fixture.ts";
import {
  fixtureAccountWorkspace, fixtureHandoffReview, fixtureJson, launchFixtureHostedRuntime,
  requestFixtureHandoff, startRuntimePlatformFixture, workspaceOperator, type RuntimePlatformFixture,
} from "./runtime-fixture.ts";

const memberPath = (workspaceId: string, userId: string) => `/api/platform/v1/workspaces/${workspaceId}/members/${userId}`;
type Account = { cookie: string; userId: string };
type Mutation = { requestId: string; expectedRole: WorkspaceRole | null; role?: WorkspaceRole };

async function error(response: Response, status: number, code: string) {
  assert.equal(response.status, status, await response.clone().text());
  assert.match(response.headers.get("cache-control") ?? "", /no-store/u);
  assert.equal((await response.json()).error.code, code);
}

function mutate(fixture: RuntimePlatformFixture, actor: Account, workspaceId: string, target: string, input: Mutation) {
  return fixture.request(memberPath(workspaceId, target), { ...fixtureJson(input, { cookie: actor.cookie }), method: input.role ? "PATCH" : "DELETE" });
}

async function recorded(response: Response): Promise<WorkspaceMemberMutationResponse> {
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json() as WorkspaceMemberMutationResponse;
  assert.equal(body.status, "platform_grant_recorded");
  assert.deepEqual(Object.keys(body).sort(), ["receipt", "status"]);
  assert.deepEqual(Object.keys(body.receipt).sort(), ["actorUserId", "changed", "expectedRole", "organizationId", "recordedAt", "requestId", "role", "userId", "workspaceId"]);
  assert.equal(new Date(body.receipt.recordedAt).toISOString(), body.receipt.recordedAt);
  return body;
}

async function auditCount(fixture: RuntimePlatformFixture, workspaceId: string) {
  return Number((await fixture.pool.query<{ count: string }>(`SELECT count(*) FROM momo_audit_events
    WHERE resource_id=$1 AND action IN ('workspace_member.set','workspace_member.removed')`, [workspaceId])).rows[0].count);
}

async function dropSuccessfulResponse(fixture: RuntimePlatformFixture, path: string, actor: Account, input: Mutation) {
  let applied: WorkspaceMemberMutationResponse | undefined;
  const proxy = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const saved = await fetch(`${fixture.platformOrigin}${path}`, { method: input.role ? "PATCH" : "DELETE",
        headers: { cookie: actor.cookie, origin: fixture.consoleOrigin, "content-type": "application/json" }, body: Buffer.concat(chunks) });
      applied = await recorded(saved);
    } finally { response.destroy(); }
  });
  let port: number | undefined;
  try {
    await new Promise<void>((resolve, reject) => { proxy.once("error", reject); proxy.listen(0, "127.0.0.1", resolve); });
    port = (proxy.address() as AddressInfo).port;
    await fixture.recordEvidence({ event: "response_drop_listener_started", pid: process.pid, port });
    await assert.rejects(fetch(`http://127.0.0.1:${port}${path}`, fixtureJson(input)));
    assert.ok(applied);
    return applied;
  } finally {
    await new Promise<void>((resolve, reject) => { proxy.close(cause => cause ? reject(cause) : resolve()); proxy.closeAllConnections(); });
    await fixture.recordEvidence({ event: "response_drop_listener_closed", pid: process.pid, port });
  }
}

async function approvedAccess(fixture: RuntimePlatformFixture, workspaceId: string, account: Account, separateCode = true) {
  const approve = async () => {
    const flow = await requestFixtureHandoff(fixture, workspaceId);
    const { reviewProof } = await fixtureHandoffReview(fixture, flow.endpoint, account.cookie);
    const decision = await fixture.request(`${flow.endpoint}/complete`, fixtureJson({ reviewProof }, { cookie: account.cookie }));
    assert.equal(decision.status, 200);
    return { ...flow, code: new URL((await decision.json()).callback).searchParams.get("code")! };
  };
  const consumed = await approve();
  const result = await consumed.consume(consumed.code);
  assert.equal(result.status, 200);
  const { grant } = await result.json() as { grant: string };
  const pending = separateCode ? await approve() : consumed;
  const state = async () => (await fixture.pool.query(`SELECT r.status, c.revoked_at IS NOT NULL AS code_revoked,
    g.revoked_at IS NOT NULL AS grant_revoked FROM momo_handoff_requests r
    JOIN momo_handoff_codes c ON c.request_id=r.id CROSS JOIN momo_workspace_grants g
    WHERE r.id=$1 AND g.code_id=(SELECT id FROM momo_handoff_codes WHERE request_id=$2)`, [pending.requestId, consumed.requestId])).rows[0];
  return { pending, state, check: () => fixture.request("/api/handoff/check", fixtureJson({ workspace: workspaceId, grant })) };
}

test("HTTP explicit members record add, promote, downgrade and removal with scoped cutoff and durable replay", { timeout: 100_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  const runtimes: Awaited<ReturnType<typeof launchFixtureHostedRuntime>>[] = [];
  try {
    const owner = await fixture.login("member-owner@example.test"), member = await fixture.login("member-target@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, owner.cookie, "Explicit members");
    const otherResponse = await fixture.request("/api/platform/v1/workspaces", fixtureJson({ organizationId: workspace.organizationId,
      name: "Unrelated workspace", slug: `unrelated-${randomBytes(4).toString("hex")}` }, { cookie: owner.cookie }));
    assert.equal(otherResponse.status, 201);
    const other = (await otherResponse.json()).workspace as typeof workspace;
    await fixture.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [workspace.organizationId, member.userId]);
    const change = (target: string, expectedRole: WorkspaceRole | null, role?: WorkspaceRole, targetWorkspace = workspace.id) =>
      mutate(fixture, owner, targetWorkspace, target, { requestId: randomUUID(), expectedRole, ...(role ? { role } : {}) });
    const firstAdmin = await recorded(await change(owner.userId, null, "admin"));
    assert.equal(firstAdmin.receipt.changed, true);
    const added = await recorded(await change(member.userId, null, "member"));
    assert.equal(added.receipt.role, "member");
    await recorded(await change(member.userId, "member", "admin"));
    await recorded(await change(member.userId, null, "member", other.id));
    for (const target of [workspace, other]) {
      const runtime = await launchFixtureHostedRuntime(fixture, target, operator, target.id);
      runtimes.push(runtime);
      await operator.run("grant", target.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
      await runtime.markRunning();
    }
    const adminAccess = await approvedAccess(fixture, workspace.id, member);
    const unrelatedAccess = await approvedAccess(fixture, other.id, member, false);
    const rollbackInput: Mutation = { requestId: randomUUID(), expectedRole: "admin", role: "member" };
    const auditBeforeRollback = await auditCount(fixture, workspace.id);
    await fixture.pool.query(`CREATE FUNCTION fixture_member_commit_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'isolated member receipt commit failure'; END $$`);
    await fixture.pool.query(`CREATE CONSTRAINT TRIGGER fixture_member_commit_fault AFTER INSERT ON momo_workspace_member_operations
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fixture_member_commit_fault()`);
    try {
      await error(await mutate(fixture, owner, workspace.id, member.userId, rollbackInput), 500, "internal_error");
    } finally {
      await fixture.pool.query("DROP TRIGGER fixture_member_commit_fault ON momo_workspace_member_operations");
      await fixture.pool.query("DROP FUNCTION fixture_member_commit_fault()");
    }
    assert.equal(await workspaceRoleFor(fixture.pool, member.userId, workspace.id), "admin");
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_workspace_member_operations WHERE request_id=$1", [rollbackInput.requestId])).rowCount, 0);
    assert.equal(await auditCount(fixture, workspace.id), auditBeforeRollback);
    assert.deepEqual(await adminAccess.state(), { status: "approved", code_revoked: false, grant_revoked: false });
    await fixture.recordEvidence({ event: "member_receipt_role_cutoff_audit_rollback_verified", requestId: rollbackInput.requestId, auditCount: auditBeforeRollback });
    const lowered = await recorded(await change(member.userId, "admin", "member"));
    assert.equal(lowered.receipt.expectedRole, "admin");
    assert.equal(await workspaceRoleFor(fixture.pool, member.userId, workspace.id), "member");
    assert.deepEqual(await adminAccess.state(), { status: "revoked", code_revoked: true, grant_revoked: true });
    assert.equal((await adminAccess.check()).status, 401);
    assert.equal((await adminAccess.pending.consume(adminAccess.pending.code)).status, 401);
    assert.deepEqual(await unrelatedAccess.state(), { status: "approved", code_revoked: false, grant_revoked: false });
    assert.equal((await unrelatedAccess.check()).status, 200);
    const memberAccess = await approvedAccess(fixture, workspace.id, member);
    await recorded(await change(member.userId, "member"));
    assert.equal(await workspaceRoleFor(fixture.pool, member.userId, workspace.id), null);
    assert.deepEqual(await memberAccess.state(), { status: "revoked", code_revoked: true, grant_revoked: true });
    assert.equal((await memberAccess.check()).status, 401);
    assert.equal((await memberAccess.pending.consume(memberAccess.pending.code)).status, 401);
    await error(await change(member.userId, "member", "admin"), 409, "workspace_member_role_conflict");
    const lost: Mutation = { requestId: randomUUID(), expectedRole: null, role: "member" };
    const original = await dropSuccessfulResponse(fixture, memberPath(workspace.id, member.userId), owner, lost);
    await recorded(await change(member.userId, "member", "admin"));
    const beforeReplay = await auditCount(fixture, workspace.id);
    assert.deepEqual(await recorded(await mutate(fixture, owner, workspace.id, member.userId, lost)), original);
    assert.equal(await workspaceRoleFor(fixture.pool, member.userId, workspace.id), "admin");
    assert.equal(await auditCount(fixture, workspace.id), beforeReplay);
    await error(await mutate(fixture, owner, workspace.id, member.userId, { ...lost, role: "admin" }), 409, "member_request_conflict");
    await error(await mutate(fixture, owner, workspace.id, member.userId, { ...lost, expectedRole: "member" }), 409, "member_request_conflict");
    await error(await mutate(fixture, owner, workspace.id, member.userId, { requestId: lost.requestId, expectedRole: null }), 409, "member_request_conflict");
    await error(await mutate(fixture, owner, other.id, member.userId, lost), 409, "member_request_conflict");
    const unchanged = await recorded(await change(member.userId, "admin", "admin"));
    assert.equal(unchanged.receipt.changed, false);
    assert.equal(await auditCount(fixture, workspace.id), beforeReplay);
    await fixture.recordEvidence({ event: "member_workflow_and_historical_replay_verified", workspaceId: workspace.id,
      unrelatedWorkspaceId: other.id, originalReceipt: original, auditCount: beforeReplay,
      currentRoleAfterReplay: "admin", downgradeCutoff: await adminAccess.state(), removalCutoff: await memberAccess.state(), unrelated: await unrelatedAccess.state() });
    const concurrent = await Promise.all([change(owner.userId, "admin", "member"), change(member.userId, "admin", "member")]);
    assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409]);
    const lastAdmin = (await fixture.pool.query<{ user_id: string }>("SELECT user_id FROM momo_workspace_members WHERE workspace_id=$1 AND role='admin'", [workspace.id])).rows;
    assert.equal(lastAdmin.length, 1);
    await error(await change(lastAdmin[0].user_id, "admin"), 409, "last_workspace_admin");
    await fixture.recordEvidence({ event: "concurrent_last_admin_protected", statuses: concurrent.map(response => response.status), remainingUserId: lastAdmin[0].user_id });
    await transaction(fixture.pool, db => setWorkspaceMember(db, { kind: "operator", id: "member-teardown-fixture" }, workspace.id, lastAdmin[0].user_id, null));
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_workspace_members WHERE workspace_id=$1 AND role='admin'", [workspace.id])).rowCount, 0);
    await fixture.recordEvidence({ event: "operator_last_admin_teardown_preserved" });
  } finally {
    try { for (const runtime of runtimes.reverse()) await runtime.close(); }
    finally { try { await operator.close(); } finally { await fixture.close(); } }
  }
});

function rawRequest(fixture: RuntimePlatformFixture, path: string, cookie: string, body: unknown): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(fixture.platformOrigin, { path, method: "PATCH", headers: { cookie,
      origin: fixture.consoleOrigin, "content-type": "application/json" } }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.once("error", reject);
      response.once("end", () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers as Record<string, string> })));
    });
    request.setTimeout(5_000, () => request.destroy(new Error("Fixture raw request timed out.")));
    request.once("error", reject).end(JSON.stringify(body));
  });
}

async function blockedMutation(fixture: RuntimePlatformFixture, organizationId: string, run: () => Promise<Response>, revoke: (db: PoolClient) => Promise<unknown>) {
  const held = await fixture.pool.connect();
  let response: Promise<Response> | undefined;
  try {
    await held.query("BEGIN");
    await held.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [organizationId]);
    response = run();
    const until = Date.now() + 5_000;
    let waiting = false;
    while (Date.now() < until) {
      const observed = await fixture.pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
        AND wait_event_type='Lock' AND query LIKE 'SELECT id FROM momo_organizations WHERE id = ANY%'`);
      if (observed.rowCount) { waiting = true; break; }
      await delay(20);
    }
    assert.ok(waiting, "HTTP operation reached the tenant lock after its initial account read");
    await revoke(held);
    await held.query("COMMIT");
    return await response;
  } finally {
    await held.query("ROLLBACK");
    held.release();
    await response?.catch(() => undefined);
  }
}

test("HTTP member mutations reject malformed inputs, wrong tenant and purpose credentials before effects and recheck live authority", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const owner = await fixture.login("guards-owner@example.test"), member = await fixture.login("guards-member@example.test"), outsider = await fixture.login("guards-outsider@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, owner.cookie, "Mutation guards");
    await fixture.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [workspace.organizationId, member.userId]);
    const input: Mutation = { requestId: randomUUID(), expectedRole: null, role: "member" };
    const path = memberPath(workspace.id, member.userId);
    const initialAudit = await auditCount(fixture, workspace.id);
    for (const body of [{ ...input, extra: true }, { ...input, expectedRole: "owner" }, { ...input, role: "owner" },
      { ...input, requestId: "unsafe" }, { requestId: input.requestId, role: "member" }]) {
      await error(await fixture.request(path, { ...fixtureJson(body, { cookie: owner.cookie }), method: "PATCH" }), 400, "invalid_request");
    }
    await error(await fixture.request(path, { ...fixtureJson(input, { cookie: owner.cookie }), method: "DELETE" }), 400, "invalid_request");
    for (const target of [`${path}?x=1`, `${path}?`, `${path}#fragment`, memberPath(workspace.id.toUpperCase(), member.userId),
      memberPath(workspace.id, "x".repeat(257)), memberPath(workspace.id, "name@example.test"), memberPath(workspace.id, "%61"),
      `${path}/../${member.userId}`, `${path}/%2e%2e/${member.userId}`, `${path}/extra`, memberPath("bad-id", member.userId), `${path}/`]) {
      await error(await rawRequest(fixture, target, owner.cookie, input), 400, "invalid_request");
    }
    await error(await fixture.request(path, { method: "PATCH", headers: { cookie: owner.cookie, "content-type": "application/json" }, body: `${" ".repeat(2_048)}${JSON.stringify(input)}` }), 413, "body_too_large");
    await error(await fetch(`${fixture.platformOrigin}${path}`, { ...fixtureJson(input, { cookie: owner.cookie }), method: "PATCH" }), 403, "origin_required");
    await error(await mutate(fixture, outsider, workspace.id, member.userId, input), 404, "workspace_not_found");
    await error(await mutate(fixture, owner, workspace.id, outsider.userId, input), 404, "organization_not_found");
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_workspace_member_operations")).rowCount, 0);
    assert.equal(await auditCount(fixture, workspace.id), initialAudit);
    const added = await recorded(await mutate(fixture, owner, workspace.id, member.userId, input));
    await error(await mutate(fixture, member, workspace.id, owner.userId, { requestId: randomUUID(), expectedRole: null, role: "member" }), 403, "permission_denied");
    await recorded(await mutate(fixture, owner, workspace.id, member.userId, { requestId: randomUUID(), expectedRole: "member", role: "admin" }));
    await error(await mutate(fixture, member, workspace.id, owner.userId, { requestId: randomUUID(), expectedRole: null, role: "member" }), 403, "permission_denied");
    const install = await fixture.request("/api/platform/v1/installations", fixtureJson({ clientInstanceId: "member-guard-installation", name: "fixture", platform: "linux" }, { cookie: owner.cookie }));
    assert.equal(install.status, 201);
    const installBody = await install.json() as { credential: string };
    const binding = await transaction(fixture.pool, async db => {
      await lockWorkspaceAuthority(db, workspace.id, [owner.userId]);
      const { bindWorkspaceRuntime } = await import("../src/workspace-access.ts");
      return bindWorkspaceRuntime(db, { kind: "operator", id: "guard-fixture" }, workspace.id, "https://guard-runtime.example.test");
    });
    const hostToken = `momo_fleet_host_${randomBytes(32).toString("base64url")}`;
    await fixture.pool.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
      VALUES ($1,$2,'Fixture host','member-fixture.example.test','arm64',$3)`, [randomUUID(), randomUUID(), hashWorkspaceSecret(hostToken)]);
    for (const token of [installBody.credential, binding.token, hostToken]) {
      assert.ok(token);
      const response = await fixture.request(path, { ...fixtureJson(input, { cookie: owner.cookie, authorization: `Bearer ${token}` }), method: "PATCH" });
      assert.equal(response.status, 401, await response.clone().text());
      assert.equal((await fixture.request(path, { ...fixtureJson(input, { authorization: `Bearer ${token}` }), method: "PATCH" })).status, 401);
    }
    await fixture.pool.query("UPDATE momo_memberships SET role='admin' WHERE organization_id=$1 AND user_id=$2", [workspace.organizationId, member.userId]);
    await error(await mutate(fixture, member, workspace.id, member.userId, input), 409, "member_request_conflict");
    const adminAdded = await recorded(await mutate(fixture, member, workspace.id, owner.userId, { requestId: randomUUID(), expectedRole: null, role: "member" }));
    assert.equal(adminAdded.receipt.actorUserId, member.userId);
    const stableAudit = await auditCount(fixture, workspace.id);
    const actorRevoked = await blockedMutation(fixture, workspace.organizationId,
      () => mutate(fixture, owner, workspace.id, member.userId, input),
      db => db.query("UPDATE momo_memberships SET role='member' WHERE organization_id=$1 AND user_id=$2", [workspace.organizationId, owner.userId]));
    await error(actorRevoked, 403, "permission_denied");
    await fixture.pool.query("UPDATE momo_memberships SET role='owner' WHERE organization_id=$1 AND user_id=$2", [workspace.organizationId, owner.userId]);
    const sessionRevoked = await blockedMutation(fixture, workspace.organizationId,
      () => mutate(fixture, owner, workspace.id, member.userId, input),
      db => db.query('DELETE FROM "session" WHERE "userId"=$1', [owner.userId]));
    await error(sessionRevoked, 404, "workspace_not_found");
    await error(await mutate(fixture, owner, workspace.id, member.userId, input), 401, "sign_in_required");
    assert.equal(await auditCount(fixture, workspace.id), stableAudit);
    assert.equal(await workspaceRoleFor(fixture.pool, member.userId, workspace.id), "admin");
    await fixture.recordEvidence({ event: "malformed_tenant_purpose_and_live_replay_guards_verified", workspaceId: workspace.id,
      originalReceipt: added, revokedActorStatus: actorRevoked.status, revokedSessionStatus: sessionRevoked.status, currentRole: "admin", auditCount: stableAudit });
  } finally { await fixture.close(); }
});

test("a valid tenant-scoped OIDC cookie cannot mutate explicit workspace grants", { timeout: 75_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const mailbox = createMailbox();
  const config = createTestConfig("http://127.0.0.1:1");
  const providers = new Map();
  config.oidc = { consoleOrigin: config.origin, stateKey: randomBytes(32), providers };
  const server = createPlatformServer({ pool: fixture.pool, config, sendMail: mailbox.sendMail });
  let port: number | undefined;
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    port = (server.address() as AddressInfo).port;
    config.origin = `http://127.0.0.1:${port}`;
    config.allowedOrigins.splice(0, config.allowedOrigins.length, config.origin);
    config.oidc.consoleOrigin = config.origin;
    await fixture.recordEvidence({ event: "oidc_guard_listener_started", pid: process.pid, port });
    const request = (path: string, body?: unknown, cookie?: string, method = "POST") => fetch(`${config.origin}${path}`, {
      method, headers: { origin: config.origin, ...(cookie ? { cookie } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    await request("/api/auth/email-otp/send-verification-otp", { email: "scoped-guard@example.test", type: "sign-in" });
    const otp = mailbox.messages.at(-1)?.text.match(/\d{8}/u)?.[0];
    assert.ok(otp);
    const signIn = await request("/api/auth/sign-in/email-otp", { email: "scoped-guard@example.test", otp });
    assert.equal(signIn.status, 200);
    const cookie = signIn.headers.getSetCookie().map(line => line.split(";", 1)[0]).join("; ");
    const user = (await (await request("/api/platform/v1/session", undefined, cookie, "GET")).json()).user as { id: string };
    const workspace = await fixtureAccountWorkspace({ ...fixture, request: (path, init) => fetch(`${config.origin}${path}`, {
      ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), origin: config.origin },
    }) }, cookie, "Scoped account");
    const provider = { id: randomUUID(), organizationId: workspace.organizationId, label: "Fixture provider", issuer: "https://issuer.example.test",
      clientId: "fixture-client", clientSecret: "fixture-secret", signingAlg: "RS256" as const, endpointOrigins: [] };
    providers.set(workspace.organizationId, provider);
    const linkId = randomUUID();
    await fixture.pool.query(`INSERT INTO momo_oidc_approvals(provider_id,organization_id,issuer,digest,epoch,enabled,updated_by)
      VALUES ($1,$2,$3,$4,1,true,$5)`, [provider.id, workspace.organizationId, provider.issuer, oidcProviderDigest(config, provider), user.id]);
    await fixture.pool.query("INSERT INTO momo_oidc_identities(issuer,subject,user_id) VALUES ($1,'fixture-subject',$2)", [provider.issuer, user.id]);
    await fixture.pool.query(`INSERT INTO momo_oidc_links(id,provider_id,organization_id,issuer,subject,user_id,epoch,linked_at)
      VALUES ($1,$2,$3,$4,'fixture-subject',$5,1,clock_timestamp())`, [linkId, provider.id, workspace.organizationId, provider.issuer, user.id]);
    await fixture.pool.query('UPDATE "session" SET "oidcLinkId"=$2,"oidcEpoch"=1 WHERE "userId"=$1', [user.id, linkId]);
    const scoped = await request("/api/platform/v1/session", undefined, cookie, "GET");
    assert.equal(scoped.status, 200);
    assert.deepEqual((await scoped.json()).oidc, { organizationId: workspace.organizationId });
    await error(await request(memberPath(workspace.id, user.id), { requestId: randomUUID(), expectedRole: null, role: "admin" }, cookie, "PATCH"), 404, "not_found");
    assert.equal(await workspaceRoleFor(fixture.pool, user.id, workspace.id), null);
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_workspace_member_operations")).rowCount, 0);
    await fixture.recordEvidence({ event: "valid_oidc_scoped_cookie_mutation_refused", organizationId: workspace.organizationId, workspaceId: workspace.id });
  } finally {
    try {
      await new Promise<void>((resolve, reject) => { server.close(cause => cause ? reject(cause) : resolve()); server.closeAllConnections(); });
      await fixture.recordEvidence({ event: "oidc_guard_listener_closed", pid: process.pid, port });
    } finally { await fixture.close(); }
  }
});
