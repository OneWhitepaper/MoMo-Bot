import type { FleetHostSummary, OperatorPage } from "@momo/platform-contracts";
import type { PoolClient } from "pg";
import { invalidOperatorQuery, operatorPage, operatorPagination, operatorQuery, operatorUuid } from "./operator-pagination.ts";

type FleetHostRow = Omit<FleetHostSummary, "lastSeenAt"> & { createdAt: string; lastSeenAt: Date | null };

export async function listOperatorFleetHosts(db: PoolClient, url: URL): Promise<OperatorPage<FleetHostSummary>> {
  const kind = "fleet-hosts";
  const { limit, cursor } = operatorPagination(operatorQuery(url, ["limit", "cursor"]), kind, "");
  if (cursor && !operatorUuid.safeParse(cursor.id).success) throw invalidOperatorQuery();
  const { rows } = await db.query<FleetHostRow>(`WITH page AS (
    SELECT id, name, architecture, last_seen_at, revoked_at, created_at FROM momo_fleet_hosts
    WHERE ($1::timestamptz IS NULL OR (created_at,id)<($1::timestamptz,$2::uuid))
    ORDER BY created_at DESC,id DESC LIMIT $3
  )
  SELECT p.id, p.name, p.architecture, CASE WHEN p.revoked_at IS NULL THEN 'unavailable' ELSE 'revoked' END AS status,
    p.last_seen_at AS "lastSeenAt", to_char(p.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
    (SELECT count(*)::int FROM momo_fleet_assignments a
      JOIN momo_workspaces w ON w.id=a.workspace_id AND w.organization_id=a.organization_id
      WHERE a.host_id=p.id AND a.deleted_at IS NULL AND w.status<>'deleted') AS "assignedWorkspaceCount"
  FROM page p ORDER BY p.created_at DESC,p.id DESC`, [cursor?.at ?? null, cursor?.id ?? null, limit + 1]);
  const page = operatorPage(rows, limit, kind, "");
  return { items: page.items.map(({ id, name, architecture, status, lastSeenAt, assignedWorkspaceCount }) =>
    ({ id, name, architecture, status, lastSeenAt: lastSeenAt?.toISOString() ?? null, assignedWorkspaceCount })), nextCursor: page.nextCursor };
}
