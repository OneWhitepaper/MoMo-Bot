import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { CheckHandoff, ConsumeHandoff, HandoffIdentity, HostedConnectReview, WorkspaceRole } from "@momo/platform-contracts";
import type { DatabaseClient } from "./authorization.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { activeBinding, activeWorkspaceFeatures, databaseTime, hashWorkspaceSecret, workspaceAuthorityRole } from "./workspace-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";

interface AccountIdentity { userId: string; accountSessionId: string }
interface ConsoleGrantTarget extends AccountIdentity { workspaceId: string; bindingId: string }
type ConsoleGrant = { kind: "live"; grantDigest: string } | { kind: "none" } | { kind: "denied" };
interface HandoffRequest {
  id: string;
  workspace_id: string;
  binding_id: string;
  binding_version: number;
  status: string;
  state: string;
  challenge: string;
  expires_at: Date;
}
interface IssuedIdentity {
  id: string;
  binding_id: string;
  binding_version: number;
  user_id: string;
  account_session_id: string;
  member_version: number;
  role: WorkspaceRole;
  expires_at: Date;
  authority_expires_at: Date;
  revoked_at: Date | null;
}
const unavailable = () => new PlatformError(410, "hosted_connect_unavailable", "连接请求已过期或不可用。请从工作区重新发起连接。");
const accessDenied = () => new PlatformError(403, "hosted_access_denied", "此账号没有工作区访问权限。");
const invalidCredential = () => new PlatformError(401, "invalid_handoff", "工作区凭据无效或已过期。");
const reviewChanged = () => new PlatformError(409, "hosted_review_changed", "账号或连接权限已变更，请重新核对后确认。");
const sessionRequired = () => new PlatformError(401, "sign_in_required", "请先验证邮箱并登录。");
const secondsAfter = (date: Date, seconds: number) => new Date(date.getTime() + seconds * 1000);
const earliest = (...dates: Date[]) => new Date(Math.min(...dates.map(date => date.getTime())));
const randomSecret = () => randomBytes(32).toString("base64url");
const hasScope = (issued: WorkspaceRole, live: WorkspaceRole) => issued === "member" || live === "admin";
const issuedRoleVersion = (role: WorkspaceRole, live: { member_version: number; authorization_version: number }) => role === "admin" ? live.authorization_version : live.member_version;

async function lockVerifiedAccountSession(db: PoolClient, { userId, accountSessionId }: AccountIdentity) {
  const user = (await db.query<{ email: string }>('SELECT email FROM "user" WHERE id = $1 AND "emailVerified" FOR SHARE', [userId])).rows[0];
  if (!user) return null;
  const session = (await db.query<{ expiry: Date }>('SELECT "expiresAt" AS expiry FROM "session" WHERE id = $1 AND "userId" = $2 FOR SHARE', [accountSessionId, userId])).rows[0];
  return session ? { email: user.email, expiry: session.expiry } : null;
}

