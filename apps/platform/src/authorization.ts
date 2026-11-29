import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { OrganizationRole, OrganizationSummary } from "@momo/platform-contracts";
import { PlatformError } from "./errors.ts";

export type DatabaseClient = Pool | PoolClient;

export async function organizationFor(db: DatabaseClient, userId: string, organizationId: string, manage = false): Promise<OrganizationSummary> {
  const result = await db.query<{ id: string; name: string; role: OrganizationRole }>(
    "SELECT o.id, o.name, m.role FROM momo_organizations o JOIN momo_memberships m ON m.organization_id = o.id WHERE o.id = $1 AND m.user_id = $2",
    [organizationId, userId],
  );
  const organization = result.rows[0];
  if (!organization) throw new PlatformError(404, "organization_not_found", "组织不存在或你没有访问权限。");
  if (manage && organization.role === "member") throw new PlatformError(403, "permission_denied", "此操作需要组织管理员权限。");
  return organization;
}

export async function lockOrganization(db: PoolClient, organizationId: string): Promise<void> {
  await db.query("SELECT id FROM momo_organizations WHERE id = $1 FOR UPDATE", [organizationId]);
}

export async function recordAudit(db: DatabaseClient, organizationId: string | null, actorId: string, action: string, resourceId: string): Promise<void> {
  await db.query("INSERT INTO momo_audit_events(id, organization_id, actor_user_id, action, resource_id) VALUES ($1, $2, $3, $4, $5)", [randomUUID(), organizationId, actorId, action, resourceId]);
}
