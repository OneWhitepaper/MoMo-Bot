import type { PortalWorkspace } from "../../../packages/platform-contracts/src/workspace-portal.ts";
import type { DatabaseClient } from "./authorization.ts";
import { PlatformError } from "./errors.ts";
import { workspaceConsoleMissing, workspaceForConsole } from "./workspace-console-access.ts";

export async function isPlatformOperator(db: DatabaseClient, userId: string): Promise<boolean> {
  const result = await db.query(`SELECT o.user_id FROM momo_platform_operators o JOIN "user" u ON u.id=o.user_id
    WHERE o.user_id=$1 AND o.revoked_at IS NULL AND u."emailVerified" FOR SHARE OF o, u`, [userId]);
  return result.rowCount === 1;
}
export async function requirePlatformOperator(db: DatabaseClient, userId: string): Promise<void> {
  if (!await isPlatformOperator(db, userId)) throw new PlatformError(403, "operator_required", "此操作需要平台运营权限。");
}

export async function requireWorkspaceMembersReader(db: DatabaseClient, userId: string, workspaceId: string): Promise<PortalWorkspace> {
  const { id, organizationId, name, orgRole, workspaceRole, status } = await workspaceForConsole(db, userId, { id: workspaceId }, "settings-read");
  if (status === "retained" || orgRole === "member" && workspaceRole !== "admin") throw workspaceConsoleMissing();
  return { id, organizationId, name };
}
