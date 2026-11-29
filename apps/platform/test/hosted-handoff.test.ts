import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { HandoffIdentity, HostedConnectReview } from "@momo/platform-contracts";
import { transaction } from "../src/database.ts";
import { findLiveConsoleGrant, pruneHostedConnectRequests, verifyLiveConsoleGrant } from "../src/hosted-handoff.ts";
import { activeBinding, databaseTime, hashWorkspaceSecret, replaceWorkspaceEntitlementSource, resolveRuntimeBinding, revokeWorkspaceAccess, setWorkspaceMember } from "../src/workspace-access.ts";
import { fixtureAccountWorkspace, fixtureHandoffReview, fixtureHandoffStart, fixtureJson, issueFixtureHandoff, launchFixtureHostedRuntime, requestFixtureHandoff, startRuntimePlatformFixture, workspaceOperator } from "./runtime-fixture.ts";
import type { RuntimePlatformFixture } from "./runtime-fixture.ts";

const secret = () => randomBytes(32).toString("base64url");
const check = (fixture: RuntimePlatformFixture, workspace: string, grant: string, contractVersion?: number) =>
  fixture.request("/api/handoff/check", fixtureJson({ workspace, grant, contractVersion }));
const fixtureActor = { kind: "operator", id: "fixture-operator" } as const;

async function readApproval(fixture: RuntimePlatformFixture, requestId: string) {
  return (await fixture.pool.query<{ account_session_id: string; user_id: string; expires_at: Date; challenge: string }>(
    "SELECT account_session_id, user_id, expires_at, challenge FROM momo_handoff_requests WHERE id = $1", [requestId])).rows[0];
}

async function approve(fixture: RuntimePlatformFixture, flow: Awaited<ReturnType<typeof requestFixtureHandoff>>, account: { cookie: string }, origin: string) {
  const { reviewProof } = await fixtureHandoffReview(fixture, flow.endpoint, account.cookie);
  const response = await fixture.request(`${flow.endpoint}/complete`, fixtureJson({ reviewProof }, { cookie: account.cookie }));
  assert.equal(response.status, 200);
  const callback = new URL((await response.json()).callback);
  assert.equal(callback.pathname, "/api/auth/hosted/callback");
  assert.equal(callback.origin, origin);
  assert.equal(callback.searchParams.size, 2);
  assert.equal(callback.searchParams.get("state"), flow.state);
  await fixture.recordEvidence({ event: "approval_callback_verified", status: response.status, origin: callback.origin, pathname: callback.pathname });
  return callback.searchParams.get("code") ?? "";
}

test("credential-only versioned handoff consumes an actual approval exactly once and checks the issued identity", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  try {
    const account = await fixture.login("once@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, account.cookie);
    const issued = await issueFixtureHandoff({ fixture, workspace, email: "once@example.test", cookie: account.cookie });
    try {
      const invalid = await issued.consume({ contractVersion: 2 });
      assert.equal(invalid.status, 409);
      assert.equal((await invalid.json()).error.code, "HOSTED_CONTRACT_MISMATCH");
      assert.equal((await issued.consume({ verifier: secret() })).status, 401);
      assert.equal((await issued.consume({ workspace: randomUUID() })).status, 401);
      assert.equal((await fixture.request("/api/platform/v1/handoff/consume", fixtureJson({}, { cookie: account.cookie }))).status, 404);
      const attempts = await Promise.all([issued.consume(), issued.consume({ contractVersion: 1 }), issued.consume()]);
      assert.deepEqual(attempts.map(item => item.status).sort(), [200, 401, 401]);
      const identity = await attempts.find(item => item.ok)!.json() as HandoffIdentity;
      assert.equal(identity.email, "once@example.test");
      assert.equal(identity.role, "member");
      assert.equal(identity.contractVersion, 1);
      const replay = await check(fixture, workspace.id, identity.grant, 1);
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), identity);
      assert.equal((await check(fixture, randomUUID(), identity.grant)).status, 401);
      for (const headers of [{ cookie: account.cookie }, { authorization: "Bearer omg_unrelated" }, { origin: fixture.platformOrigin }] as Record<string, string>[]) {
        assert.equal((await fixture.request("/api/handoff/check", fixtureJson({ workspace: workspace.id, grant: identity.grant }, headers))).status, 401);
      }
      const persisted = (await fixture.pool.query(`SELECT g.token_hash, g.account_session_id, c.consumed_at, c.token_hash AS code_hash,
        extract(epoch FROM c.expires_at - c.issued_at)::int AS code_ttl, extract(epoch FROM g.expires_at - g.issued_at)::int AS grant_ttl
        FROM momo_workspace_grants g JOIN momo_handoff_codes c ON c.id = g.code_id WHERE c.request_id = $1`, [issued.requestId])).rows;
      assert.equal(persisted.length, 1);
      assert.ok(persisted[0].consumed_at);
      assert.ok(persisted[0].token_hash === hashWorkspaceSecret(identity.grant));
      assert.equal(persisted[0].account_session_id, (await readApproval(fixture, issued.requestId)).account_session_id);
      assert.ok(persisted[0].code_ttl <= 60 && persisted[0].grant_ttl <= 3600);
      await fixture.recordEvidence({ event: "handoff_one_use_verified", statuses: attempts.map(result => result.status), persistedGrantCount: persisted.length });
    } finally { await issued.close(); }
  } finally { await fixture.close(); }
});

