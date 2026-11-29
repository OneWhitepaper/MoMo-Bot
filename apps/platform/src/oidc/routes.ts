import { oidcApprovalInput } from "@momo/platform-contracts";
import type { Pool } from "pg";
import { z } from "zod";
import { organizationFor } from "../authorization.ts";
import type { PlatformConfig } from "../config.ts";
import { PlatformError } from "../errors.ts";
import type { createOidcClient } from "./client.ts";
import { changeOidcApproval, effectiveProvider, oidcDenied, oidcProviderDigest, readOidcProviderStatus, unlinkOidcIdentity } from "./repository.ts";
import type { PlatformAccount } from "./session-access.ts";

type Dependencies = {
  pool: Pool;
  config: PlatformConfig;
  client?: ReturnType<typeof createOidcClient>;
  jsonBody: (request: Request) => Promise<unknown>;
};

async function requireOtp(pool: Pool, account: PlatformAccount, fresh: boolean): Promise<void> {
  const proof = await pool.query(`SELECT s.id FROM "session" s JOIN "user" u ON u.id = s."userId"
    WHERE s.id = $1 AND s."userId" = $2 AND u."emailVerified"
    AND s."oidcLinkId" IS NULL AND s."oidcEpoch" IS NULL
    AND s."expiresAt" > clock_timestamp() AND s."createdAt" <= clock_timestamp()
    AND (NOT $3::boolean OR s."createdAt" >= clock_timestamp() - interval '300 seconds')`,
  [account.sessionId, account.userId, fresh]);
  if (!proof.rowCount) throw oidcDenied();
}

export async function handleOidcOrganizationRoute(request: Request, account: PlatformAccount, deps: Dependencies): Promise<Response | null> {
  const url = new URL(request.url);
  const match = /^\/api\/platform\/v1\/organizations\/([^/]+)\/oidc(\/self)?$/u.exec(url.pathname);
  if (!match) return null;
  if (request.headers.has("authorization") || !request.headers.has("cookie")) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
  if (account.oidc) throw oidcDenied();
  const { pool, config, client, jsonBody } = deps;
  const organizationId = z.uuid().parse(match[1]);
  const self = Boolean(match[2]);
  if (!(self ? ["GET", "DELETE"] : ["GET", "PUT"]).includes(request.method)) {
    throw new PlatformError(404, "not_found", "接口不存在。");
  }
  const organization = await organizationFor(pool, account.userId, organizationId);
  if (!self && organization.role !== "owner") throw new PlatformError(403, "owner_required", "此操作需要组织所有者权限。");
  const fresh = !self || request.method === "DELETE";
  await requireOtp(pool, account, fresh);
  if (["PUT", "DELETE"].includes(request.method) && request.headers.get("origin") !== (config.oidc?.consoleOrigin ?? config.consoleOrigin ?? config.origin)) {
    throw new PlatformError(403, "origin_not_allowed", "此来源不能访问平台。");
  }
  if (self) {
    if (request.method === "DELETE") {
      await unlinkOidcIdentity(pool, organizationId, account.userId);
      return new Response(null, { status: 204 });
    }
    const active = await effectiveProvider(pool, config, organizationId);
    const link = active && await pool.query(`SELECT 1 FROM momo_oidc_links
      WHERE organization_id = $1 AND user_id = $2 AND provider_id = $3 AND issuer = $4 AND epoch = $5`,
    [organizationId, account.userId, active.provider.id, active.provider.issuer, active.epoch]);
    return Response.json({ configured: active !== null, linked: Boolean(link?.rowCount) });
  }
  if (request.method === "GET") return Response.json(await readOidcProviderStatus(pool, config, organizationId));
  const { enabled } = oidcApprovalInput.parse(await jsonBody(request));
  const provider = config.oidc?.providers.get(organizationId);
  if (enabled) {
    if (!provider || !client) throw oidcDenied();
    await client.validate(provider);
    await requireOtp(pool, account, true);
  }
  return Response.json(await changeOidcApproval(pool, {
    organizationId,
    ownerId: account.userId,
    enabled,
    ...(provider ? { expectedDigest: oidcProviderDigest(config, provider) } : {}),
  }, config));
}
