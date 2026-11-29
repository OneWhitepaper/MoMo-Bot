import type { Pool, PoolClient } from "pg";
import {
  isWorkspacePortalPath, parsePortalLink, portalLinkSearch, workspacePortalUuid, workspaceSlackBot, type PortalLink,
  type PeopleDestination, type PortalWorkspace, type WorkspaceMembersView,
} from "../../../packages/platform-contracts/src/workspace-portal.ts";
import type { PlatformConfig } from "./config.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { requireWorkspaceMembersReader } from "./fleet-authorization.ts";
import { readOidcSessionScope, type PlatformAccount } from "./oidc/session-access.ts";
import { workspaceConsoleMissing, workspaceForConsole } from "./workspace-console-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";

export const portalApiBase = "/api/platform/v1";
export const portalHeaders = { "cache-control": "private, no-store", "referrer-policy": "no-referrer" };
const membersPath = /^\/api\/platform\/v1\/workspaces\/([^/]+)\/members$/u;
const portalApiPath = /^\/api\/platform\/v1\/portal\/(people|slack)$/u;
const publicPortalPath = /^\/(people|slack)$/u;
const memberAfter = /^[A-Za-z0-9_-]{1,256}$/u;
export const invalidPortalInput = () => new PlatformError(400, "invalid_request", "请检查工作区链接和请求字段。");

function linkFor(path: RegExp, url: URL): PortalLink | undefined {
  const match = path.exec(url.pathname);
  if (!match) return;
  const link = parsePortalLink(match[1] === "people" ? "people" : "slack", url.search);
  if (!link) throw invalidPortalInput();
  return link;
}

export function portalRequestPath(path: string): boolean {
  return publicPortalPath.test(path) || isWorkspacePortalPath(path);
}

export function assertRawPortalTarget(target: string, url: URL): void {
  if (portalRequestPath(url.pathname) && (target.includes("#") || target.split("?", 1)[0] !== url.pathname)) throw invalidPortalInput();
}

export function portalCompatibilityRedirect(request: Request, config: PlatformConfig): Response | undefined {
  if (request.method !== "GET") return;
  const link = linkFor(publicPortalPath, new URL(request.url));
  if (!link) return;
  assertPortalRead(request);
  const consoleOrigin = config.consoleOrigin;
  if (!consoleOrigin || consoleOrigin === config.origin) return;
  const location = new URL(`/${link.page}${portalLinkSearch(link)}`, consoleOrigin);
  return new Response(null, { status: 302, headers: { ...portalHeaders, location: location.href } });
}

export function preflightPortalRead(request: Request): void {
  const url = new URL(request.url);
  if (request.method !== "GET" || !linkFor(portalApiPath, url)) return;
  assertPortalRead(request);
}

export function requirePortalCookie(request: Request): void {
  if (request.headers.has("authorization") || !request.headers.has("cookie")) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
}

export function assertPortalRead(request: Request): void {
  if (request.headers.has("transfer-encoding") || ![null, "0"].includes(request.headers.get("content-length"))) throw invalidPortalInput();
}

export function requirePortalMutationOrigin(request: Request, config: PlatformConfig): void {
  const origin = request.headers.get("origin");
  if (!origin || ![config.origin, config.consoleOrigin].includes(origin)) throw new PlatformError(403, "origin_required", "此操作需要控制台请求来源。");
}

export function portalSlackRoute(url: URL): { botId: string; scope: { id: string } | { slug: string }; action: "view" | "setup-request" | "continue" } | undefined {
  const link = linkFor(portalApiPath, url);
  if (link?.page === "slack") return { botId: link.bot, scope: { slug: link.workspace }, action: "view" };
  const found = /^\/api\/platform\/v1\/workspaces\/([^/]+)\/slack\/([^/]+)(?:\/(setup-request|continue))?$/u.exec(url.pathname);
  if (!found) return;
  const [, id, botId, action] = found;
  if (!workspacePortalUuid.test(id) || !workspaceSlackBot.test(botId) || url.search) throw invalidPortalInput();
  return { botId, scope: { id }, action: action === "setup-request" || action === "continue" ? action : "view" };
}

export async function recheckPortalSession(db: PoolClient, config: PlatformConfig, account: PlatformAccount): Promise<void> {
  const session = await db.query('SELECT id FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp() FOR SHARE', [account.sessionId, account.userId]);
  if (!session.rowCount) throw workspaceConsoleMissing();
  const scope = await readOidcSessionScope(db, config, account.sessionId, account.userId);
  if (scope || account.oidc) throw workspaceConsoleMissing();
}

async function membersFor(db: PoolClient, input: { account: PlatformAccount; config: PlatformConfig; workspaceId: string; organizationId: string }): Promise<PortalWorkspace> {
  const { workspaceId, organizationId, account, config } = input;
  if (await lockWorkspaceAuthority(db, workspaceId, [account.userId]) !== organizationId) throw workspaceConsoleMissing();
  await recheckPortalSession(db, config, account);
  return await requireWorkspaceMembersReader(db, account.userId, workspaceId);
}

export async function handleWorkspacePeopleRoute({ request, account, config, pool }: {
  request: Request; account: PlatformAccount; config: PlatformConfig; pool: Pool;
}): Promise<Response | undefined> {
  if (request.method !== "GET") return;
  const url = new URL(request.url), link = linkFor(portalApiPath, url), members = membersPath.exec(url.pathname);
  if (link?.page !== "people" && !members) return;
  requirePortalCookie(request);
  assertPortalRead(request);
  if (account.oidc) throw workspaceConsoleMissing();
  const after = url.searchParams.get("after");
  if (members && (!workspacePortalUuid.test(members[1]) || url.searchParams.size !== (after === null ? 0 : 1) || after !== null && !memberAfter.test(after))) throw invalidPortalInput();
  const key = link?.page === "people" ? { slug: link.workspace } : { id: members![1] };
  const hint = await workspaceForConsole(pool, account.userId, key, "settings-read");
  const result = await transaction(pool, async (db): Promise<PeopleDestination | WorkspaceMembersView> => {
    const workspace = await membersFor(db, { account, config, workspaceId: hint.id, organizationId: hint.organizationId });
    if (!members) return { workspaceId: workspace.id, organizationId: workspace.organizationId };
    const { rows } = await db.query<WorkspaceMembersView["members"][number]>(`SELECT wm.user_id AS "userId", u.name, u.email, wm.role
      FROM momo_workspace_members wm JOIN "user" u ON u.id=wm.user_id
      JOIN momo_memberships m ON m.organization_id=$2 AND m.user_id=wm.user_id
      WHERE wm.workspace_id=$1 AND ($3::text IS NULL OR wm.user_id>$3) ORDER BY wm.user_id LIMIT 51`, [workspace.id, workspace.organizationId, after]);
    const page = rows.slice(0, 50);
    return { workspace, members: page, nextAfter: rows.length > page.length ? page.at(-1)!.userId : null };
  });
  return Response.json(result, { headers: portalHeaders });
}
