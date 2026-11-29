import type { OperatorDeletedWorkspace, OperatorOrganization, OperatorPage, OperatorUser } from "../../../packages/platform-contracts/src/operator-console.ts";
import type { DatabaseClient } from "./authorization.ts";
import { invalidOperatorQuery, literalPrefix, operatorMissing, operatorPage, operatorPagination, operatorQuery, operatorUserId, operatorUuid } from "./operator-pagination.ts";

const userProjection = `u.id, u.email, u."emailVerified", to_char(u."createdAt" AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",
  CASE WHEN o.user_id IS NULL THEN 'none' WHEN o.revoked_at IS NULL AND u."emailVerified" THEN 'active' ELSE 'revoked' END AS "operatorStatus"`;
const organizationProjection = `id, name, to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"`;
type OrganizationRow = Omit<OperatorOrganization, "memberCount" | "workspaceCount">;

async function organizationCounts(db: DatabaseClient, rows: OrganizationRow[]): Promise<OperatorOrganization[]> {
  if (!rows.length) return [];
  const ids = rows.map(row => row.id);
  const [members, workspaces] = await Promise.all([
    db.query<{ id: string; count: number }>("SELECT organization_id AS id,count(*)::int AS count FROM momo_memberships WHERE organization_id=ANY($1::uuid[]) GROUP BY organization_id", [ids]),
    db.query<{ id: string; count: number }>("SELECT organization_id AS id,count(*)::int AS count FROM momo_workspaces WHERE organization_id=ANY($1::uuid[]) AND status NOT IN ('retained','deleted') GROUP BY organization_id", [ids]),
  ]);
  const memberCounts = new Map(members.rows.map(row => [row.id, row.count]));
  const workspaceCounts = new Map(workspaces.rows.map(row => [row.id, row.count]));
  return rows.map(row => ({ ...row, memberCount: memberCounts.get(row.id) ?? 0, workspaceCount: workspaceCounts.get(row.id) ?? 0 }));
}

export async function readOperatorDirectory(db: DatabaseClient, kind: "users" | "organizations", url: URL): Promise<OperatorPage<OperatorUser> | OperatorPage<OperatorOrganization>> {
  const search = operatorQuery(url, ["limit", "cursor", "q"]);
  const raw = search.get("q");
  const filter = raw?.trim() ?? "";
  if (raw !== null && (filter.length < 2 || filter.length > 100 || /[\p{Cc}\p{Cf}]/u.test(filter))) throw invalidOperatorQuery();
  const { limit, cursor } = operatorPagination(search, kind, filter);
  if (kind === "users") {
    const rows = await db.query<OperatorUser>(`SELECT ${userProjection} FROM "user" u LEFT JOIN momo_platform_operators o ON o.user_id=u.id
      WHERE ($1='' OR u.id=$2 OR u.email ILIKE $3 ESCAPE '\\')
      AND ($4::timestamptz IS NULL OR (u."createdAt",u.id)<($4::timestamptz,$5::text)) ORDER BY u."createdAt" DESC,u.id DESC LIMIT $6`,
    [filter, raw?.trim() ?? "", literalPrefix(filter), cursor?.at ?? null, cursor?.id ?? null, limit + 1]);
    return operatorPage(rows.rows, limit, kind, filter);
  }
  if (cursor && !operatorUuid.safeParse(cursor.id).success) throw invalidOperatorQuery();
  const rows = await db.query<OrganizationRow>(`SELECT ${organizationProjection} FROM momo_organizations
    WHERE ($1='' OR id::text=$1 OR name ILIKE $2 ESCAPE '\\')
    AND ($3::timestamptz IS NULL OR (created_at,id)<($3::timestamptz,$4::uuid)) ORDER BY created_at DESC,id DESC LIMIT $5`,
  [filter, literalPrefix(filter), cursor?.at ?? null, cursor?.id ?? null, limit + 1]);
  const page = operatorPage(rows.rows, limit, kind, filter);
  return { ...page, items: await organizationCounts(db, page.items) };
}

export async function readOperatorUser(db: DatabaseClient, id: string): Promise<OperatorUser> {
  if (!operatorUserId.safeParse(id).success) throw operatorMissing();
  const { rows: [row] } = await db.query<OperatorUser>(`SELECT ${userProjection} FROM "user" u LEFT JOIN momo_platform_operators o ON o.user_id=u.id WHERE u.id=$1`, [id]);
  if (!row) throw operatorMissing();
  return row;
}

export async function readOperatorOrganization(db: DatabaseClient, id: string): Promise<OperatorOrganization> {
  if (!operatorUuid.safeParse(id).success) throw operatorMissing();
  const { rows } = await db.query<OrganizationRow>(`SELECT ${organizationProjection} FROM momo_organizations WHERE id=$1`, [id]);
  if (!rows.length) throw operatorMissing();
  return (await organizationCounts(db, rows))[0];
}

export async function listOperatorDeletedWorkspaces(db: DatabaseClient, organizationId: string, url: URL): Promise<OperatorPage<OperatorDeletedWorkspace>> {
  if (!operatorUuid.safeParse(organizationId).success) throw operatorMissing();
  const kind = "deleted-workspaces";
  const { limit, cursor } = operatorPagination(operatorQuery(url, ["limit", "cursor"]), kind, organizationId);
  if (cursor && !operatorUuid.safeParse(cursor.id).success) throw invalidOperatorQuery();
  if (!(await db.query("SELECT 1 FROM momo_organizations WHERE id = $1", [organizationId])).rowCount) throw operatorMissing();
  const { rows } = await db.query<{ id: string; name: string; slug: string; createdAt: string }>(`SELECT id, name, slug,
    to_char(deleted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"
    FROM momo_workspaces WHERE organization_id=$1 AND status='deleted'
      AND ($2::timestamptz IS NULL OR (deleted_at,id)<($2::timestamptz,$3::uuid))
    ORDER BY deleted_at DESC,id DESC LIMIT $4`, [organizationId, cursor?.at ?? null, cursor?.id ?? null, limit + 1]);
  const page = operatorPage(rows, limit, kind, organizationId);
  return { items: page.items.map(({ id, name, slug, createdAt }) => ({ id, name, slug, deletedAt: createdAt })), nextCursor: page.nextCursor };
}
