import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { ModelAssignment, ModelCatalog, ModelProvider, ModelSubject } from "@momo/platform-contracts";
import { lockDesktopDevices, lockModelAssignments, lockOrganizations, lockWorkspaceAuthority } from "./workspace-locks.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";
import { synchronizeRuntimeGeneration } from "./runtime-generation.ts";
import { cloudHomeSubject } from "./cloud-home-authority.ts";
import type { CloudHomeMachine } from "./cloud-home-authority.ts";

const modelName = z.string().min(1).refine(value => Buffer.byteLength(value) <= 255 && value === value.trim() && !/[\p{Cc},*]/u.test(value));
const desktopModelName = /^[A-Za-z0-9][A-Za-z0-9._/:+-]{0,199}$/;
const providerModels = z.array(modelName).max(50).refine(models => new Set(models).size === models.length);
const assignmentInput = z.strictObject({
  revision: z.number().int().positive().max(2147483647).default(1),
  catalog: z.strictObject({ anthropic: providerModels, openai: providerModels, openrouter: providerModels })
    .refine(catalog => new Set(Object.values(catalog).flat()).size <= 50),
  credentialQuota: z.string().regex(/^[1-9][0-9]{0,9}$/).refine(value => BigInt(value) <= 2147483647n),
  credentialTtlSeconds: z.number().int().min(300).max(86400),
});

export function validateModelAssignment(input: unknown): ModelAssignment {
  const parsed = assignmentInput.safeParse(input);
  if (!parsed.success) throw new PlatformError(400, "invalid_model_assignment", "请检查模型名单、额度和有效期。");
  return parsed.data;
}

export function requireAssignedModel(assignment: ModelAssignment, provider: ModelProvider, model: string): void {
  if (!assignment.catalog[provider].includes(model)) throw new PlatformError(403, "model_not_allowed", "此账号没有该模型的使用权限。");
}

export async function listAssignedModels(gateway: Pick<NewApiGateway, "listModels">, accountId: string, assignment: ModelAssignment): Promise<ModelCatalog> {
  const remaining = new Set(Object.values(assignment.catalog).flat());
  const available = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  while (remaining.size && cursors.size < 100) {
    const page = await gateway.listModels(accountId, { limit: 100, cursor });
    for (const model of page.items) if (remaining.delete(model.id)) available.add(model.id);
    if (!page.nextCursor || cursors.has(page.nextCursor)) break;
    cursor = page.nextCursor;
    cursors.add(cursor);
  }
  return {
    anthropic: assignment.catalog.anthropic.filter(model => available.has(model)),
    openai: assignment.catalog.openai.filter(model => available.has(model)),
    openrouter: assignment.catalog.openrouter.filter(model => available.has(model)),
  };
}

export type ModelSubjectRoute = { kind: "desktop" } | { kind: "workspace"; slug: string } | { kind:"cloudHome";machineId:string };

export interface AuthorizedModelSubject {
  subject: ModelSubject;
  billingAccountId: string;
  assignment: ModelAssignment;
  credentialId: string;
  bearerId: string;
}

export function hashRuntimeToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const desktopGatewayToken = /^omg_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const workspaceGatewayToken = /^omb_workspace_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

const desktopIdentity = `SELECT b.id AS bearer_id, b.organization_id, d.user_id, d.id AS device_id, NULL::uuid AS workspace_id,
    NULL::uuid AS binding_id, d.authorization_version
  FROM momo_model_bearers b
  JOIN momo_desktop_devices d ON d.id = b.device_id AND d.organization_id = b.organization_id
  JOIN momo_memberships m ON m.organization_id = d.organization_id AND m.user_id = d.user_id
  WHERE b.purpose = 'desktop_gateway' AND b.token_hash = $1 AND b.revoked_at IS NULL AND b.expires_at > now()
    AND d.revoked_at IS NULL AND d.credential_expires_at > now() AND d.authorization_version = m.authorization_version`;