export async function startHostedConnect(pool: Pool, sourceKey: string, source: string, input: { workspace: string; state: string; challenge: string }): Promise<string> {
  return transaction(pool, async db => {
    if (!(await lockWorkspaceAuthority(db, input.workspace))) throw unavailable();
    const binding = await activeBinding(db, input.workspace);
    if (!binding || binding.status !== "running") throw unavailable();
    await db.query("SELECT pg_advisory_xact_lock(1949031024)");
    const now = await databaseTime(db);
    const authority = (await activeWorkspaceFeatures(db, input.workspace, now)).get("hostedAccess");
    if (!authority) throw unavailable();
    const sourceHash = createHmac("sha256", sourceKey).update(`hosted-connect-source\0${source}`).digest("hex");
    const count = (await db.query<{ recent: number; active: number; total: number; unreferenced: number }>(`SELECT
      (SELECT count(*)::integer FROM momo_handoff_requests WHERE source_hash = $1 AND created_at > $2) AS recent,
      (SELECT count(*)::integer FROM momo_handoff_requests WHERE source_hash = $1 AND status = 'pending' AND expires_at > $3) AS active,
      (SELECT count(*)::integer FROM momo_handoff_requests WHERE status = 'pending' AND expires_at > $3) AS total,
      (SELECT count(*)::integer FROM momo_handoff_requests WHERE code_id IS NULL) AS unreferenced`, [sourceHash, secondsAfter(now, -60), now])).rows[0];
    if (count.recent >= 5 || count.active >= 10 || count.total >= 10_000 || count.unreferenced >= 20_000) throw new PlatformError(429, "hosted_connect_limit", "连接请求过多，请稍后再试。");
    const id = randomUUID();
    await db.query(`INSERT INTO momo_handoff_requests(id, workspace_id, binding_id, binding_version, source_hash, state, challenge, created_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, input.workspace, binding.id, binding.authorization_version, sourceHash, input.state, input.challenge, now, earliest(authority, secondsAfter(now, 600))]);
    return id;
  });
}

export async function pruneHostedConnectRequests(pool: Pool): Promise<number> {
  return transaction(pool, async db => {
    await db.query("SET LOCAL lock_timeout = '500ms'");
    await db.query("SET LOCAL statement_timeout = '3s'");
    const deleted = await db.query(`WITH expired AS (
      SELECT id FROM momo_handoff_requests WHERE code_id IS NULL AND expires_at <= statement_timestamp() - interval '15 minutes'
      ORDER BY expires_at, id LIMIT 200 FOR UPDATE SKIP LOCKED
    ) DELETE FROM momo_handoff_requests r USING expired WHERE r.id = expired.id`);
    return deleted.rowCount ?? 0;
  });
}

export function startHostedConnectCleanup(pool: Pool): () => void {
  let working = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (working) return;
    working = true;
    void pruneHostedConnectRequests(pool).catch(() => {
      if (!stopped) process.stderr.write("Platform hosted connect cleanup interrupted.\n");
    }).finally(() => { working = false; });
  }, 15_000).unref();
  return () => { stopped = true; clearInterval(timer); };
}

async function reviewContext(db: PoolClient, requestId: string, account: AccountIdentity, isDecision: boolean) {
  const hint = (await db.query<{ workspace_id: string }>("SELECT workspace_id FROM momo_handoff_requests WHERE id = $1", [requestId])).rows[0];
  if (!hint) throw unavailable();
  const session = await lockVerifiedAccountSession(db, account);
  if (!(await lockWorkspaceAuthority(db, hint.workspace_id, [account.userId]))) throw unavailable();
  const request = (await db.query<HandoffRequest>(`SELECT * FROM momo_handoff_requests
    WHERE id = $1 AND workspace_id = $2 AND status = 'pending' AND expires_at > statement_timestamp() FOR UPDATE`, [requestId, hint.workspace_id])).rows[0];
  const now = await databaseTime(db);
  if (!request || request.expires_at <= now) throw unavailable();
  if (!session || session.expiry <= now) throw isDecision ? reviewChanged() : sessionRequired();
  const binding = await activeBinding(db, request.workspace_id);
  if (!binding || binding.id !== request.binding_id || binding.authorization_version !== request.binding_version || binding.status !== "running") throw unavailable();
  const role = await workspaceAuthorityRole(db, account.userId, request.workspace_id);
  if (!role) throw isDecision ? reviewChanged() : accessDenied();
  const authority = (await activeWorkspaceFeatures(db, request.workspace_id, now)).get("hostedAccess");
  if (!authority) throw unavailable();
  return { request, binding, role, session, authority, now };
}

export async function reviewHostedConnect(pool: Pool, requestId: string, account: AccountIdentity): Promise<HostedConnectReview> {
  return transaction(pool, async db => {
    const { request, binding, role, session, authority, now } = await reviewContext(db, requestId, account, false);
    const reviewProof = randomSecret();
    await db.query(`INSERT INTO momo_handoff_reviews(request_id, proof_hash, user_id, account_session_id, email, binding_id, binding_version,
      origin, role, workspace_member_version, workspace_authorization_version, organization_authorization_version, reviewed_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      ON CONFLICT (request_id) DO UPDATE SET proof_hash = EXCLUDED.proof_hash, user_id = EXCLUDED.user_id,
      account_session_id = EXCLUDED.account_session_id, email = EXCLUDED.email, binding_id = EXCLUDED.binding_id,
      binding_version = EXCLUDED.binding_version, origin = EXCLUDED.origin, role = EXCLUDED.role,
      workspace_member_version = EXCLUDED.workspace_member_version, workspace_authorization_version = EXCLUDED.workspace_authorization_version,
      organization_authorization_version = EXCLUDED.organization_authorization_version, reviewed_at = EXCLUDED.reviewed_at, expires_at = EXCLUDED.expires_at`,
      [requestId, hashWorkspaceSecret(reviewProof), account.userId, account.accountSessionId, session.email, binding.id, binding.authorization_version,
        binding.origin, role.role, role.member_version, role.authorization_version, role.organization_version, now,
        earliest(secondsAfter(now, 120), request.expires_at, session.expiry, authority)]);
    return { workspace: { name: binding.name, origin: binding.origin }, role: role.role, email: session.email, reviewProof };
  });
}

export async function decideHostedConnect(pool: Pool, requestId: string, account: AccountIdentity, reviewProof: string, approve: boolean): Promise<{ callback: string } | { ok: true }> {
  return transaction(pool, async db => {
    const { request, binding, role, session, authority, now } = await reviewContext(db, requestId, account, true);
    const matched = await db.query(`DELETE FROM momo_handoff_reviews WHERE request_id = $1 AND proof_hash = $2 AND user_id = $3
      AND account_session_id = $4 AND email = $5 AND binding_id = $6 AND binding_version = $7 AND origin = $8 AND role = $9
      AND workspace_member_version = $10 AND workspace_authorization_version = $11 AND organization_authorization_version = $12 AND expires_at > $13`,
      [requestId, hashWorkspaceSecret(reviewProof), account.userId, account.accountSessionId, session.email, binding.id, binding.authorization_version,
        binding.origin, role.role, role.member_version, role.authorization_version, role.organization_version, now]);
    if (matched.rowCount !== 1) throw reviewChanged();
    if (!approve) {
      await db.query("UPDATE momo_handoff_requests SET status = 'denied', user_id = $2, account_session_id = $3 WHERE id = $1", [requestId, account.userId, account.accountSessionId]);
      return { ok: true };
    }
    const expiresAt = earliest(secondsAfter(now, 60), request.expires_at, session.expiry, authority);
    const code = randomSecret();
    const codeId = randomUUID();
    await db.query(`UPDATE momo_handoff_requests SET status = 'approved', user_id = $2, account_session_id = $3, member_version = $4, role = $5, code_id = $6
      WHERE id = $1`, [request.id, account.userId, account.accountSessionId, issuedRoleVersion(role.role, role), role.role, codeId]);
    await db.query(`INSERT INTO momo_handoff_codes(id, request_id, workspace_id, binding_id, binding_version, user_id, account_session_id, member_version,
      role, token_hash, issued_at, expires_at, authority_expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [codeId, request.id, request.workspace_id, binding.id, binding.authorization_version, account.userId, account.accountSessionId, issuedRoleVersion(role.role, role),
        role.role, hashWorkspaceSecret(code), now, expiresAt, authority]);
    const callback = new URL("/api/auth/hosted/callback", binding.origin);
    callback.searchParams.set("state", request.state);
    callback.searchParams.set("code", code);
    return { callback: callback.href };
  });
}

async function currentIssuedScope(db: PoolClient, workspaceId: string, issued: IssuedIdentity, now: Date) {
  if (issued.revoked_at || issued.expires_at <= now || issued.authority_expires_at <= now) return null;
  const binding = await activeBinding(db, workspaceId);
  if (!binding || binding.status !== "running" || binding.id !== issued.binding_id || binding.authorization_version !== issued.binding_version) return null;
  const member = await workspaceAuthorityRole(db, issued.user_id, workspaceId);
  if (!member || issued.member_version !== issuedRoleVersion(issued.role, member) || !hasScope(issued.role, member.role)) return null;
  return (await activeWorkspaceFeatures(db, workspaceId, now)).get("hostedAccess") ?? null;
}

export async function consumeHostedHandoff(pool: Pool, input: ConsumeHandoff): Promise<HandoffIdentity> {
  return transaction(pool, async db => {
    const digest = hashWorkspaceSecret(input.code);
    const hint = (await db.query<{ user_id: string; account_session_id: string; request_id: string }>(
      "SELECT user_id, account_session_id, request_id FROM momo_handoff_codes WHERE token_hash = $1 AND workspace_id = $2", [digest, input.workspace])).rows[0];
    if (!hint) throw invalidCredential();
    const session = await lockVerifiedAccountSession(db, { userId: hint.user_id, accountSessionId: hint.account_session_id });
    if (!session || !(await lockWorkspaceAuthority(db, input.workspace, [hint.user_id]))) throw invalidCredential();
    const approval = (await db.query<HandoffRequest & { user_id: string | null; account_session_id: string | null; member_version: number | null; role: WorkspaceRole | null }>(
      "SELECT * FROM momo_handoff_requests WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [hint.request_id, input.workspace])).rows[0];
    const code = (await db.query<IssuedIdentity & { request_id: string; consumed_at: Date | null }>(`SELECT * FROM momo_handoff_codes
      WHERE token_hash = $1 AND workspace_id = $2 FOR UPDATE`, [digest, input.workspace])).rows[0];
    const now = await databaseTime(db);
    if (!code || code.request_id !== hint.request_id || code.user_id !== hint.user_id || code.account_session_id !== hint.account_session_id ||
      code.consumed_at || session.expiry <= now || !approval || approval.status !== "approved" || approval.expires_at <= now ||
      approval.binding_id !== code.binding_id || approval.binding_version !== code.binding_version ||
      approval.user_id !== code.user_id || approval.account_session_id !== code.account_session_id || approval.role !== code.role || approval.member_version !== code.member_version) throw invalidCredential();
    const challenge = createHash("sha256").update(input.verifier).digest("base64url");
    if (!timingSafeEqual(Buffer.from(challenge), Buffer.from(approval.challenge))) throw invalidCredential();
    const live = await currentIssuedScope(db, input.workspace, code, now);
    if (!live) throw invalidCredential();
    const authority = earliest(live, code.authority_expires_at);
    const grant = randomSecret();
    await db.query("UPDATE momo_handoff_codes SET consumed_at = $2 WHERE id = $1", [code.id, now]);
    await db.query(`INSERT INTO momo_workspace_grants(id, code_id, workspace_id, binding_id, binding_version, user_id, account_session_id, member_version,
      role, token_hash, issued_at, expires_at, authority_expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [randomUUID(), code.id, input.workspace, code.binding_id, code.binding_version, code.user_id, code.account_session_id, code.member_version,
        code.role, hashWorkspaceSecret(grant), now, earliest(secondsAfter(now, 2_592_000), authority), authority]);
    return { contractVersion: 1, email: session.email, role: code.role, grant };
  });
}

export async function checkHostedHandoff(pool: Pool, input: CheckHandoff): Promise<HandoffIdentity> {
  return transaction(pool, async db => {
    const digest = hashWorkspaceSecret(input.grant);
    const hint = (await db.query<{ user_id: string }>("SELECT user_id FROM momo_workspace_grants WHERE token_hash = $1 AND workspace_id = $2",
      [digest, input.workspace])).rows[0];
    if (!hint || !(await lockWorkspaceAuthority(db, input.workspace, [hint.user_id]))) throw invalidCredential();
    const grant = (await db.query<IssuedIdentity & { email: string }>(`SELECT g.*, u.email FROM momo_workspace_grants g JOIN "user" u ON u.id = g.user_id
      WHERE g.token_hash = $1 AND g.workspace_id = $2 AND u."emailVerified" FOR UPDATE OF g`, [digest, input.workspace])).rows[0];
    if (!grant || !(await currentIssuedScope(db, input.workspace, grant, await databaseTime(db)))) throw invalidCredential();
    return { contractVersion: 1, email: grant.email, role: grant.role, grant: input.grant };
  });
}

async function consoleGrant(db: DatabaseClient, { workspaceId, bindingId, userId, accountSessionId }: ConsoleGrantTarget, digest?: string): Promise<ConsoleGrant> {
  const result = (await db.query<{ authorized: boolean; usable: string | null; blocked: boolean }>(`WITH authority AS (
      SELECT b.authorization_version AS binding_version, wm.authorization_version AS admin_version, wm.member_version, wm.role
      FROM momo_workspaces w JOIN momo_runtime_bindings b ON b.workspace_id = w.id AND b.revoked_at IS NULL
      JOIN momo_workspace_members wm ON wm.workspace_id = w.id AND wm.user_id = $3
      JOIN momo_memberships m ON m.organization_id = w.organization_id AND m.user_id = wm.user_id
      JOIN "user" u ON u.id = wm.user_id AND u."emailVerified"
      JOIN "session" s ON s.id = $4 AND s."userId" = u.id AND s."expiresAt" > statement_timestamp()
      WHERE w.id = $1 AND w.status = 'running' AND b.id = $2 AND EXISTS (
        SELECT 1 FROM momo_product_entitlements e WHERE e.workspace_id = w.id AND e.feature = 'hostedAccess'
          AND e.revoked_at IS NULL AND e.expires_at > statement_timestamp())
    ), matching AS (
      SELECT g.*, g.revoked_at IS NOT NULL OR g.binding_version <> a.binding_version OR g.member_version <> CASE WHEN g.role = 'admin' THEN a.admin_version ELSE a.member_version END
        OR (g.role = 'admin' AND a.role <> 'admin') AS blocked
      FROM momo_workspace_grants g CROSS JOIN authority a
      WHERE g.workspace_id = $1 AND g.binding_id = $2 AND g.user_id = $3 AND g.account_session_id = $4
        AND ($5::text IS NULL OR g.token_hash = $5)
    ) SELECT EXISTS (SELECT 1 FROM authority) AS authorized,
      (SELECT token_hash FROM matching WHERE NOT blocked AND LEAST(expires_at, authority_expires_at) > statement_timestamp()
        ORDER BY issued_at DESC, id DESC LIMIT 1) AS usable,
      EXISTS (SELECT 1 FROM matching WHERE blocked) AS blocked`, [workspaceId, bindingId, userId, accountSessionId, digest ?? null])).rows[0];
  if (!result.authorized) return { kind: "denied" };
  if (result.usable !== null) return { kind: "live", grantDigest: result.usable };
  return { kind: result.blocked ? "denied" : "none" };
}

export async function findLiveConsoleGrant(db: DatabaseClient, target: ConsoleGrantTarget): Promise<ConsoleGrant> {
  return consoleGrant(db, target);
}

export async function verifyLiveConsoleGrant(db: DatabaseClient, input: ConsoleGrantTarget & { grantDigest: string }): Promise<boolean> {
  return /^[0-9a-f]{64}$/.test(input.grantDigest) && (await consoleGrant(db, input, input.grantDigest)).kind === "live";
}
