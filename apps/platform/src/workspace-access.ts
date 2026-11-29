import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { SoftwareFeature, WorkspaceRole } from "@momo/platform-contracts";
import { organizationFor, recordAudit } from "./authorization.ts";
import type { DatabaseClient } from "./authorization.ts";
import { exactOrigin } from "./config.ts";
import { PlatformError } from "./errors.ts";
import { queueRuntimeRevocations } from "./model-access.ts";
import { synchronizeRuntimeGeneration } from "./runtime-generation.ts";
import { cutOffWorkspaceHandoffs, lockModelAssignments, lockWorkspaceAuthority, lockWorkspaceEntitlements } from "./workspace-locks.ts";

export const softwareFeatures = ["branding", "budgets", "pricing", "hostedAccess", "managedModels"] as const satisfies readonly SoftwareFeature[];
export const runtimeTokenPattern = /^momo_runtime_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const workspaceUuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const hashWorkspaceSecret = (value: string) => createHash("sha256").update(value).digest("hex");
export const databaseTime = async (db: DatabaseClient) => (await db.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now;

type Operator = { kind: "operator"; id: string };
type MembershipActor = Operator | { kind: "user"; userId: string };
type SourceKind = "direct_operator" | "software_plan";
interface SourceReplacement {
  workspaceId: string;
  sourceKind: SourceKind;
  previousSourceId: string | null;
  nextSource: { id: string; grants: Array<{ feature: SoftwareFeature; expiresAt: Date }> } | null;
  actor: Operator;
  now: Date;
}

export interface WorkspaceAuthorityRole { role: WorkspaceRole; authorization_version: number; member_version: number; organization_version: number }
interface BindingRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  authorization_version: number;
  origin: string;
  name: string;
  slug: string;
  status: string;
}

const unavailableWorkspace = () => new PlatformError(404, "workspace_not_found", "工作区不存在或不可访问。");
const invalidSource = () => new PlatformError(409, "entitlement_source_conflict", "工作区授权来源无效或已变更。");

export async function workspaceAuthorityRole(db: DatabaseClient, userId: string, workspaceId: string): Promise<WorkspaceAuthorityRole | null> {
  return (await db.query<WorkspaceAuthorityRole>(`SELECT wm.role, wm.authorization_version, wm.member_version, m.authorization_version AS organization_version FROM momo_workspace_members wm
    JOIN momo_workspaces w ON w.id = wm.workspace_id
    JOIN momo_memberships m ON m.organization_id = w.organization_id AND m.user_id = wm.user_id
    WHERE wm.workspace_id = $1 AND wm.user_id = $2`, [workspaceId, userId])).rows[0] ?? null;
}

export async function workspaceRoleFor(db: DatabaseClient, userId: string, workspaceId: string): Promise<WorkspaceRole | null> {
  return (await workspaceAuthorityRole(db, userId, workspaceId))?.role ?? null;
}

export async function activeWorkspaceFeatures(db: DatabaseClient, workspaceId: string, now: Date): Promise<ReadonlyMap<SoftwareFeature, Date>> {
  const found = await db.query<{ feature: SoftwareFeature; expires_at: Date }>(`SELECT feature, max(expires_at) AS expires_at
    FROM momo_product_entitlements WHERE workspace_id = $1 AND revoked_at IS NULL AND expires_at > $2 GROUP BY feature`, [workspaceId, now]);
  return new Map(found.rows.map(row => [row.feature, row.expires_at]));
}

async function operatorAudit(db: PoolClient, organizationId: string, actor: Operator, action: string, resourceId: string): Promise<void> {
  await db.query(`INSERT INTO momo_audit_events(id, organization_id, operator_id, action, resource_id) VALUES ($1, $2, $3, $4, $5)`,
    [randomUUID(), organizationId, actor.id, action, resourceId]);
}