test("exact session provenance distinguishes new sessions, post-consume logout, account expiry and rotation", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    const first = await fixture.login("provenance@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, first.cookie);
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
    assert.equal((await fixture.request(fixtureHandoffStart(fixture, workspace.id).path)).status, 410);
    assert.equal((await resolveRuntimeBinding(fixture.pool, runtime.token))?.status, "registered");
    await fixture.pool.query("UPDATE momo_workspaces SET status='provisioning' WHERE id=$1", [workspace.id]);
    assert.equal((await fixture.request(fixtureHandoffStart(fixture, workspace.id).path)).status, 410);
    assert.equal((await resolveRuntimeBinding(fixture.pool, runtime.token))?.status, "provisioning");
    await runtime.markRunning();
    assert.equal((await resolveRuntimeBinding(fixture.pool, runtime.token))?.status, "running");
    const firstFlow = await requestFixtureHandoff(fixture, workspace.id);
    assert.equal((await fixture.request(firstFlow.endpoint, { headers: { cookie: first.cookie } })).status, 403);
    const extra = `${firstFlow.path}&redirect_uri=https%3A%2F%2Fexample.test`;
    assert.equal((await fixture.request(extra)).status, 400);
    assert.equal((await fixture.request(`${firstFlow.path}&state=${secret()}`)).status, 400);
    assert.equal((await fixture.request(firstFlow.path.replace("S256", "plain"))).status, 400);
    await operator.run("member", workspace.id, "--user", first.userId, "--role", "member");
    assert.equal((await fixture.request(`${firstFlow.endpoint}/complete`, fixtureJson({ callback: "https://example.test" }, { cookie: first.cookie }))).status, 400);
    const csrf = await fetch(`${fixture.platformOrigin}${firstFlow.endpoint}/complete`, fixtureJson({}, { cookie: first.cookie }));
    assert.equal(csrf.status, 403);
    const firstCode = await approve(fixture, firstFlow, first, runtime.origin);
    const approved = await readApproval(fixture, firstFlow.requestId);
    assert.equal(approved.user_id, first.userId);
    assert.ok(approved.account_session_id);
    const second = await fixture.login("provenance@example.test");
    assert.equal(second.userId, first.userId);
    const secondFlow = await requestFixtureHandoff(fixture, workspace.id);
    const secondCode = await approve(fixture, secondFlow, second, runtime.origin);
    const secondApproval = await readApproval(fixture, secondFlow.requestId);
    assert.notEqual(secondApproval.account_session_id, approved.account_session_id);
    assert.equal((await fixture.request("/api/auth/sign-out", fixtureJson({}, { cookie: first.cookie }))).status, 200);
    assert.equal((await firstFlow.consume(firstCode)).status, 401);
    assert.equal((await firstFlow.consume(firstCode, {}, { cookie: second.cookie })).status, 401);
    const creds = { workspaceId: workspace.id, bindingId: runtime.bindingId, userId: second.userId, accountSessionId: secondApproval.account_session_id };
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, creds), { kind: "none" });
    const secondConsume = await secondFlow.consume(secondCode);
    assert.equal(secondConsume.status, 200);
    const identity = await secondConsume.json() as HandoffIdentity;
    const digest = hashWorkspaceSecret(identity.grant);
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, creds), { kind: "live", grantDigest: digest });
    assert.equal(await verifyLiveConsoleGrant(fixture.pool, { ...creds, grantDigest: digest }), true);
    assert.equal(await verifyLiveConsoleGrant(fixture.pool, { ...creds, grantDigest: "0".repeat(64) }), false);
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, { ...creds, accountSessionId: approved.account_session_id }), { kind: "denied" });
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, { ...creds, bindingId: randomUUID() }), { kind: "denied" });
    const newer = await requestFixtureHandoff(fixture, workspace.id);
    const newCode = await approve(fixture, newer, second, runtime.origin);
    const newConsume = await newer.consume(newCode);
    assert.equal(newConsume.status, 200);
    const newerIdentity = await newConsume.json() as HandoffIdentity;
    const newDigest = hashWorkspaceSecret(newerIdentity.grant);
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, creds), { kind: "live", grantDigest: newDigest });
    assert.equal(await verifyLiveConsoleGrant(fixture.pool, { ...creds, grantDigest: digest }), true);
    const expired = new Date(Date.now() - 2_000);
    await fixture.pool.query("UPDATE momo_workspace_grants SET authority_expires_at=$1 WHERE token_hash = ANY($2::text[])", [expired, [digest, newDigest]]);
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, creds), { kind: "none" });
    await fixture.pool.query("UPDATE momo_workspace_grants SET authority_expires_at=expires_at WHERE token_hash = ANY($1::text[])", [[digest, newDigest]]);
    const awaiting = await requestFixtureHandoff(fixture, workspace.id);
    const awaitingCode = await approve(fixture, awaiting, second, runtime.origin);
    await fixture.pool.query('UPDATE "session" SET "expiresAt" = $2 WHERE id = $1', [creds.accountSessionId, expired]);
    assert.equal((await awaiting.consume(awaitingCode)).status, 401);
    const third = await fixture.login("provenance@example.test");
    const thirdFlow = await requestFixtureHandoff(fixture, workspace.id);
    const thirdCode = await approve(fixture, thirdFlow, third, runtime.origin);
    const thirdApproval = await readApproval(fixture, thirdFlow.requestId);
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, { ...creds, accountSessionId: thirdApproval.account_session_id }), { kind: "none" });
    assert.equal((await fixture.request(fixtureHandoffStart(fixture, workspace.id).path)).status, 429);
    const thirdConsume = await thirdFlow.consume(thirdCode);
    assert.equal(thirdConsume.status, 200);
    const thirdGrant = (await thirdConsume.json() as HandoffIdentity).grant;
    const logout = await fixture.request("/api/auth/sign-out", fixtureJson({}, { cookie: third.cookie }));
    assert.equal(logout.status, 200);
    assert.equal((await check(fixture, workspace.id, thirdGrant)).status, 200);
    assert.equal((await check(fixture, workspace.id, identity.grant)).status, 200);
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, { ...creds, accountSessionId: thirdApproval.account_session_id }), { kind: "denied" });
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, creds), { kind: "denied" });
    const rotation = await operator.run("bind", workspace.id, "--origin", runtime.origin, "--token-file", join(operator.home, "rotated-runtime-token"));
    assert.equal(rotation.stdout, "");
    assert.equal((await thirdFlow.consume(thirdCode)).status, 401);
    assert.equal((await check(fixture, workspace.id, identity.grant)).status, 401);
    assert.equal(await resolveRuntimeBinding(fixture.pool, runtime.token), null);
    await fixture.recordEvidence({ event: "exact_account_provenance_and_binding_rotation_verified" });
  } finally { try { await runtime?.close(); } finally { try { await operator.close(); } finally { await fixture.close(); } } }
});

