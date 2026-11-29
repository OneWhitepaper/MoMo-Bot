import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type {
  ChangeSoftwareGrant, CreateSoftwarePlan, OperatorSoftwareGrantView, OrganizationSoftwareEntitlementsResponse, OrganizationSoftwareGrantHistoryResponse,
  OrganizationRole, SoftwareFeature, SoftwareGrantChangeResponse, SoftwareGrantHistoryResponse, SoftwareGrantView, SoftwarePage, SoftwarePlanResponse,
  SoftwarePlanRevision, SoftwarePlansResponse, SoftwareWorkspacesResponse, WorkspaceSoftwareEntitlements, WorkspaceSummary,
} from "@momo/platform-contracts";
import { organizationFor, recordAudit, type DatabaseClient } from "./authorization.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { reserveConsoleOperatorReceipt, withConsoleOperatorReceipt } from "./operator-operation-receipts.ts";
import { runtimeAccessStates } from "./runtime-generation.ts";
import { activeWorkspaceFeatures, databaseTime, replaceWorkspaceEntitlementSource } from "./workspace-access.ts";
import { lockModelAssignments, lockOrganizationMembers, lockOrganizations, lockWorkspaceAuthority, lockWorkspaceEntitlements } from "./workspace-locks.ts";

const pageSize = 50;
const dayMs = 86_400_000;
const grantUnavailable = () => new PlatformError(409, "workspace_unavailable", "此工作区目前无法更新软件权益。");
const workspaceMissing = () => new PlatformError(404, "workspace_not_found", "工作区不存在或不可访问。");
const planConflict = () => new PlatformError(409, "plan_revision_conflict", "套餐版本已更新，请查看当前版本后重试。");
const grantConflict = () => new PlatformError(409, "grant_revision_conflict", "工作区权益版本已更新，请查看当前状态后重试。");
export const softwareCursorInvalid = () => new PlatformError(400, "invalid_cursor", "分页标识无效，请重新加载列表。");

interface PlanRow { plan_key: string; revision: string; label: string; features: SoftwareFeature[]; max_grant_days: number }
interface GrantRow extends PlanRow {
  id: string;
  workspace_id: string;
  issued_by: string;
  created_at: Date;
  expires_at: Date;
  ended_at: Date | null;
  end_reason: "revoked" | "replaced" | null;
  ended_by: string | null;
  source_revoked_at: Date | null;
}
interface Operator {
  id: string;
  recheck(client: PoolClient): Promise<void>;
}

const planSelect = "p.plan_key,p.revision::text,p.label,p.features,p.max_grant_days";
const grantSelect = `SELECT g.id,g.workspace_id,g.issued_by,g.created_at,g.expires_at,g.ended_at,g.end_reason,g.ended_by,s.revoked_at AS source_revoked_at,${planSelect}
  FROM momo_workspace_software_grants g JOIN momo_software_plan_revisions p ON (p.plan_key,p.revision) = (g.plan_key,g.plan_revision)
  JOIN momo_product_entitlement_sources s ON s.kind = 'software_plan' AND s.id = g.id AND s.workspace_id = g.workspace_id`;
const workspaceColumns = 'w.id,w.organization_id AS "organizationId",w.name,w.slug,w.status,w.created_at AS "createdAt"';
type WorkspaceRow = Omit<WorkspaceSummary, "createdAt"> & { createdAt: Date };
const workspaceView = (row: WorkspaceRow): WorkspaceSummary => ({ ...row, createdAt: row.createdAt.toISOString() });
const liveWorkspace = (workspace: WorkspaceRow): boolean => runtimeAccessStates.some(status => status === workspace.status);

function planView(row: PlanRow): SoftwarePlanRevision {
  return { planKey: row.plan_key, revision: Number(row.revision), label: row.label, features: row.features, maxGrantDays: row.max_grant_days };
}