export async function setWorkspaceMember(db: PoolClient, actor: MembershipActor, workspaceId: string, userId: string, role: WorkspaceRole | null): Promise<void> {
  const organizationId = await lockWorkspaceAuthority(db, workspaceId, actor.kind === "user" ? [actor.userId, userId] : [userId]);
  if (!organizationId) throw unavailableWorkspace();
  if (actor.kind === "user") await organizationFor(db, actor.userId, organizationId, true);
  if (role) await organizationFor(db, userId, organizationId);
  const prior = await workspaceAuthorityRole(db, userId, workspaceId);
  if (role === prior?.role || (role === null && !prior)) return;
  const reduced = role === null || (prior?.role === "admin" && role === "member");
  if (role === null) await db.query("DELETE FROM momo_workspace_members WHERE workspace_id = $1 AND user_id = $2", [workspaceId, userId]);
  else await db.query(`INSERT INTO momo_workspace_members(workspace_id, user_id, role) VALUES ($1, $2, $3)
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role,
    authorization_version = CASE WHEN $4 THEN EXCLUDED.authorization_version ELSE momo_workspace_members.authorization_version END`, [workspaceId, userId, role, reduced]);
  if (reduced) await cutOffWorkspaceHandoffs(db, [workspaceId], { now: await databaseTime(db), userId, role: role === null ? undefined : "admin" });
  const action = role === null ? "workspace_member.removed" : "workspace_member.set";
  if (actor.kind === "operator") await operatorAudit(db, organizationId, actor, action, workspaceId);
  else await recordAudit(db, organizationId, actor.userId, action, workspaceId);
}

async function revokeWorkspaceModelBearers(db: PoolClient, workspaceId: string, now: Date): Promise<void> {
  await db.query(`SELECT b.id FROM momo_model_bearers b JOIN momo_runtime_bindings r ON r.id = b.binding_id
    WHERE r.workspace_id = $1 AND b.revoked_at IS NULL ORDER BY b.id FOR UPDATE OF b`, [workspaceId]);
  await db.query(`UPDATE momo_model_bearers b SET revoked_at = $2 FROM momo_runtime_bindings r
    WHERE r.id = b.binding_id AND r.workspace_id = $1 AND b.revoked_at IS NULL`, [workspaceId, now]);
}

type WorkspaceRevocation = "suspended" | "deleted" | "binding_rotated";

async function revokeWorkspaceAuthority(db: PoolClient, workspaceId: string, reason: WorkspaceRevocation): Promise<void> {
  const organizationId = await lockWorkspaceAuthority(db, workspaceId);
  if (!organizationId) throw unavailableWorkspace();
  if (reason === "deleted") {
    await db.query("DELETE FROM momo_workspace_members WHERE workspace_id = $1", [workspaceId]);
    await lockWorkspaceEntitlements(db, workspaceId);
  }
  const now = await databaseTime(db);
  await db.query(`UPDATE momo_runtime_bindings SET revoked_at = $2, authorization_version = authorization_version + 1
    WHERE workspace_id = $1 AND revoked_at IS NULL`, [workspaceId, now]);
  if (reason === "deleted") {
    await db.query("UPDATE momo_product_entitlement_sources SET revoked_at = $2 WHERE workspace_id = $1 AND revoked_at IS NULL", [workspaceId, now]);
    await db.query("UPDATE momo_product_entitlements SET revoked_at = $2 WHERE workspace_id = $1 AND revoked_at IS NULL", [workspaceId, now]);
  }
  await cutOffWorkspaceHandoffs(db, [workspaceId], { now });
  await revokeWorkspaceModelBearers(db, workspaceId, now);
  await queueRuntimeRevocations(db, organizationId, { kind: "workspace_assignment", workspaceId });
  await db.query("INSERT INTO momo_audit_events(id, organization_id, action, resource_id) VALUES ($1, $2, $3, $4)",
    [randomUUID(), organizationId, `workspace_access.${reason}`, workspaceId]);
}

export async function revokeWorkspaceAccess(db: PoolClient, workspaceId: string, reason: WorkspaceRevocation): Promise<void> {
  await revokeWorkspaceAuthority(db, workspaceId, reason);
  await synchronizeRuntimeGeneration(db, workspaceId);
}