test("role downgrade, source gap, denial, suspension and database failure cannot expand hosted authority", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    const email = "scope@example.test";
    const account = await fixture.login(email);
    const workspace = await fixtureAccountWorkspace(fixture, account.cookie);
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    await operator.run("member", workspace.id, "--user", account.userId, "--role", "admin");
    await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
    await runtime.markRunning();
    const role = (value: "admin" | "member") => transaction(fixture.pool, db => setWorkspaceMember(db, fixtureActor, workspace.id, account.userId, value));
    const down = await requestFixtureHandoff(fixture, workspace.id);
    const adminCode = await approve(fixture, down, account, runtime.origin);
    await role("member");
    assert.equal((await down.consume(adminCode)).status, 401);
    const up = await requestFixtureHandoff(fixture, workspace.id);
    const memberCode = await approve(fixture, up, account, runtime.origin);
    await role("admin");
    const issued = await up.consume(memberCode);
    assert.equal(issued.status, 200);
    const grant = await issued.json() as HandoffIdentity;
    assert.equal(grant.role, "member");
    assert.equal((await (await check(fixture, workspace.id, grant.grant)).json()).role, "member");
    await role("member");
    assert.equal((await check(fixture, workspace.id, grant.grant)).status, 200);
    const live = await readApproval(fixture, up.requestId);
    const denied = await requestFixtureHandoff(fixture, workspace.id);
    const { reviewProof } = await fixtureHandoffReview(fixture, denied.endpoint, account.cookie);
    const deny = await fixture.request(`${denied.endpoint}/deny`, fixtureJson({ reviewProof }, { cookie: account.cookie }));
    assert.equal(deny.status, 200);
    assert.equal((await fixture.request(`${denied.endpoint}/complete`, fixtureJson({ reviewProof }, { cookie: account.cookie }))).status, 410);
    const replace = (expiresAt: Date) => transaction(fixture.pool, async db => replaceWorkspaceEntitlementSource(db, {
      workspaceId: workspace.id, actor: fixtureActor, now: await databaseTime(db), sourceKind: "direct_operator", previousSourceId: workspace.id,
      nextSource: { id: workspace.id, grants: [{ feature: "hostedAccess", expiresAt }] },
    }));
    const deadline = new Date(Date.now() + 2_000);
    await replace(deadline);
    const shortened = (await fixture.pool.query<{ authority_expires_at: Date }>("SELECT authority_expires_at FROM momo_workspace_grants WHERE token_hash=$1", [hashWorkspaceSecret(grant.grant)])).rows[0];
    assert.equal(shortened.authority_expires_at.getTime(), deadline.getTime());
    await new Promise(resolve => setTimeout(resolve, Math.max(0, deadline.getTime() - Date.now() + 50)));
    await replace(new Date(Date.now() + 3_600_000));
    assert.equal((await check(fixture, workspace.id, grant.grant)).status, 401);
    const probe = { workspaceId: workspace.id, bindingId: runtime.bindingId, userId: account.userId, accountSessionId: live.account_session_id };
    assert.deepEqual(await findLiveConsoleGrant(fixture.pool, probe), { kind: "none" });
    const outageFlow = await requestFixtureHandoff(fixture, workspace.id);
    const outageCode = await approve(fixture, outageFlow, account, runtime.origin);
    await fixture.pool.query("ALTER TABLE momo_workspace_grants RENAME TO momo_workspace_grants_outage");
    try { assert.equal((await outageFlow.consume(outageCode)).status, 503); }
    finally { await fixture.pool.query("ALTER TABLE momo_workspace_grants_outage RENAME TO momo_workspace_grants"); }
    const recovered = await outageFlow.consume(outageCode);
    assert.equal(recovered.status, 200);
    const recoveredGrant = await recovered.json() as HandoffIdentity;
    await transaction(fixture.pool, async db => {
      await revokeWorkspaceAccess(db, workspace.id, "suspended");
      await db.query("UPDATE momo_workspaces SET status='suspended' WHERE id=$1", [workspace.id]);
    });
    assert.equal(await activeBinding(fixture.pool, workspace.id), null);
    assert.equal(await resolveRuntimeBinding(fixture.pool, runtime.token), null);
    assert.equal((await check(fixture, workspace.id, recoveredGrant.grant)).status, 401);
    assert.equal((await fixture.request(fixtureHandoffStart(fixture, workspace.id).path)).status, 410);
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_workspace_members WHERE workspace_id=$1", [workspace.id])).rowCount, 1);
    await fixture.recordEvidence({ event: "scope_gap_outage_and_suspension_verified" });
  } finally { try { await runtime?.close(); } finally { try { await operator.close(); } finally { await fixture.close(); } } }
});