const workspaceIdentity = `SELECT b.id AS bearer_id, b.organization_id, NULL::text AS user_id, NULL::uuid AS device_id, w.id AS workspace_id,
    r.id AS binding_id, r.authorization_version, b.assignment_id, b.assignment_revision, b.credential_id
  FROM momo_model_bearers b
  JOIN momo_runtime_bindings r ON r.id = b.binding_id AND r.organization_id = b.organization_id
  JOIN momo_workspaces w ON w.id = r.workspace_id AND w.organization_id = r.organization_id
  WHERE b.purpose = 'workspace_gateway' AND b.token_hash = $1 AND b.revoked_at IS NULL
    AND LEAST(b.expires_at, b.authority_expires_at) > statement_timestamp() AND b.authorization_version = r.authorization_version
    AND r.revoked_at IS NULL AND w.status = 'running' AND w.slug = $2
    AND EXISTS (SELECT 1 FROM momo_product_entitlements e WHERE e.workspace_id = w.id AND e.feature = 'managedModels'
      AND e.revoked_at IS NULL AND e.expires_at > statement_timestamp())`;

interface AssignmentRow {
  revision: number;
  catalog: ModelCatalog;
  credential_quota: number;
  credential_ttl_seconds: number;
}

interface ResolvedModelRow {
  bearer_id: string;
  organization_id: string;
  account_id: string | null;
  user_id: string | null;
  device_id: string | null;
  workspace_id: string | null;
  binding_id: string | null;
  credential_id: string | null;
  assignment: AssignmentRow | null;
}

function invalidBearer(): PlatformError {
  return new PlatformError(401, "invalid_model_bearer", "模型访问凭据无效或已过期。");
}

function fromAssignmentRow(row: AssignmentRow): ModelAssignment {
  return { revision: row.revision, catalog: row.catalog, credentialQuota: String(row.credential_quota), credentialTtlSeconds: row.credential_ttl_seconds };
}

export async function resolveModelSubject(pool: Pool, token: string, route: ModelSubjectRoute): Promise<AuthorizedModelSubject> {
  if(route.kind==="cloudHome")return resolveCloudHomeModelSubject(pool,token,route.machineId);
  const desktop = route.kind === "desktop";
  if (!(desktop ? desktopGatewayToken : workspaceGatewayToken).test(token)) throw invalidBearer();
  const result = await pool.query<ResolvedModelRow>(`WITH identity AS (${desktop ? desktopIdentity : workspaceIdentity})
    SELECT i.*, a.id AS account_id, c.id AS credential_id,
      CASE WHEN ma.id IS NOT NULL THEN jsonb_build_object('revision', ma.revision, 'catalog', ma.catalog,
        'credential_quota', ma.credential_quota, 'credential_ttl_seconds', ma.credential_ttl_seconds) END AS assignment
    FROM identity i
    LEFT JOIN momo_billing_accounts a ON a.organization_id = i.organization_id
    LEFT JOIN momo_gateway_bindings g ON g.account_id = a.id
    LEFT JOIN momo_model_assignments ma ON ma.organization_id = i.organization_id AND ma.workspace_id IS NOT DISTINCT FROM i.workspace_id
      ${desktop ? "" : "AND ma.id = i.assignment_id AND ma.revision = i.assignment_revision"}
    LEFT JOIN momo_runtime_credentials c ON c.account_id = g.account_id AND c.organization_id = i.organization_id
      AND c.device_id IS NOT DISTINCT FROM i.device_id AND c.binding_id IS NOT DISTINCT FROM i.binding_id
      AND c.assignment_revision = ma.revision AND c.authorization_version = i.authorization_version
      AND c.status = 'ready' AND c.expires_at > statement_timestamp()
      ${desktop ? "" : "AND c.id = i.credential_id AND c.authority_expires_at > statement_timestamp()"}`, desktop ? [hashRuntimeToken(token)] : [hashRuntimeToken(token), route.slug]);
  const row = result.rows[0];
  if (!row || (!desktop && (!row.assignment || !row.credential_id))) throw invalidBearer();
  if (!row.assignment) throw new PlatformError(403, "model_assignment_missing", "此设备或工作区尚未分配模型。");
  if (!row.account_id || !row.credential_id) throw new PlatformError(503, "runtime_credential_pending", "模型访问尚未就绪，请稍后重试。");
  let subject: ModelSubject;
  if (desktop && row.device_id && row.user_id) subject = { kind: "desktop", organizationId: row.organization_id, userId: row.user_id, deviceId: row.device_id };
  else if (!desktop && row.workspace_id && row.binding_id) subject = { kind: "workspace", organizationId: row.organization_id, workspaceId: row.workspace_id, bindingId: row.binding_id };
  else throw invalidBearer();
  return { subject, billingAccountId: row.account_id, credentialId: row.credential_id, bearerId: row.bearer_id, assignment: fromAssignmentRow(row.assignment) };
}