export async function bindWorkspaceRuntime(db: PoolClient, actor: Operator, workspaceId: string, inputOrigin: string): Promise<{ bindingId: string; token: string }> {
  const origin = exactOrigin(inputOrigin);
  const organizationId = await lockWorkspaceAuthority(db, workspaceId);
  if (!organizationId) throw unavailableWorkspace();
  const workspace = (await db.query<{ status: string }>("SELECT status FROM momo_workspaces WHERE id = $1", [workspaceId])).rows[0];
  if (!["registered", "provisioning", "running"].includes(workspace.status)) throw unavailableWorkspace();
  if (workspace.status === "running") await db.query("UPDATE momo_workspaces SET status = 'provisioning' WHERE id = $1", [workspaceId]);
  if ((await activeBinding(db, workspaceId)) !== null) await revokeWorkspaceAuthority(db, workspaceId, "binding_rotated");
  const bindingId = randomUUID();
  const token = `momo_runtime_${randomBytes(32).toString("base64url")}`;
  await db.query("INSERT INTO momo_runtime_bindings(id, workspace_id, organization_id, origin, token_hash) VALUES ($1, $2, $3, $4, $5)",
    [bindingId, workspaceId, organizationId, origin, hashWorkspaceSecret(token)]);
  await operatorAudit(db, organizationId, actor, "workspace_runtime.bound", bindingId);
  await synchronizeRuntimeGeneration(db, workspaceId);
  return { bindingId, token };
}

const bindingSelect = `SELECT b.id, b.organization_id, b.workspace_id, b.authorization_version, b.origin, w.name, w.slug, w.status
  FROM momo_runtime_bindings b JOIN momo_workspaces w ON w.id = b.workspace_id AND w.organization_id = b.organization_id
  WHERE b.revoked_at IS NULL`;

export async function activeBinding(db: DatabaseClient, workspaceId: string): Promise<BindingRow | null> {
  return (await db.query<BindingRow>(`${bindingSelect} AND b.workspace_id = $1`, [workspaceId])).rows[0] ?? null;
}

export async function resolveRuntimeBinding(db: DatabaseClient, token: string): Promise<BindingRow | null> {
  if (!runtimeTokenPattern.test(token)) return null;
  return (await db.query<BindingRow>(`${bindingSelect} AND b.token_hash = $1 AND w.status IN ('registered', 'provisioning', 'running')`,
    [hashWorkspaceSecret(token)])).rows[0] ?? null;
}

function validSourceInput({ workspaceId, sourceKind, previousSourceId, nextSource, actor, now }: SourceReplacement): boolean {
  const ids = [previousSourceId, nextSource?.id ?? null].filter((id): id is string => id !== null);
  return actor.kind === "operator" && actor.id.trim() === actor.id && actor.id.length > 0 && actor.id.length <= 256 &&
    Number.isFinite(now.getTime()) && ids.length > 0 && ids.every(id => workspaceUuidPattern.test(id)) &&
    (sourceKind === "direct_operator" ? ids.every(id => id === workspaceId) : sourceKind === "software_plan" && previousSourceId !== nextSource?.id) &&
    (!nextSource || (nextSource.grants.length > 0 && new Set(nextSource.grants.map(grant => grant.feature)).size === nextSource.grants.length &&
      nextSource.grants.every(grant => softwareFeatures.includes(grant.feature) && grant.expiresAt > now && Number.isFinite(grant.expiresAt.getTime()))));
}

