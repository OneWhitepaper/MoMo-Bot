import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { WorkspaceStatus, WorkspaceSummary } from "@momo/platform-contracts";
import { organizationFor, recordAudit } from "./authorization.ts";
import { lockOrganizationMembers, lockOrganizations } from "./workspace-locks.ts";
import { transaction } from "./database.ts";
import { databaseConflict, PlatformError } from "./errors.ts";

interface WorkspaceRow {
  id: string;
  organization_id: string;
  name: string;
  slug: string;
  status: WorkspaceStatus;
  created_at: Date;
}

const summary = (row: WorkspaceRow): WorkspaceSummary => ({ id: row.id, organizationId: row.organization_id, name: row.name, slug: row.slug, status: row.status, createdAt: row.created_at.toISOString() });

export async function listWorkspaces(pool: Pool, userId: string, organizationId: string, scopedDirectory = false): Promise<WorkspaceSummary[]> {
  await organizationFor(pool, userId, organizationId);
  const result = await pool.query<WorkspaceRow>(`SELECT w.id, w.organization_id, w.name, w.slug, w.status, w.created_at
    FROM momo_workspaces w JOIN momo_memberships m ON m.organization_id = w.organization_id AND m.user_id = $2
    WHERE w.organization_id = $1 AND w.status <> 'deleted' AND ($3::boolean OR m.role <> 'member' OR EXISTS (
      SELECT 1 FROM momo_workspace_members wm WHERE wm.workspace_id = w.id AND wm.user_id = m.user_id
    )) ORDER BY w.created_at, w.id`, [organizationId, userId, scopedDirectory]);
  return result.rows.map(summary);
}

export async function createWorkspace(pool: Pool, userId: string, input: { organizationId: string; name: string; slug: string }): Promise<WorkspaceSummary> {
  try {
    return await transaction(pool, async client => {
      await lockOrganizations(client, [input.organizationId]);
      await lockOrganizationMembers(client, input.organizationId, [userId]);
      await organizationFor(client, userId, input.organizationId, true);
      const count = await client.query<{ count: string }>("SELECT count(*) FROM momo_workspaces WHERE organization_id = $1 AND status <> 'deleted'", [input.organizationId]);
      if (Number(count.rows[0].count) >= 100) throw new PlatformError(409, "workspace_limit", "该组织最多登记 100 个工作区。");
      const result = await client.query<WorkspaceRow>("INSERT INTO momo_workspaces(id, organization_id, name, slug) VALUES ($1, $2, $3, $4) RETURNING id, organization_id, name, slug, status, created_at", [randomUUID(), input.organizationId, input.name, input.slug]);
      await recordAudit(client, input.organizationId, userId, "workspace.registered", result.rows[0].id);
      return summary(result.rows[0]);
    });
  } catch (error) {
    if (databaseConflict(error)) throw new PlatformError(409, "workspace_slug_taken", "工作区标识已经被使用。");
    throw error;
  }
}
