import type { DatabaseClient } from "../authorization.ts";
import type { PlatformAuth } from "../auth.ts";
import { PlatformError } from "../errors.ts";
import { oidcProviderDigest, type OidcRepositoryConfig } from "./repository.ts";

export interface PlatformAccount {
  userId: string;
  sessionId: string;
  oidc: { organizationId: string } | null;
}

const unavailable = (status = 401) => new PlatformError(status, "oidc_session_unavailable", "登录会话已失效，请重新登录。");

export async function readOidcSessionScope(db: DatabaseClient, config: OidcRepositoryConfig, sessionId: string, userId: string): Promise<PlatformAccount["oidc"]> {
  try {
    const row = (await db.query<{
      oidcLinkId: string | null; oidcEpoch: number | null; live: boolean;
      organization_id: string | null; provider_id: string | null; issuer: string | null;
      link_epoch: number | null; approval_epoch: number | null; digest: string | null;
      enabled: boolean | null; member: boolean;
    }>(`SELECT s."oidcLinkId", s."oidcEpoch", s."expiresAt" > clock_timestamp() AND u."emailVerified" AS live,
      l.organization_id, l.provider_id, l.issuer, l.epoch AS link_epoch,
      a.epoch AS approval_epoch, a.digest, a.enabled, m.user_id IS NOT NULL AS member
      FROM "session" s JOIN "user" u ON u.id = s."userId"
      LEFT JOIN momo_oidc_links l ON l.id = s."oidcLinkId" AND l.user_id = s."userId"
      LEFT JOIN momo_oidc_approvals a ON a.provider_id = l.provider_id AND a.organization_id = l.organization_id AND a.issuer = l.issuer
      LEFT JOIN momo_memberships m ON m.organization_id = l.organization_id AND m.user_id = s."userId"
      WHERE s.id = $1 AND s."userId" = $2`, [sessionId, userId])).rows[0];
    if (!row?.live) throw unavailable();
    if (row.oidcLinkId === null && row.oidcEpoch === null) return null;
    const provider = row.organization_id ? config.oidc?.providers.get(row.organization_id) : undefined;
    if (!row.oidcLinkId || !row.oidcEpoch || !provider || provider.id !== row.provider_id || provider.organizationId !== row.organization_id ||
      provider.issuer !== row.issuer || !row.enabled || !row.member || row.link_epoch !== row.oidcEpoch ||
      row.approval_epoch !== row.oidcEpoch || row.digest !== oidcProviderDigest(config, provider)) throw unavailable();
    return { organizationId: provider.organizationId };
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw unavailable(503);
  }
}

export async function assertCurrentOidcSessionOrDelete(db: DatabaseClient, config: OidcRepositoryConfig, sessionId: string, userId: string): Promise<void> {
  try {
    if (!await readOidcSessionScope(db, config, sessionId, userId)) throw unavailable();
  } catch (error) {
    await db.query('DELETE FROM "session" WHERE id = $1 AND "userId" = $2', [sessionId, userId]);
    throw error;
  }
}

export async function readPlatformAccount(auth: PlatformAuth, db: DatabaseClient, config: OidcRepositoryConfig, request: Request, disableRefresh = false) {
  const result = await auth.api.getSession({ headers: request.headers, query: { disableCookieCache: true, disableRefresh }, returnHeaders: true });
  const session = result.response;
  if (!session?.user.emailVerified) return null;
  const oidc = await readOidcSessionScope(db, config, session.session.id, session.user.id);
  if (oidc && request.headers.has("authorization")) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
  const account: PlatformAccount = { userId: session.user.id, sessionId: session.session.id, oidc };
  return { account, session, headers: result.headers };
}

export function assertOidcRouteScope(request: Request, account: PlatformAccount): void {
  if (!account.oidc) return;
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "GET" && path === "/api/platform/v1/session" && !url.search) return;
  if (request.method === "GET" && path === "/api/platform/v1/workspaces" && url.searchParams.size === 1 && url.searchParams.get("organizationId") === account.oidc.organizationId) return;
  if ((request.method === "GET" && /^\/api\/platform\/v1\/hosted-connect\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(path)) ||
    (request.method === "POST" && /^\/api\/platform\/v1\/hosted-connect\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/complete$/u.test(path))) {
    if (!url.search) return;
  }
  throw new PlatformError(404, "not_found", "接口不存在。");
}