function grantView(row: GrantRow, now: Date): SoftwareGrantView {
  return { id: row.id, workspaceId: row.workspace_id, source: "software_plan", plan: planView(row), features: row.features,
    status: row.end_reason ?? (row.source_revoked_at ? "revoked" : row.expires_at > now ? "active" : "expired"),
    issuedAt: row.created_at.toISOString(), expiresAt: row.expires_at.toISOString(), endedAt: (row.ended_at ?? row.source_revoked_at)?.toISOString() ?? null };
}

function operatorGrantView(row: GrantRow, now: Date): OperatorSoftwareGrantView {
  return { ...grantView(row, now), issuedBy: row.issued_by, endedBy: row.ended_by };
}

function page<T, R>(rows: T[], project: (row: T) => R, cursor: (row: T) => string): SoftwarePage<R> {
  return { items: rows.slice(0, pageSize).map(project), nextCursor: rows.length > pageSize ? cursor(rows[pageSize - 1]) : null };
}

async function planRevision(db: DatabaseClient, key: string, revision: number): Promise<PlanRow | null> {
  return (await db.query<PlanRow>(`SELECT ${planSelect} FROM momo_software_plan_revisions p WHERE p.plan_key = $1 AND p.revision = $2`, [key, revision])).rows[0] ?? null;
}

export async function listSoftwarePlans(db: DatabaseClient, after: { planKey: string; revision: number } | null): Promise<SoftwarePlansResponse> {
  if (after && !await planRevision(db, after.planKey, after.revision)) throw softwareCursorInvalid();
  const { rows } = await db.query<PlanRow>(`SELECT ${planSelect} FROM momo_software_plan_revisions p
    WHERE $1::text IS NULL OR p.plan_key COLLATE "C" > $1 OR (p.plan_key = $1 AND p.revision < $2)
    ORDER BY p.plan_key COLLATE "C",p.revision DESC LIMIT $3`, [after?.planKey ?? null, after?.revision ?? null, pageSize + 1]);
  return page(rows, planView, row => `${row.plan_key}:${row.revision}`);
}

export async function createSoftwarePlan(pool: Pool, operator: Operator, { requestId, ...input }: CreateSoftwarePlan): Promise<SoftwarePlanResponse> {
  const { planKey, expectedLatestRevision, label, maxGrantDays } = input;
  const features = [...input.features].sort();
  const receipt = await reserveConsoleOperatorReceipt(pool, { actorId: operator.id, scope: "software-plans", requestId, resourceId: planKey, normalizedInput: { ...input, features } });
  return transaction(pool, async client => {
    await operator.recheck(client);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('momo:software-plans'),hashtext($1))", [planKey]);
    return withConsoleOperatorReceipt(client, receipt, async () => {
      const { rows: [latest] } = await client.query<{ revision: string }>(`SELECT revision::text FROM momo_software_plan_revisions
        WHERE plan_key = $1 ORDER BY revision DESC LIMIT 1`, [planKey]);
      const revision = Number(latest?.revision ?? "0");
      if (revision !== expectedLatestRevision || revision === Number.MAX_SAFE_INTEGER) throw planConflict();
      await client.query(`INSERT INTO momo_software_plan_revisions(plan_key,revision,label,features,max_grant_days,created_by) VALUES($1,$2,$3,$4,$5,$6)`,
        [planKey, revision + 1, label, features, maxGrantDays, operator.id]);
      await recordAudit(client, null, operator.id, "software_plan.revised", `${planKey}:${revision + 1}`);
      return { plan: { planKey, revision: revision + 1, label, features, maxGrantDays } };
    });
  });
}

async function workspaceById(db: DatabaseClient, id: string): Promise<WorkspaceRow> {
  const { rows: [row] } = await db.query<WorkspaceRow>(`SELECT ${workspaceColumns} FROM momo_workspaces w WHERE w.id = $1`, [id]);
  if (!row) throw workspaceMissing();
  return row;
}

