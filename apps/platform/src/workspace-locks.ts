import type { WorkspaceRole } from "@momo/platform-contracts";
import type { PoolClient } from "pg";

export async function lockOrganizations(db: PoolClient, ids: readonly string[]): Promise<void> {
  await db.query("SELECT id FROM momo_organizations WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [ids]);
}

export async function lockOrganizationMembers(db: PoolClient, organizationId: string, userIds: readonly string[]): Promise<void> {
  if (!userIds.length) return;
  await db.query(`SELECT user_id FROM momo_memberships WHERE organization_id = $1 AND user_id = ANY($2::text[])
    ORDER BY user_id FOR UPDATE`, [organizationId, userIds]);
}

export async function lockWorkspaces(db: PoolClient, organizationId: string, ids?: readonly string[]): Promise<string[]> {
  const result = await db.query<{ id: string }>(`SELECT id FROM momo_workspaces
    WHERE organization_id = $1 AND ($2::uuid[] IS NULL OR id = ANY($2)) ORDER BY id FOR UPDATE`, [organizationId, ids ?? null]);
  return result.rows.map(row => row.id);
}

export async function lockWorkspaceMembers(db: PoolClient, ids: readonly string[], userIds?: readonly string[]): Promise<void> {
  await db.query(`SELECT user_id FROM momo_workspace_members WHERE workspace_id = ANY($1::uuid[])
    AND ($2::text[] IS NULL OR user_id = ANY($2)) ORDER BY workspace_id, user_id FOR UPDATE`, [ids, userIds ?? null]);
}

export async function lockRuntimeBindings(db: PoolClient, ids: readonly string[]): Promise<void> {
  await db.query("SELECT id FROM momo_runtime_bindings WHERE workspace_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [ids]);
}

export async function lockDesktopDevices(db: PoolClient, organizationId: string, userId?: string): Promise<void> {
  await db.query(`SELECT id FROM momo_desktop_devices WHERE organization_id = $1 AND ($2::text IS NULL OR user_id = $2)
    ORDER BY id FOR UPDATE`, [organizationId, userId ?? null]);
}

export async function lockModelAssignments(db: PoolClient, organizationId: string, workspaceId: string | null): Promise<void> {
  await db.query(`SELECT id FROM momo_model_assignments WHERE organization_id = $1 AND workspace_id IS NOT DISTINCT FROM $2::uuid
    ORDER BY id FOR UPDATE`, [organizationId, workspaceId]);
}

export async function lockWorkspaceEntitlements(db: PoolClient, workspaceId: string): Promise<void> {
  await db.query("SELECT id FROM momo_product_entitlement_sources WHERE workspace_id = $1 ORDER BY kind, id FOR UPDATE", [workspaceId]);
  await db.query("SELECT feature FROM momo_product_entitlements WHERE workspace_id = $1 ORDER BY source_kind, source_id, feature FOR UPDATE", [workspaceId]);
}

interface HandoffCutoff { now: Date; userId?: string; role?: WorkspaceRole; next?: Date }

export async function cutOffWorkspaceHandoffs(db: PoolClient, ids: readonly string[], { now, userId, role, next }: HandoffCutoff): Promise<void> {
  await db.query(`WITH affected AS (
    SELECT id FROM momo_handoff_requests WHERE workspace_id = ANY($1::uuid[]) AND expires_at > $2
      AND (status = 'pending' AND $3::text IS NULL OR status = 'approved' AND $5::timestamptz IS NULL)
      AND ($3::text IS NULL OR user_id = $3) AND ($4::text IS NULL OR role = $4)
      AND ($5::timestamptz IS NULL OR expires_at > $5)
    ORDER BY id FOR UPDATE
  ) UPDATE momo_handoff_requests r SET status = CASE WHEN $5 IS NULL THEN 'revoked' ELSE r.status END,
    expires_at = COALESCE($5, r.expires_at) FROM affected WHERE r.id = affected.id`, [ids, now, userId ?? null, role ?? null, next ?? null]);
  for (const [table, condition] of [["momo_handoff_codes", "AND consumed_at IS NULL"], ["momo_workspace_grants", ""]]) {
    await db.query(`WITH affected AS (
      SELECT id FROM ${table} WHERE workspace_id = ANY($1::uuid[]) AND revoked_at IS NULL ${condition}
        AND LEAST(expires_at, authority_expires_at) > $2 AND ($3::text IS NULL OR user_id = $3)
        AND ($4::text IS NULL OR role = $4) AND ($5::timestamptz IS NULL OR LEAST(expires_at, authority_expires_at) > $5)
      ORDER BY id FOR UPDATE
    ) UPDATE ${table} t SET revoked_at = CASE WHEN $5 IS NULL THEN $2 ELSE t.revoked_at END,
      authority_expires_at = CASE WHEN $5 IS NULL THEN t.authority_expires_at ELSE $5 END
      FROM affected WHERE t.id = affected.id`, [ids, now, userId ?? null, role ?? null, next ?? null]);
  }
}

export async function workspaceOrganizationId(db: PoolClient, workspaceId: string): Promise<string | null> {
  return (await db.query<{ organization_id: string }>("SELECT organization_id FROM momo_workspaces WHERE id = $1", [workspaceId])).rows[0]?.organization_id ?? null;
}

export async function lockWorkspaceAuthority(db: PoolClient, workspaceId: string, userIds: readonly string[] = []): Promise<string | null> {
  const organizationId = await workspaceOrganizationId(db, workspaceId);
  if (!organizationId) return null;
  await lockOrganizations(db, [organizationId]);
  await lockOrganizationMembers(db, organizationId, userIds);
  if (!(await lockWorkspaces(db, organizationId, [workspaceId])).length) return null;
  await lockWorkspaceMembers(db, [workspaceId], userIds);
  await lockRuntimeBindings(db, [workspaceId]);
  return organizationId;
}