async function resolveCloudHomeModelSubject(pool: Pool,token: string,machineId: string): Promise<AuthorizedModelSubject> {
  if(!/^mchm_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(token))throw invalidBearer();
  const row=(await pool.query<CloudHomeMachine & AssignmentRow & {bearer_id:string;credential_id:string}>(`SELECT h.binding_id,h.machine_id,h.generation,h.model_epoch,h.role,h.owner_user_id,h.organization_id,h.team_id,h.billing_account_id,
    a.revision,a.catalog,a.credential_quota,a.credential_ttl_seconds,b.id AS bearer_id,c.id AS credential_id
    FROM momo_model_bearers b JOIN momo_cloud_homes h ON h.binding_id=b.cloud_home_binding_id
    JOIN momo_billing_accounts account ON account.id=h.billing_account_id
      AND account.owner_user_id IS NOT DISTINCT FROM h.owner_user_id AND account.organization_id IS NOT DISTINCT FROM h.organization_id
    JOIN momo_gateway_bindings g ON g.account_id=account.id
    JOIN momo_cloud_home_assignments a ON a.binding_id=h.binding_id AND a.cleared_at IS NULL
    JOIN momo_runtime_credentials c ON c.id=b.credential_id AND c.cloud_home_binding_id=h.binding_id AND c.account_id=account.id
    LEFT JOIN "user" u ON u.id=h.owner_user_id
    WHERE b.purpose='cloud_home_gateway' AND b.organization_id IS NULL AND b.token_hash=$1 AND h.machine_id=$2
      AND b.revoked_at IS NULL AND b.expires_at>clock_timestamp() AND h.revoked_at IS NULL AND h.machine_expires_at>clock_timestamp()
      AND h.model_lease_expires_at>clock_timestamp() AND (h.role='team' OR u."emailVerified"=true)
      AND b.cloud_home_generation=h.generation AND b.cloud_home_model_epoch=h.model_epoch AND b.assignment_revision=a.revision
      AND c.organization_id IS NULL AND c.cloud_home_generation=h.generation AND c.cloud_home_model_epoch=h.model_epoch
      AND c.assignment_revision=a.revision AND c.authorization_version=h.access_epoch AND c.status='ready' AND c.expires_at>clock_timestamp()`,[hashRuntimeToken(token),machineId])).rows[0];
  if(!row)throw invalidBearer();
  return {subject:cloudHomeSubject(row),billingAccountId:row.billing_account_id,assignment:fromAssignmentRow(row),credentialId:row.credential_id,bearerId:row.bearer_id};
}

export type ModelAssignmentTarget = { organizationId: string } | { workspaceId: string };

type RuntimeRevocationTarget =
  | { kind: "member"; userId: string }
  | { kind: "organization_assignment" }
  | { kind: "workspace_assignment"; workspaceId: string };

type CloudHomeRevocationTarget = { kind: "cloud_home"; bindingId: string };

export function markNativeCredentialsRevoking(client: PoolClient, organizationId: string, target: RuntimeRevocationTarget): Promise<string[]>;
export function markNativeCredentialsRevoking(client: PoolClient, organizationId: null, target: CloudHomeRevocationTarget): Promise<string[]>;
export async function markNativeCredentialsRevoking(client: PoolClient, organizationId: string | null, target: RuntimeRevocationTarget | CloudHomeRevocationTarget): Promise<string[]> {
  const predicates = {
    member: "c.device_id IN (SELECT id FROM momo_desktop_devices WHERE organization_id = $1 AND user_id = $2)",
    organization_assignment: "c.device_id IS NOT NULL",
    workspace_assignment: "c.binding_id IN (SELECT id FROM momo_runtime_bindings WHERE organization_id = $1 AND workspace_id = $2)",
  };
  const params = target.kind === "cloud_home" ? [target.bindingId] : target.kind === "member" ? [organizationId, target.userId]
    : target.kind === "workspace_assignment" ? [organizationId, target.workspaceId] : [organizationId];
  const predicate = target.kind === "cloud_home" ? "c.cloud_home_binding_id = $1 AND c.organization_id IS NULL" : `c.organization_id = $1 AND ${predicates[target.kind]}`;
  await client.query(`SELECT c.id FROM momo_runtime_credentials c WHERE ${predicate}
    AND c.status IN ('pending', 'delivered', 'ready') ORDER BY c.id FOR UPDATE`, params);
  const result = await client.query<{ id: string }>(`UPDATE momo_runtime_credentials c SET status = 'revoking', updated_at = now()
    WHERE ${predicate} AND c.status IN ('pending', 'delivered', 'ready') RETURNING c.id`, params);
  return result.rows.map(row => row.id);
}