export async function listSoftwareWorkspaces(db: DatabaseClient, organizationId: string, after: string | null): Promise<SoftwareWorkspacesResponse> {
  const organization = await db.query("SELECT 1 FROM momo_organizations WHERE id = $1", [organizationId]);
  if (!organization.rowCount) throw new PlatformError(404, "organization_not_found", "组织不存在。");
  const filters = "w.organization_id = $1 AND w.status = ANY($3::text[])";
  const params = [organizationId, after, runtimeAccessStates];
  if (after && !(await db.query(`SELECT 1 FROM momo_workspaces w WHERE ${filters} AND w.id = $2::uuid`, params)).rowCount) throw softwareCursorInvalid();
  const { rows } = await db.query<WorkspaceRow>(`SELECT ${workspaceColumns} FROM momo_workspaces w WHERE ${filters}
    AND ($2::uuid IS NULL OR w.id > $2) ORDER BY w.id LIMIT $4`, [...params, pageSize + 1]);
  return page(rows, workspaceView, row => row.id);
}

async function grantHead(db: DatabaseClient, id: string, lock = false): Promise<number> {
  const { rows: [head] } = await db.query<{ revision: string }>(`SELECT revision::text FROM momo_workspace_software_grant_heads WHERE workspace_id = $1${lock ? " FOR UPDATE" : ""}`, [id]);
  return Number(head?.revision ?? "0");
}

async function unendedGrant(db: DatabaseClient, workspace: WorkspaceRow, lock = false): Promise<GrantRow | null> {
  return (await db.query<GrantRow>(`${grantSelect} WHERE g.workspace_id = $1 AND g.organization_id = $2 AND g.ended_at IS NULL${lock ? " FOR UPDATE OF g" : ""}`,
    [workspace.id, workspace.organizationId])).rows[0] ?? null;
}

async function grantHistory(db: DatabaseClient, workspace: WorkspaceRow, after: string | null) {
  const scoped = "workspace_id = $1 AND organization_id = $2";
  const params = [workspace.id, workspace.organizationId, after];
  if (after && !(await db.query(`SELECT 1 FROM momo_workspace_software_grants WHERE ${scoped} AND id = $3::uuid`, params)).rowCount) throw softwareCursorInvalid();
  return (await db.query<GrantRow>(`${grantSelect} WHERE g.workspace_id = $1 AND g.organization_id = $2 AND ($3::uuid IS NULL OR (g.created_at,g.id) < (
    SELECT created_at,id FROM momo_workspace_software_grants WHERE ${scoped} AND id = $3)) ORDER BY g.created_at DESC,g.id DESC LIMIT $4`,
  [...params, pageSize + 1])).rows;
}

export async function readOperatorSoftwareGrants(pool: Pool, operator: Operator, workspaceId: string, after: string | null): Promise<SoftwareGrantHistoryResponse> {
  return transaction(pool, async client => {
    await operator.recheck(client);
    if (!await lockWorkspaceAuthority(client, workspaceId)) throw workspaceMissing();
    const workspace = await workspaceById(client, workspaceId);
    const now = await databaseTime(client);
    const head = await grantHead(client, workspace.id);
    const open = await unendedGrant(client, workspace);
    const rows = await grantHistory(client, workspace, after);
    const current = open ? operatorGrantView(open, now) : null;
    return { revision: head, currentGrant: current?.status === "active" ? current : null,
      ...page(rows, row => operatorGrantView(row, now), row => row.id) };
  });
}

async function endGrant(client: PoolClient, workspace: WorkspaceRow, grant: GrantRow, now: Date, actor: Operator, reason: "revoked" | "replaced") {
  await client.query(`UPDATE momo_workspace_software_grants SET ended_at = $2,end_reason = $3,ended_by = $4 WHERE id = $1`, [grant.id, now, reason, actor.id]);
  await recordAudit(client, workspace.organizationId, actor.id, `software_grant.${reason}`, grant.id);
}

