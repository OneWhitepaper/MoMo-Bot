import {
  workspaceMemberDelete, workspaceMemberPatch, workspaceMemberUserId,
  type WorkspaceMemberMutationResponse, type WorkspaceMemberReceipt, type WorkspaceRole,
} from "@momo/platform-contracts";
import type { Pool, PoolClient } from "pg";
import type { PlatformConfig } from "./config.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import type { PlatformAccount } from "./oidc/session-access.ts";
import { setWorkspaceMember, workspaceAuthorityRole, workspaceUuidPattern } from "./workspace-access.ts";
import { workspaceConsoleMissing, workspaceForConsole } from "./workspace-console-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";
import { recheckPortalSession, requirePortalCookie, requirePortalMutationOrigin } from "./workspace-portal-links.ts";

const memberPath = /^\/api\/platform\/v1\/workspaces\/([^/]+)\/members\/([^/]+)$/u;
export const isWorkspaceMemberMutationPath = (path: string) => /^\/api\/platform\/v1\/workspaces\/[^/]+\/members(?:\/|$)/u.test(path);
const invalid = () => new PlatformError(400, "invalid_request", "请检查成员标识、角色版本和请求字段。");
const requestConflict = () => new PlatformError(409, "member_request_conflict", "此请求标识已用于其他成员操作。");

export function assertRawWorkspaceMemberTarget(target: string, url: URL, method: string): void {
  if (!["PATCH", "DELETE"].includes(method) || !isWorkspaceMemberMutationPath(target) && !isWorkspaceMemberMutationPath(url.pathname)) return;
  if (target !== url.pathname) throw invalid();
}

interface OperationRow {
  request_id: string;
  organization_id: string;
  workspace_id: string;
  user_id: string;
  actor_user_id: string;
  method: string;
  expected_role: WorkspaceRole | null;
  role: WorkspaceRole | null;
  recorded_at: Date;
}

function receipt(row: OperationRow): WorkspaceMemberReceipt {
  return { requestId: row.request_id, organizationId: row.organization_id, workspaceId: row.workspace_id,
    userId: row.user_id, actorUserId: row.actor_user_id, expectedRole: row.expected_role, role: row.role,
    changed: row.expected_role !== row.role, recordedAt: row.recorded_at.toISOString() };
}

async function protectLastAdmin(db: PoolClient, workspaceId: string, organizationId: string, userId: string): Promise<void> {
  const other = await db.query(`SELECT 1 FROM momo_workspace_members wm
    JOIN momo_memberships m ON m.organization_id=$2 AND m.user_id=wm.user_id
    WHERE wm.workspace_id=$1 AND wm.user_id<>$3 AND wm.role='admin' LIMIT 1`, [workspaceId, organizationId, userId]);
  if (!other.rowCount) throw new PlatformError(409, "last_workspace_admin", "请先指定另一位工作区管理员。");
}

export async function handleWorkspaceMemberRoute({ request, account, config, pool, jsonBody }: {
  request: Request; account: PlatformAccount; config: PlatformConfig; pool: Pool;
  jsonBody(request: Request): Promise<unknown>;
}): Promise<Response | undefined> {
  const url = new URL(request.url), { method } = request;
  if (!["PATCH", "DELETE"].includes(method) || !isWorkspaceMemberMutationPath(url.pathname)) return;
  const path = memberPath.exec(url.pathname);
  if (!path || !workspaceUuidPattern.test(path[1]) || !workspaceMemberUserId.test(path[2]) || url.href.includes("?") || url.hash) throw invalid();
  requirePortalCookie(request);
  requirePortalMutationOrigin(request, config);
  if (account.oidc) throw workspaceConsoleMissing();
  const parsed = (method === "PATCH" ? workspaceMemberPatch : workspaceMemberDelete).safeParse(await jsonBody(request));
  if (!parsed.success) throw invalid();
  const { requestId, expectedRole } = parsed.data;
  const role = method === "PATCH" ? workspaceMemberPatch.parse(parsed.data).role : null;
  const [, workspaceId, userId] = path;
  const lookup = (db: Pool | PoolClient) => workspaceForConsole(db, account.userId, { id: workspaceId }, "manage");
  const hint = await lookup(pool);
  const result = await transaction(pool, async (db): Promise<WorkspaceMemberMutationResponse> => {
    if (await lockWorkspaceAuthority(db, workspaceId, [account.userId, userId]) !== hint.organizationId) throw workspaceConsoleMissing();
    await recheckPortalSession(db, config, account);
    const { organizationId } = await lookup(db);
    const inserted = await db.query<OperationRow>(`INSERT INTO momo_workspace_member_operations
      (request_id,organization_id,workspace_id,user_id,actor_user_id,method,expected_role,role)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (request_id) DO NOTHING RETURNING *`,
    [requestId, organizationId, workspaceId, userId, account.userId, method, expectedRole, role]);
    if (!inserted.rowCount) {
      const prior = (await db.query<OperationRow>("SELECT * FROM momo_workspace_member_operations WHERE request_id=$1", [requestId])).rows[0];
      if (!prior || prior.organization_id !== organizationId || prior.workspace_id !== workspaceId || prior.user_id !== userId ||
        prior.actor_user_id !== account.userId || prior.method !== method || prior.expected_role !== expectedRole || prior.role !== role) throw requestConflict();
      return { status: "platform_grant_recorded", receipt: receipt(prior) };
    }
    const previous = (await workspaceAuthorityRole(db, userId, workspaceId))?.role ?? null;
    if (previous !== expectedRole) throw new PlatformError(409, "workspace_member_role_conflict", "成员角色已更新，请查看当前成员后重试。");
    if (previous === "admin" && role !== "admin") await protectLastAdmin(db, workspaceId, organizationId, userId);
    await setWorkspaceMember(db, { kind: "user", userId: account.userId }, workspaceId, userId, role);
    return { status: "platform_grant_recorded", receipt: receipt(inserted.rows[0]) };
  });
  return Response.json(result, { headers: { "cache-control": "private, no-store" } });
}