test("hosted handoff and invitation creation share account and tenant lock order", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  let operator: Awaited<ReturnType<typeof workspaceOperator>> | undefined;
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    const account = await fixture.login("lock-owner@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, account.cookie);
    operator = await workspaceOperator(fixture);
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    await transaction(fixture.pool, db => setWorkspaceMember(db, fixtureActor, workspace.id, account.userId, "member"));
    await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
    await runtime.markRunning();
    const flow = await requestFixtureHandoff(fixture, workspace.id);
    const invite = (email: string) => ({
      path: `/api/platform/v1/organizations/${workspace.organizationId}/invitations`,
      init: fixtureJson({ email, role: "member" }, { cookie: account.cookie }),
    });
    async function waitForBlocker(blocker: number, queryPart: string, signal: AbortSignal) {
      while (!signal.aborted) {
        const result = await fixture.pool.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND $1::integer = ANY(pg_blocking_pids(pid)) AND strpos(query, $2) > 0`, [blocker, queryPart]);
        if (result.rows[0]) return result.rows[0].pid;
        await delay(15);
      }
      assert.fail(`Expected a backend querying ${queryPart} to wait for backend ${blocker}`);
    }
    type Participant = { path: string; init: RequestInit; waitsAt: string };
    async function overlap(label: string, barrier: { sql: string; values: string[] }, first: Participant, second: Participant) {
      const db = await fixture.pool.connect();
      const requests: Promise<Response>[] = [];
      const signal = AbortSignal.timeout(10_000);
      function start({ path, init }: Participant) {
        const response = fixture.request(path, { ...init, signal });
        void response.catch(() => {});
        requests.push(response);
      }
      try {
        await db.query("BEGIN");
        const { pid } = (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0];
        assert.equal((await db.query(barrier.sql, barrier.values)).rowCount, 1);
        start(first);
        const firstPid = await waitForBlocker(pid, first.waitsAt, signal);
        start(second);
        await waitForBlocker(firstPid, second.waitsAt, signal);
      } finally {
        try { await db.query("ROLLBACK"); }
        finally { db.release(); await Promise.allSettled(requests); }
      }
      const responses = await Promise.all(requests);
      await fixture.recordEvidence({ event: "hosted_invitation_lock_overlap", label, observedWaits: 2, statuses: responses.map(response => response.status) });
      return responses;
    }

    const reviewFirstEmail = "lock-review-first@example.test";
    const [review, reviewInvite] = await overlap("review-first", {
      sql: "SELECT 1 FROM momo_memberships WHERE organization_id = $1 AND user_id = $2 FOR UPDATE",
      values: [workspace.organizationId, account.userId],
    }, {
      path: flow.endpoint, init: { headers: { cookie: account.cookie } }, waitsAt: "momo_memberships",
    }, { ...invite(reviewFirstEmail), waitsAt: "FOR" });
    assert.deepEqual([review.status, reviewInvite.status], [200, 201]);
    const { reviewProof } = await review.json() as HostedConnectReview;
    const complete = { path: `${flow.endpoint}/complete`, init: fixtureJson({ reviewProof }, { cookie: account.cookie }) };
    const organizationBarrier = {
      sql: "SELECT 1 FROM momo_organizations WHERE id = $1 FOR UPDATE", values: [workspace.organizationId],
    };
    const decisionSecondEmail = "lock-decision-second@example.test";
    const [decisionInvite, decision] = await overlap("invitation-before-decision", organizationBarrier,
      { ...invite(decisionSecondEmail), waitsAt: "momo_organizations" }, { ...complete, waitsAt: '"user"' });
    assert.deepEqual([decisionInvite.status, decision.status], [201, 200]);
    const code = new URL((await decision.json()).callback).searchParams.get("code")!;
    assert.equal((await fixture.request(complete.path, complete.init)).status, 410);
    assert.equal((await fixture.pool.query("SELECT 1 FROM momo_handoff_reviews WHERE request_id = $1", [flow.requestId])).rowCount, 0);
    const consumeSecondEmail = "lock-consume-second@example.test";
    const [consumeInvite, consumed] = await overlap("invitation-before-consume", organizationBarrier,
      { ...invite(consumeSecondEmail), waitsAt: "momo_organizations" }, {
        path: "/api/handoff/consume", init: fixtureJson({ workspace: workspace.id, code, verifier: flow.verifier }), waitsAt: '"user"',
      });
    assert.deepEqual([consumeInvite.status, consumed.status], [201, 200]);
    const identity = await consumed.json() as HandoffIdentity;
    assert.equal(identity.email, "lock-owner@example.test");
    assert.equal((await flow.consume(code)).status, 401);
    const checked = await check(fixture, workspace.id, identity.grant);
    assert.equal(checked.status, 200);
    assert.deepEqual(await checked.json(), identity);
    const invitations = (await fixture.pool.query(`SELECT email FROM momo_invitations
      WHERE organization_id = $1 AND invited_by = $2 AND status = 'pending' ORDER BY email`, [workspace.organizationId, account.userId])).rows;
    assert.deepEqual(invitations.map(row => row.email), [consumeSecondEmail, decisionSecondEmail, reviewFirstEmail]);
    await fixture.recordEvidence({ event: "hosted_invitation_lock_outcomes_verified", invitations: invitations.length, proofConsumed: true, codeReplayRejected: true, grantChecked: true });
  } finally { try { await runtime?.close(); } finally { try { await operator?.close(); } finally { await fixture.close(); } } }
});

test("approval and denial require the current explicit account, session and scope review", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    const email = "review-owner@example.test", otherEmail = "review-other@example.test";
    const account = await fixture.login(email);
    const other = await fixture.login(otherEmail);
    const workspace = await fixtureAccountWorkspace(fixture, account.cookie);
    await fixture.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [workspace.organizationId, other.userId]);
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    const role = (userId: string, next: "member" | "admin") => transaction(fixture.pool, db => setWorkspaceMember(db, fixtureActor, workspace.id, userId, next));
    await role(account.userId, "member");
    await role(other.userId, "member");
    await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
    await runtime.markRunning();
    const flow = await requestFixtureHandoff(fixture, workspace.id);
    const review = async (cookie: string) => {
      const result = await fixture.request(flow.endpoint, { headers: { cookie } });
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("cache-control"), "no-store");
      return result.json() as Promise<HostedConnectReview>;
    };
    const decide = (cookie: string, reviewProof: string, action = "complete") =>
      fixture.request(`${flow.endpoint}/${action}`, fixtureJson({ reviewProof }, { cookie }));
    const changed = async (response: Response) => {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).error.code, "hosted_review_changed");
    };
    const shown = await review(account.cookie);
    assert.equal(shown.role, "member");
    assert.equal(shown.email, email);
    assert.equal(shown.workspace.origin, runtime.origin);
    assert.equal(typeof shown.reviewProof, "string");
    assert.equal((await fixture.request(`${flow.endpoint}/complete`, fixtureJson({}, { cookie: account.cookie }))).status, 400);
    assert.equal((await fixture.request(`${flow.endpoint}/complete`, fixtureJson({ reviewProof: shown.reviewProof, role: "admin" }, { cookie: account.cookie }))).status, 400);
    await role(account.userId, "admin");
    await changed(await decide(account.cookie, shown.reviewProof));
    const promoted = await review(account.cookie);
    assert.equal(promoted.role, "admin");
    const replacement = await fixture.login(email);
    assert.equal(replacement.userId, account.userId);
    await changed(await decide(replacement.cookie, promoted.reviewProof));
    await changed(await decide(other.cookie, promoted.reviewProof));
    await changed(await decide(other.cookie, promoted.reviewProof, "deny"));
    const switched = await review(other.cookie);
    assert.equal(switched.email, otherEmail);
    assert.equal(switched.role, "member");
    const repeated = await review(other.cookie);
    assert.ok(repeated.reviewProof !== switched.reviewProof);
    await changed(await decide(other.cookie, switched.reviewProof));
    const persisted = (await fixture.pool.query(`SELECT proof_hash, extract(epoch FROM expires_at - reviewed_at)::int AS ttl
      FROM momo_handoff_reviews WHERE request_id = $1`, [flow.requestId])).rows;
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].proof_hash === hashWorkspaceSecret(repeated.reviewProof), true);
    assert.ok(persisted[0].ttl > 0 && persisted[0].ttl <= 120);
    await fixture.pool.query("UPDATE momo_handoff_reviews SET reviewed_at = clock_timestamp() - interval '2 seconds', expires_at = clock_timestamp() - interval '1 second' WHERE request_id = $1", [flow.requestId]);
    await changed(await decide(other.cookie, repeated.reviewProof));
    const beforeMembershipChange = await review(other.cookie);
    await fixture.pool.query("UPDATE momo_memberships SET authorization_version = nextval('momo_membership_authorization_version') WHERE organization_id = $1 AND user_id = $2", [workspace.organizationId, other.userId]);
    await changed(await decide(other.cookie, beforeMembershipChange.reviewProof));
    assert.equal((await fixture.pool.query("SELECT id FROM momo_handoff_codes WHERE request_id = $1", [flow.requestId])).rowCount, 0);
    const confirmed = await review(other.cookie);
    const completed = await decide(other.cookie, confirmed.reviewProof);
    assert.equal(completed.status, 200);
    const code = new URL((await completed.json()).callback).searchParams.get("code")!;
    const consumed = await flow.consume(code);
    assert.equal(consumed.status, 200);
    const identity = await consumed.json() as HandoffIdentity;
    assert.equal(identity.email, otherEmail);
    assert.equal(identity.role, "member");
    assert.equal((await fixture.pool.query("SELECT request_id FROM momo_handoff_reviews WHERE request_id = $1", [flow.requestId])).rowCount, 0);
    assert.equal((await decide(other.cookie, confirmed.reviewProof)).status, 410);
    await fixture.recordEvidence({ event: "review_scope_account_session_replacement_replay_and_ttl_verified" });
  } finally { try { await runtime?.close(); } finally { try { await operator.close(); } finally { await fixture.close(); } } }
});

async function seedAnonymousRequests(fixture: RuntimePlatformFixture, requestId: string, count: number, age: string, ttl: string, status = "pending", sameSource = false) {
  return (await fixture.pool.query<{ id: string }>(`INSERT INTO momo_handoff_requests(id,workspace_id,binding_id,binding_version,source_hash,state,challenge,status,created_at,expires_at)
    SELECT gen_random_uuid(), workspace_id,binding_id,binding_version,CASE WHEN $6 THEN source_hash ELSE repeat('a',64) END,state,challenge,$5,
      statement_timestamp() - $3::interval, statement_timestamp() - $3::interval + $4::interval
    FROM momo_handoff_requests CROSS JOIN generate_series(1,$2) WHERE id=$1 RETURNING id`, [requestId, count, age, ttl, status, sameSource])).rows.map(row => row.id);
}

test("anonymous request storage rejects at its ceiling and prunes only bounded safe candidates", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    const account = await fixture.login("prune@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, account.cookie);
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    await operator.run("member", workspace.id, "--user", account.userId, "--role", "member");
    await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
    await runtime.markRunning();
    const referenced = await requestFixtureHandoff(fixture, workspace.id);
    const code = await approve(fixture, referenced, account, runtime.origin);
    const consumed = await referenced.consume(code);
    assert.equal(consumed.status, 200);
    const { grant } = await consumed.json() as HandoffIdentity;
    const live = await requestFixtureHandoff(fixture, workspace.id);
    const retained = await seedAnonymousRequests(fixture, live.requestId, 3, "20 seconds", "1 second", "revoked", true);
    assert.equal(await pruneHostedConnectRequests(fixture.pool), 0);
    assert.equal((await fixture.request(fixtureHandoffStart(fixture, workspace.id).path)).status, 429);
    await fixture.pool.query(`UPDATE momo_handoff_requests SET created_at = statement_timestamp() - interval '21 minutes', expires_at = statement_timestamp() - interval '20 minutes' WHERE id = $1`, [referenced.requestId]);
    await fixture.pool.query(`UPDATE momo_handoff_requests SET created_at = statement_timestamp() - interval '2 minutes', expires_at = statement_timestamp() - interval '1 minute' WHERE id = ANY($1::uuid[])`, [retained]);
    const [locked] = await seedAnonymousRequests(fixture, live.requestId, 1, "8 hours", "1 minute");
    await seedAnonymousRequests(fixture, live.requestId, 19_995, "2 hours", "1 minute", "denied");
    assert.equal((await fixture.request(fixtureHandoffStart(fixture, workspace.id).path)).status, 429);
    await transaction(fixture.pool, async db => {
      await db.query("SELECT id FROM momo_handoff_requests WHERE id = $1 FOR UPDATE", [locked]);
      assert.equal(await pruneHostedConnectRequests(fixture.pool), 200);
      const preserved = (await db.query("SELECT id FROM momo_handoff_requests WHERE id = ANY($1::uuid[])", [[locked, live.requestId, referenced.requestId, ...retained]])).rowCount;
      assert.equal(preserved, 6);
    });
    assert.equal((await check(fixture, workspace.id, grant)).status, 200);
    const approved = await approve(fixture, live, account, runtime.origin);
    assert.equal((await live.consume(approved)).status, 200);
    await requestFixtureHandoff(fixture, workspace.id);
    const rowCount = await fixture.pool.query("SELECT count(*)::int AS count FROM momo_handoff_requests");
    assert.equal(rowCount.rows[0].count, 19_802);
    await fixture.recordEvidence({ event: "connect_retention_limits_and_exact_bounded_skip_locked_pruning_verified", pruned: 200, preserved: 6 });
  } finally { try { await runtime?.close(); } finally { try { await operator.close(); } finally { await fixture.close(); } } }
});

test("workspace revocation does not lock expired or already revoked requests", { timeout: 90_000 }, async () => {
  const fixture = await startRuntimePlatformFixture();
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    const account = await fixture.login("revoke-prune@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, account.cookie);
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
    await runtime.markRunning();
    const live = await requestFixtureHandoff(fixture, workspace.id);
    const expired = await seedAnonymousRequests(fixture, live.requestId, 200, "2 hours", "1 minute");
    const revoked = await seedAnonymousRequests(fixture, live.requestId, 100, "2 seconds", "1 minute", "revoked");
    await transaction(fixture.pool, async holding => {
      await holding.query("SELECT id FROM momo_handoff_requests WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [[...expired, ...revoked]]);
      await transaction(fixture.pool, async changing => {
        await changing.query("SET LOCAL lock_timeout = '500ms'");
        await revokeWorkspaceAccess(changing, workspace.id, "suspended");
      });
    });
    assert.equal((await fixture.pool.query("SELECT status FROM momo_handoff_requests WHERE id = $1", [live.requestId])).rows[0].status, "revoked");
    assert.equal((await fixture.request(fixtureHandoffStart(fixture, workspace.id).path)).status, 410);
    await fixture.recordEvidence({ event: "binding_revocation_ignores_locked_expired_or_revoked_requests", lockedUnchanged: expired.length + revoked.length });
  } finally { try { await runtime?.close(); } finally { try { await operator.close(); } finally { await fixture.close(); } } }
});