async function mutateGrant(client: PoolClient, actor: Operator, workspace: WorkspaceRow,
  input: ChangeSoftwareGrant, head: number, previous: GrantRow | null): Promise<SoftwareGrantChangeResponse> {
  if (!liveWorkspace(workspace)) throw grantUnavailable();
  if (input.expectedRevision !== head || head === Number.MAX_SAFE_INTEGER) throw grantConflict();
  const now = await databaseTime(client);
  let installed: GrantRow | null = null;
  if (input.intent === "revoke") {
    if (!previous || grantView(previous, now).status !== "active") return { revision: head, grant: null };
    await endGrant(client, workspace, previous, now, actor, "revoked");
  } else {
    const selected = await planRevision(client, input.planKey, input.planRevision);
    if (!selected) throw new PlatformError(404, "plan_revision_not_found", "所选套餐版本不存在。");
    const expiresAt = new Date(input.expiresAt);
    if (!(expiresAt > now) || expiresAt.getTime() - now.getTime() > selected.max_grant_days * dayMs) {
      throw new PlatformError(400, "invalid_grant_expiry", `权益有效期必须在未来，且最长为 ${selected.max_grant_days} 天。`);
    }
    if (previous?.source_revoked_at) {
      await client.query("UPDATE momo_workspace_software_grants SET ended_at = $2,end_reason = 'revoked' WHERE id = $1", [previous.id, previous.source_revoked_at]);
    } else if (previous) await endGrant(client, workspace, previous, now, actor, "replaced");
    const id = randomUUID();
    await client.query(`INSERT INTO momo_workspace_software_grants(id,workspace_id,organization_id,plan_key,plan_revision,issued_by,created_at,expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, workspace.id, workspace.organizationId, selected.plan_key, selected.revision, actor.id, now, expiresAt]);
    await recordAudit(client, workspace.organizationId, actor.id, "software_grant.issued", id);
    installed = { ...selected, id, workspace_id: workspace.id, issued_by: actor.id, created_at: now, expires_at: expiresAt,
      ended_at: null, end_reason: null, ended_by: null, source_revoked_at: null };
  }
  await replaceWorkspaceEntitlementSource(client, { workspaceId: workspace.id, sourceKind: "software_plan", previousSourceId: previous && !previous.source_revoked_at ? previous.id : null,
    nextSource: installed ? { id: installed.id, grants: installed.features.map(feature => ({ feature, expiresAt: installed!.expires_at })) } : null,
    actor: { kind: "operator", id: actor.id }, now });
  const revision = head + 1;
  await client.query(`INSERT INTO momo_workspace_software_grant_heads(workspace_id,revision) VALUES ($1,$2)
    ON CONFLICT(workspace_id) DO UPDATE SET revision = EXCLUDED.revision`, [workspace.id, revision]);
  return { revision, grant: installed ? operatorGrantView(installed, now) : null };
}

export async function changeSoftwareGrant(pool: Pool, operator: Operator, workspaceId: string, input: ChangeSoftwareGrant): Promise<SoftwareGrantChangeResponse> {
  const { requestId, ...normalizedInput } = input;
  const receipt = await reserveConsoleOperatorReceipt(pool, { actorId: operator.id, scope: "software-grants", requestId, resourceId: workspaceId, normalizedInput });
  return transaction(pool, async client => {
    await operator.recheck(client);
    if (!await lockWorkspaceAuthority(client, workspaceId)) throw workspaceMissing();
    const workspace = await workspaceById(client, workspaceId);
    await lockModelAssignments(client, workspace.organizationId, workspaceId);
    await lockWorkspaceEntitlements(client, workspaceId);
    await client.query("SELECT workspace_id FROM momo_runtime_snapshot_heads WHERE workspace_id = $1 FOR UPDATE", [workspaceId]);
    const head = await grantHead(client, workspaceId, true);
    const previous = await unendedGrant(client, workspace, true);
    return withConsoleOperatorReceipt(client, receipt, () => mutateGrant(client, operator, workspace, input, head, previous));
  });
}

async function entitlementSummary(client: PoolClient, workspace: WorkspaceRow, now: Date): Promise<WorkspaceSoftwareEntitlements> {
  const features = [...await activeWorkspaceFeatures(client, workspace.id, now)].sort(([a], [b]) => a < b ? -1 : 1)
    .map(([feature, expiresAt]) => ({ feature, expiresAt: expiresAt.toISOString() }));
  const { rows: [latest] } = await client.query<GrantRow>(`${grantSelect} WHERE g.workspace_id = $1 AND g.organization_id = $2
    ORDER BY (g.ended_at IS NULL) DESC,g.created_at DESC,g.id DESC LIMIT 1`, [workspace.id, workspace.organizationId]);
  const latestGrant = latest ? grantView(latest, now) : null;
  return { workspace: workspaceView(workspace), features, latestGrant, currentGrant: latestGrant?.status === "active" ? latestGrant : null };
}

const scopedTenantWorkspaces = `w.organization_id = $1 AND w.status <> 'deleted' AND ($3::text <> 'member' OR EXISTS (
  SELECT 1 FROM momo_workspace_members wm WHERE wm.workspace_id = w.id AND wm.user_id = $2))`;

async function tenantAuthority(client: PoolClient, userId: string, organizationId: string) {
  await lockOrganizations(client, [organizationId]);
  await lockOrganizationMembers(client, organizationId, [userId]);
  const { role } = await organizationFor(client, userId, organizationId);
  const { rows: [{ count: memberCount }] } = await client.query<{ count: number }>("SELECT count(*)::integer FROM momo_memberships WHERE organization_id = $1", [organizationId]);
  return { role, memberCount, now: await databaseTime(client) };
}

async function scopedTenantWorkspace(client: PoolClient, params: [string, string, OrganizationRole, string]): Promise<WorkspaceRow | null> {
  const { rows: [row] } = await client.query<WorkspaceRow>(`SELECT ${workspaceColumns} FROM momo_workspaces w WHERE ${scopedTenantWorkspaces} AND w.id = $4`, params);
  return row ?? null;
}

export async function readOrganizationSoftwareEntitlements(pool: Pool, userId: string, organizationId: string, after: string | null): Promise<OrganizationSoftwareEntitlementsResponse> {
  return transaction(pool, async client => {
    const { role, memberCount, now } = await tenantAuthority(client, userId, organizationId);
    if (after && !await scopedTenantWorkspace(client, [organizationId, userId, role, after])) throw softwareCursorInvalid();
    const { rows } = await client.query<WorkspaceRow>(`SELECT ${workspaceColumns} FROM momo_workspaces w WHERE ${scopedTenantWorkspaces}
      AND ($4::uuid IS NULL OR w.id > $4) ORDER BY w.id LIMIT $5`, [organizationId, userId, role, after, pageSize + 1]);
    const items = [];
    for (const row of rows.slice(0, pageSize)) items.push(await entitlementSummary(client, row, now));
    return { memberCount, items, nextCursor: rows.length > pageSize ? rows[pageSize - 1].id : null };
  });
}

export async function readOrganizationSoftwareGrantHistory(pool: Pool, userId: string, organizationId: string, workspaceId: string,
  after: string | null): Promise<OrganizationSoftwareGrantHistoryResponse> {
  return transaction(pool, async client => {
    const { role, memberCount, now } = await tenantAuthority(client, userId, organizationId);
    const workspace = await scopedTenantWorkspace(client, [organizationId, userId, role, workspaceId]);
    if (!workspace) throw workspaceMissing();
    const entitlements = await entitlementSummary(client, workspace, now);
    const rows = await grantHistory(client, workspace, after);
    return { memberCount, entitlements, ...page(rows, row => grantView(row, now), row => row.id) };
  });
}