export async function enqueueNativeRevocations(client: PoolClient, credentialIds: readonly string[]): Promise<void> {
  if (!credentialIds.length) return;
  await client.query(`INSERT INTO momo_runtime_jobs (id, kind, credential_id, dedupe_key)
    SELECT gen_random_uuid(), 'revoke', id, 'revoke:' || id::text FROM unnest($1::uuid[]) AS id
    ORDER BY id ON CONFLICT (dedupe_key) DO NOTHING`, [credentialIds]);
}

export function queueRuntimeRevocations(client: PoolClient, organizationId: string, target: RuntimeRevocationTarget): Promise<void>;
export function queueRuntimeRevocations(client: PoolClient, organizationId: null, target: CloudHomeRevocationTarget): Promise<void>;
export async function queueRuntimeRevocations(client: PoolClient, organizationId: string | null, target: RuntimeRevocationTarget | CloudHomeRevocationTarget): Promise<void> {
  const ids = target.kind === "cloud_home" ? await markNativeCredentialsRevoking(client, null, target)
    : await markNativeCredentialsRevoking(client, organizationId!, target);
  await enqueueNativeRevocations(client, ids);
}

export async function setModelAssignment(pool: Pool, target: ModelAssignmentTarget, input: unknown): Promise<ModelAssignment> {
  const assignment = validateModelAssignment(input);
  if ("organizationId" in target && Object.values(assignment.catalog).flat().some(model => !desktopModelName.test(model) || model.includes("::"))) {
    throw new PlatformError(400, "invalid_model_assignment", "组织模型名单包含桌面端不支持的模型名称。");
  }
  return transaction(pool, async client => {
    const workspaceId = "workspaceId" in target ? target.workspaceId : null;
    const organizationId = "organizationId" in target ? target.organizationId : await lockWorkspaceAuthority(client, target.workspaceId);
    if (!organizationId) throw new PlatformError(404, "workspace_not_found", "工作区不存在。");
    if (!workspaceId) {
      await lockOrganizations(client, [organizationId]);
      await lockDesktopDevices(client, organizationId);
    }
    await lockModelAssignments(client, organizationId, workspaceId);
    const conflict = workspaceId ? "(workspace_id) WHERE workspace_id IS NOT NULL" : "(organization_id) WHERE workspace_id IS NULL";
    const result = await client.query<AssignmentRow & { id: string }>(`INSERT INTO momo_model_assignments
      (id, organization_id, workspace_id, catalog, credential_quota, credential_ttl_seconds) VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT ${conflict} DO UPDATE SET catalog = EXCLUDED.catalog, credential_quota = EXCLUDED.credential_quota,
        credential_ttl_seconds = EXCLUDED.credential_ttl_seconds, revision = momo_model_assignments.revision + 1, updated_at = now()
      RETURNING id, revision, catalog, credential_quota, credential_ttl_seconds`,
    [randomUUID(), organizationId, workspaceId, assignment.catalog, assignment.credentialQuota, assignment.credentialTtlSeconds]);
    const row = result.rows[0];
    if (workspaceId) {
      await client.query(`SELECT b.id FROM momo_model_bearers b JOIN momo_runtime_bindings r ON r.id = b.binding_id
        WHERE r.workspace_id = $1 AND b.revoked_at IS NULL ORDER BY b.id FOR UPDATE OF b`, [workspaceId]);
      await client.query(`UPDATE momo_model_bearers b SET revoked_at = clock_timestamp() FROM momo_runtime_bindings r
        WHERE r.id = b.binding_id AND r.workspace_id = $1 AND b.revoked_at IS NULL`, [workspaceId]);
    }
    await queueRuntimeRevocations(client, organizationId, workspaceId ? { kind: "workspace_assignment", workspaceId } : { kind: "organization_assignment" });
    await client.query(`INSERT INTO momo_audit_events (id, organization_id, action, resource_id)
      VALUES ($1, $2, 'model_assignment.set', $3)`, [randomUUID(), organizationId, row.id]);
    if (workspaceId) await synchronizeRuntimeGeneration(client, workspaceId);
    return fromAssignmentRow(row);
  });
}
