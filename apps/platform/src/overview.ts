import type { Pool } from "pg";
import type { OverviewResponse } from "@momo/platform-contracts";
import { organizationFor } from "./authorization.ts";
import type { GatewayClient } from "./gateway.ts";

export async function overview(pool: Pool, gateway: GatewayClient, userId: string, organizationId: string): Promise<OverviewResponse> {
  const organization = await organizationFor(pool, userId, organizationId);
  const [counts, activity, summary] = await Promise.all([
    pool.query<{ members: string; workspaces: string; devices: string }>(
      "SELECT (SELECT count(*) FROM momo_memberships WHERE organization_id = $1) AS members, (SELECT count(*) FROM momo_workspaces WHERE organization_id = $1 AND status <> 'deleted') AS workspaces, (SELECT count(*) FROM momo_installations WHERE owner_user_id = $2 AND revoked_at IS NULL) AS devices", [organizationId, userId],
    ),
    pool.query<{ id: string; action: string; created_at: Date; actor_name: string | null }>(
      'SELECT a.id, a.action, a.created_at, u.name AS actor_name FROM momo_audit_events a LEFT JOIN "user" u ON u.id = a.actor_user_id WHERE a.organization_id = $1 ORDER BY a.created_at DESC, a.id LIMIT 12', [organizationId],
    ),
    gateway.summary({ organizationId, userId, role: organization.role }),
  ]);
  return {
    organization: await organizationFor(pool, userId, organizationId),
    counts: { members: Number(counts.rows[0].members), workspaces: Number(counts.rows[0].workspaces), devices: Number(counts.rows[0].devices) },
    gateway: summary,
    recentActivity: activity.rows.map(row => ({ id: row.id, action: row.action, createdAt: row.created_at.toISOString(), ...(row.actor_name ? { actorName: row.actor_name } : {}) })),
  };
}