async function capModelAuthority(db: PoolClient, organizationId: string, workspaceId: string, now: Date, next: Date | undefined): Promise<void> {
  const cutoff = next ?? now;
  await db.query(`SELECT b.id FROM momo_model_bearers b JOIN momo_runtime_bindings r ON r.id = b.binding_id
    WHERE r.workspace_id = $1 AND b.revoked_at IS NULL ORDER BY b.id FOR UPDATE OF b`, [workspaceId]);
  await db.query(`UPDATE momo_model_bearers b SET authority_expires_at = LEAST(b.authority_expires_at, $2::timestamptz),
    revoked_at = CASE WHEN $3 THEN $2::timestamptz ELSE b.revoked_at END FROM momo_runtime_bindings r
    WHERE r.id = b.binding_id AND r.workspace_id = $1 AND b.revoked_at IS NULL`, [workspaceId, cutoff, !next]);
  await db.query(`SELECT c.id FROM momo_runtime_credentials c JOIN momo_runtime_bindings r ON r.id = c.binding_id
    WHERE r.workspace_id = $1 AND c.status IN ('pending', 'delivered', 'ready') ORDER BY c.id FOR UPDATE OF c`, [workspaceId]);
  await db.query(`UPDATE momo_runtime_credentials c SET authority_expires_at = LEAST(c.authority_expires_at, $2::timestamptz)
    FROM momo_runtime_bindings r WHERE r.id = c.binding_id AND r.workspace_id = $1 AND c.status IN ('pending', 'delivered', 'ready')`, [workspaceId, cutoff]);
  if (!next) await queueRuntimeRevocations(db, organizationId, { kind: "workspace_assignment", workspaceId });
}

export async function replaceWorkspaceEntitlementSource(db: PoolClient, input: SourceReplacement): Promise<void> {
  const { workspaceId, sourceKind, previousSourceId, nextSource, actor, now } = input;
  if (!validSourceInput(input)) throw invalidSource();
  const organizationId = await lockWorkspaceAuthority(db, workspaceId);
  if (!organizationId) throw unavailableWorkspace();
  await lockModelAssignments(db, organizationId, workspaceId);
  await lockWorkspaceEntitlements(db, workspaceId);
  const before = await activeWorkspaceFeatures(db, workspaceId, now);
  if (previousSourceId) {
    const ended = await db.query(`UPDATE momo_product_entitlement_sources SET revoked_at = $4
      WHERE kind = $1 AND id = $2 AND workspace_id = $3 AND revoked_at IS NULL`, [sourceKind, previousSourceId, workspaceId, now]);
    if (ended.rowCount !== 1) throw invalidSource();
    await db.query(`UPDATE momo_product_entitlements SET revoked_at = $4
      WHERE source_kind = $1 AND source_id = $2 AND workspace_id = $3 AND revoked_at IS NULL`, [sourceKind, previousSourceId, workspaceId, now]);
  }
  if (nextSource) {
    const installed = await db.query(`INSERT INTO momo_product_entitlement_sources(kind, id, workspace_id) VALUES ($1, $2, $3)
      ON CONFLICT (kind, id) DO UPDATE SET revoked_at = NULL
      WHERE EXCLUDED.kind = 'direct_operator' AND momo_product_entitlement_sources.workspace_id = EXCLUDED.workspace_id
        AND momo_product_entitlement_sources.revoked_at IS NOT NULL`, [sourceKind, nextSource.id, workspaceId]);
    if (installed.rowCount !== 1) throw invalidSource();
    for (const { feature, expiresAt } of [...nextSource.grants].sort((a, b) => a.feature.localeCompare(b.feature))) {
      await db.query(`INSERT INTO momo_product_entitlements(workspace_id, source_kind, source_id, feature, expires_at, operator_id) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, source_kind, source_id, feature) DO UPDATE SET expires_at = EXCLUDED.expires_at,
        revoked_at = NULL, operator_id = EXCLUDED.operator_id`, [workspaceId, sourceKind, nextSource.id, feature, expiresAt, actor.id]);
    }
  }
  const after = await activeWorkspaceFeatures(db, workspaceId, now);
  const shortened = (feature: SoftwareFeature) => {
    const previous = before.get(feature);
    const next = after.get(feature);
    return previous && (!next || next < previous);
  };
  if (shortened("hostedAccess")) await cutOffWorkspaceHandoffs(db, [workspaceId], { now, next: after.get("hostedAccess") });
  if (shortened("managedModels")) await capModelAuthority(db, organizationId, workspaceId, now, after.get("managedModels"));
  await operatorAudit(db, organizationId, actor, nextSource ? "workspace_entitlement.set" : "workspace_entitlement.revoked", nextSource?.id ?? previousSourceId!);
  await synchronizeRuntimeGeneration(db, workspaceId, now);
}
