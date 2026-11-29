import type { OrganizationRole, WorkspaceRole, WorkspaceStatus } from "@momo/platform-contracts";
import type { DatabaseClient } from "./authorization.ts";
import { PlatformError } from "./errors.ts";
import { workspaceRoleFor } from "./workspace-access.ts";

interface WorkspaceConsoleScope {
  id: string;
  organizationId: string;
  slug: string;
  name: string;
  status: WorkspaceStatus;
  orgRole: OrganizationRole;
  workspaceRole: WorkspaceRole | null;
}

type WorkspaceKey = { id: string } | { slug: string };
type SettingsAccess = "settings-read" | "manage";

export const workspaceConsoleMissing = () => new PlatformError(404, "workspace_not_found", "工作区不存在或不可访问。");

export async function workspaceForConsole(db: DatabaseClient, userId: string, key: WorkspaceKey,
  access: SettingsAccess, scopedOrganization?: string): Promise<WorkspaceConsoleScope> {
  const lookup = "id" in key ? "w.id = $2::uuid" : "w.slug = $2::text";
  const { rows: [row] } = await db.query<Omit<WorkspaceConsoleScope, "workspaceRole">>(`SELECT w.id, w.organization_id AS "organizationId",
    w.slug, w.name, w.status, m.role AS "orgRole"
    FROM momo_workspaces w JOIN momo_memberships m ON m.organization_id = w.organization_id AND m.user_id = $1
    WHERE ${lookup} AND ($3::uuid IS NULL OR w.organization_id = $3) AND w.status <> 'deleted'`,
  [userId, "id" in key ? key.id : key.slug, scopedOrganization ?? null]);
  if (!row) throw workspaceConsoleMissing();
  const workspaceRole = row.orgRole === "member" ? await workspaceRoleFor(db, userId, row.id) : null;
  if (row.orgRole === "member") {
    if (!workspaceRole) throw workspaceConsoleMissing();
    if (access === "manage") throw new PlatformError(403, "permission_denied", "此操作需要组织管理员权限。");
  }
  return { ...row, workspaceRole };
}
