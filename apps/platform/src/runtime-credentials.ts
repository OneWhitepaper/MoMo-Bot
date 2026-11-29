import { randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ModelAssignment, ModelSubject } from "@momo/platform-contracts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { enqueueNativeRevocations, hashRuntimeToken } from "./model-access.ts";
import type { AuthorizedModelSubject } from "./model-access.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";
import { synchronizeRuntimeGeneration } from "./runtime-generation.ts";
import { openRuntimeSecret, sealRuntimeSecret } from "./runtime-secrets.ts";
import { activeWorkspaceFeatures, databaseTime } from "./workspace-access.ts";
import { lockDesktopDevices, lockModelAssignments, lockOrganizationMembers, lockOrganizations, lockWorkspaceAuthority, lockWorkspaceEntitlements } from "./workspace-locks.ts";
import { cloudHomeMachineActive, lockCloudHomeMachine, sameCloudHomeSubject } from "./cloud-home-authority.ts";

export interface RuntimeAuthority {
  subject: ModelSubject;
  accountId: string;
  assignmentId: string;
  assignment: ModelAssignment;
  authorizationVersion: number;
  cutoff: Date;
}

export interface RuntimeCreateRequest {
  accountId: string; operationId: string; creatorId: string; name: string; models: string[]; expiresAt: number; quota: string; replacesKeyId?: string;
}

export interface RuntimeCredentialRow {
  id: string; account_id: string; organization_id: string | null; device_id: string | null; binding_id: string | null;
  cloud_home_binding_id: string | null; cloud_home_generation: number | null; cloud_home_model_epoch: number | null;
  assignment_revision: number; authorization_version: number; operation_id: string; gateway_key_id: string | null;
  create_request: RuntimeCreateRequest | null;
  sealed_key: string | null; expires_at: Date; authority_expires_at: Date | null; status: string;
}

const denied = () => new PlatformError(401, "invalid_model_bearer", "模型访问凭据无效或已过期。");
export const runtimeSubjectId = (subject: ModelSubject) => subject.kind === "desktop" ? subject.deviceId : subject.bindingId;
export const runtimeNeedsRenewal = (row: RuntimeCredentialRow, authority: RuntimeAuthority, now: Date) => row.expires_at.getTime() <= now.getTime() + 60_000 && authority.cutoff > row.expires_at && (row.authority_expires_at === null || row.authority_expires_at >= row.expires_at);
export const credentialDeadline = (row: RuntimeCredentialRow) => Math.min(row.expires_at.getTime(), row.authority_expires_at?.getTime() ?? Infinity);
export const runtimeKeyContext = (row: RuntimeCredentialRow) => ({ version: 1 as const, purpose: "runtime_native", subjectId: row.device_id ?? row.binding_id ?? row.cloud_home_binding_id!, keyId: row.gateway_key_id!, operationId: row.operation_id, expiresAt: Math.floor(row.expires_at.getTime() / 1000) });

export async function lockRuntimeAuthority(client: PoolClient, subject: ModelSubject, now: Date): Promise<RuntimeAuthority | null> {
  if(subject.kind==="cloudHome"){
    const machine=await lockCloudHomeMachine(client,subject.bindingId);
    now=new Date(Math.max(now.getTime(),(await databaseTime(client)).getTime()));
    if(!machine || !cloudHomeMachineActive(machine,now) || !sameCloudHomeSubject(machine,subject) || !machine.wallet_id)return null;
    const assignment=(await client.query<{revision:number;catalog:ModelAssignment["catalog"];credential_quota:number;credential_ttl_seconds:number}>(
      "SELECT * FROM momo_cloud_home_assignments WHERE binding_id=$1 AND cleared_at IS NULL FOR UPDATE",[subject.bindingId])).rows[0];
    if(!assignment || !Object.values(assignment.catalog).flat().length)return null;
    return {subject,accountId:machine.billing_account_id,assignmentId:machine.binding_id,authorizationVersion:machine.access_epoch,cutoff:machine.machine_expires_at,
      assignment:{revision:assignment.revision,catalog:assignment.catalog,credentialQuota:String(assignment.credential_quota),credentialTtlSeconds:assignment.credential_ttl_seconds}};
  }
  let version: number | undefined;
  let cutoff: Date | undefined;
  if (subject.kind === "workspace") {
    if (await lockWorkspaceAuthority(client, subject.workspaceId) !== subject.organizationId) return null;
    await lockModelAssignments(client, subject.organizationId, subject.workspaceId);
    await lockWorkspaceEntitlements(client, subject.workspaceId);
    now = new Date(Math.max(now.getTime(), (await databaseTime(client)).getTime()));
    const binding = (await client.query<{ authorization_version: number }>(`SELECT r.authorization_version FROM momo_runtime_bindings r
      JOIN momo_workspaces w ON w.id = r.workspace_id WHERE r.id = $1 AND r.workspace_id = $2 AND r.organization_id = $3
      AND r.revoked_at IS NULL AND w.status IN ('registered','provisioning','running')`, [subject.bindingId, subject.workspaceId, subject.organizationId])).rows[0];
    version = binding?.authorization_version;
    cutoff = (await activeWorkspaceFeatures(client, subject.workspaceId, now)).get("managedModels");
  } else {
    await lockOrganizations(client, [subject.organizationId]);
    await lockOrganizationMembers(client, subject.organizationId, [subject.userId]);
    await lockDesktopDevices(client, subject.organizationId, subject.userId);
    await lockModelAssignments(client, subject.organizationId, null);
    now = new Date(Math.max(now.getTime(), (await databaseTime(client)).getTime()));
    const device = (await client.query<{ authorization_version: number; credential_expires_at: Date }>(`SELECT d.authorization_version, d.credential_expires_at FROM momo_desktop_devices d
      JOIN momo_memberships m ON m.organization_id = d.organization_id AND m.user_id = d.user_id
      WHERE d.id = $1 AND d.organization_id = $2 AND d.user_id = $3 AND d.revoked_at IS NULL
      AND d.authorization_version = m.authorization_version AND d.credential_expires_at > $4`, [subject.deviceId, subject.organizationId, subject.userId, now])).rows[0];
    version = device?.authorization_version;
    cutoff = device?.credential_expires_at;
  }
  if (!version || !cutoff || cutoff <= now) return null;
  const selected = (await client.query<{ id: string; account_id: string; revision: number; catalog: ModelAssignment["catalog"]; credential_quota: number; credential_ttl_seconds: number }>(`SELECT a.*, b.id AS account_id FROM momo_model_assignments a
    JOIN momo_billing_accounts b ON b.organization_id = a.organization_id JOIN momo_gateway_bindings g ON g.account_id = b.id
    WHERE a.organization_id = $1 AND a.workspace_id IS NOT DISTINCT FROM $2::uuid`, [subject.organizationId, subject.kind === "workspace" ? subject.workspaceId : null])).rows[0];
  if (!selected || !Object.values(selected.catalog).flat().length) return null;
  return { subject, accountId: selected.account_id, assignmentId: selected.id, authorizationVersion: version, cutoff,
    assignment: { revision: selected.revision, catalog: selected.catalog, credentialQuota: String(selected.credential_quota), credentialTtlSeconds: selected.credential_ttl_seconds } };
}

function subjectPredicate(subject: ModelSubject): string {
  if(subject.kind==="cloudHome")return "organization_id IS NULL AND $1::uuid IS NULL AND cloud_home_binding_id=$2 AND EXISTS (SELECT 1 FROM momo_cloud_homes h WHERE h.binding_id=cloud_home_binding_id AND h.machine_id=$3)";
  return subject.kind === "desktop"
    ? "organization_id = $1 AND device_id = $2 AND EXISTS (SELECT 1 FROM momo_desktop_devices d WHERE d.id = device_id AND d.user_id = $3)"
    : "organization_id = $1 AND binding_id = $2 AND EXISTS (SELECT 1 FROM momo_runtime_bindings r WHERE r.id = binding_id AND r.workspace_id = $3::uuid)";
}

function subjectParameters(subject: ModelSubject): Array<string|null> {
  if(subject.kind==="cloudHome")return [null,subject.bindingId,subject.machineId];
  return [subject.organizationId, runtimeSubjectId(subject), subject.kind === "desktop" ? subject.userId : subject.workspaceId];
}

export async function lockSubjectBearers(client: PoolClient, subject: ModelSubject): Promise<void> {
  await client.query(`SELECT id FROM momo_model_bearers WHERE ${subjectPredicate(subject)} AND revoked_at IS NULL
    ${subject.kind === "desktop" ? "AND expires_at > clock_timestamp()" : ""} ORDER BY id FOR UPDATE`, subjectParameters(subject));
}

export async function lockSubjectCredentials(client: PoolClient, subject: ModelSubject, credentialId?: string): Promise<RuntimeCredentialRow[]> {
  return (await client.query<RuntimeCredentialRow>(`SELECT * FROM momo_runtime_credentials WHERE ${subjectPredicate(subject)}
    AND (status IN ('pending','delivered','ready','revoking') OR id = $4::uuid) ORDER BY id FOR UPDATE`, [...subjectParameters(subject), credentialId ?? null])).rows;
}

export function matchesRuntimeAuthority(row: RuntimeCredentialRow, authority: RuntimeAuthority | null, now: Date): authority is RuntimeAuthority {
  const cloud=authority?.subject.kind==="cloudHome" ? authority.subject : null;
  return Boolean(authority && row.create_request && row.organization_id === (authority.subject.kind==="cloudHome" ? null : authority.subject.organizationId) && row.account_id === authority.accountId
    && (row.device_id ?? row.binding_id ?? row.cloud_home_binding_id) === runtimeSubjectId(authority.subject)
    && (!cloud || (row.cloud_home_generation===cloud.generation && row.cloud_home_model_epoch===cloud.modelEpoch))
    && row.assignment_revision === authority.assignment.revision && row.authorization_version === authority.authorizationVersion
    && credentialDeadline(row) > now.getTime());
}

export async function revokeRuntimeCredential(client: PoolClient, row: RuntimeCredentialRow, now: Date): Promise<void> {
  await client.query("UPDATE momo_model_bearers SET revoked_at = $2 WHERE credential_id = $1 AND purpose<>'cloud_home_gateway' AND revoked_at IS NULL", [row.id, now]);
  if(row.cloud_home_binding_id)await client.query("UPDATE momo_cloud_homes SET model_lease_expires_at=NULL WHERE binding_id=$1 AND revoked_at IS NULL",[row.cloud_home_binding_id]);
  const changed = await client.query("UPDATE momo_runtime_credentials SET status = 'revoking', updated_at = $2 WHERE id = $1 AND status IN ('pending','delivered','ready')", [row.id, now]);
  if (changed.rowCount) await enqueueNativeRevocations(client, [row.id]);
  if (row.binding_id) {
    const { rows: [binding] } = await client.query<{ workspace_id: string }>("SELECT workspace_id FROM momo_runtime_bindings WHERE id = $1", [row.binding_id]);
    if (binding) await synchronizeRuntimeGeneration(client, binding.workspace_id, now);
  }
}

export async function scheduleRuntimeCredential(client: PoolClient, subject: ModelSubject, now: Date): Promise<{ status: "ready"; credentialId: string } | { status: "pending" }> {
  const authority = await lockRuntimeAuthority(client, subject, now);
  await lockSubjectBearers(client, subject);
  const credentials = await lockSubjectCredentials(client, subject);
  now = new Date(Math.max(now.getTime(), (await databaseTime(client)).getTime()));
  if (subject.kind === "workspace" && (await client.query(`SELECT c.id FROM momo_runtime_credentials c JOIN momo_runtime_bindings r ON r.id = c.binding_id
    WHERE r.workspace_id = $1 AND c.binding_id <> $2 AND c.status IN ('pending','delivered','ready','revoking') LIMIT 1`, [subject.workspaceId, subject.bindingId])).rowCount) return { status: "pending" };
  const current = credentials.find(row => ["pending", "delivered", "ready", "revoking"].includes(row.status));
  if (current) {
    if (current.status === "revoking") return { status: "pending" };
    if (!matchesRuntimeAuthority(current, authority, now) || runtimeNeedsRenewal(current, authority, now)) {
      await revokeRuntimeCredential(client, current, now);
      return { status: "pending" };
    }
    if (current.status === "ready") return { status: "ready", credentialId: current.id };
    if (current.status === "pending") {
      const failure = (await client.query<{ last_error: string | null }>("SELECT last_error FROM momo_runtime_jobs WHERE credential_id = $1 AND kind = 'provision' AND completed_at IS NULL ORDER BY created_at DESC,id DESC LIMIT 1", [current.id])).rows[0];
      if (failure?.last_error === "key_limit_reached") throw new PlatformError(503, "runtime_key_limit_reached", "网关模型密钥数量已达上限，请联系管理员。");
    }
    return { status: "pending" };
  }
  if (!authority) return { status: "pending" };
  const expiresAt = Math.floor(Math.min(now.getTime() + authority.assignment.credentialTtlSeconds * 1000, authority.cutoff.getTime()) / 1000);
  if (expiresAt * 1000 <= now.getTime()) return { status: "pending" };
  const id = randomUUID(), operationId = randomUUID();
  const previous = (await client.query<{ gateway_key_id: string; unavailable: boolean }>(`SELECT c.gateway_key_id,
    EXISTS (SELECT 1 FROM momo_runtime_jobs j WHERE j.credential_id = c.id AND j.kind = 'provision' AND j.last_error = 'delivery_unavailable') AS unavailable
    FROM momo_runtime_credentials c
    WHERE ${subject.kind === "desktop" ? "c.device_id" : subject.kind==="cloudHome" ? "c.cloud_home_binding_id" : "c.binding_id"} = $1 AND c.status = 'revoked' AND c.gateway_key_id IS NOT NULL
    ORDER BY c.created_at DESC,c.id DESC LIMIT 1`, [runtimeSubjectId(subject)])).rows[0];
  const createRequest: RuntimeCreateRequest = { accountId: authority.accountId, operationId, creatorId: `runtime:${id}`, name: `runtime-${id}`, models: [...new Set(Object.values(authority.assignment.catalog).flat())].sort(), expiresAt, quota: authority.assignment.credentialQuota, ...(previous?.unavailable ? { replacesKeyId: previous.gateway_key_id } : {}) };
  await client.query(`INSERT INTO momo_runtime_credentials(id,account_id,organization_id,device_id,binding_id,assignment_revision,authorization_version,operation_id,expires_at,authority_expires_at,status,create_request,cloud_home_binding_id,cloud_home_generation,cloud_home_model_epoch)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9),$10,'pending',$11,$12,$13,$14)`, [id, authority.accountId, subject.kind==="cloudHome"?null:subject.organizationId,
    subject.kind === "desktop" ? subject.deviceId : null, subject.kind === "workspace" ? subject.bindingId : null, authority.assignment.revision,
    authority.authorizationVersion, operationId, expiresAt, subject.kind === "workspace" ? authority.cutoff : null, createRequest,
    subject.kind==="cloudHome"?subject.bindingId:null,subject.kind==="cloudHome"?subject.generation:null,subject.kind==="cloudHome"?subject.modelEpoch:null]);
  await client.query("INSERT INTO momo_runtime_jobs(id,kind,credential_id,dedupe_key) VALUES ($1,'provision',$2,$3)", [randomUUID(), id, `provision:${id}`]);
  return { status: "pending" };
}

export async function ensureRuntimeCredential(pool: Pool, _gateway: NewApiGateway, subject: ModelSubject): Promise<{ status: "ready"; credentialId: string } | { status: "pending" }> {
  return transaction(pool, async client => scheduleRuntimeCredential(client, subject, await databaseTime(client)));
}

function bearerContext(id: string, subject: Extract<ModelSubject, { kind: "workspace" }>, expiresAt: Date) {
  return { version: 1 as const, purpose: "workspace_gateway", subjectId: subject.bindingId, keyId: id, operationId: id, expiresAt: Math.floor(expiresAt.getTime() / 1000) };
}

export async function readWorkspaceModelBearer(client: PoolClient, { subject, secretKey, now }: { subject: Extract<ModelSubject, { kind: "workspace" }>; secretKey: Buffer; now: Date }): Promise<{ bearerId: string; credentialId: string; token: string; expiresAt: Date } | null> {
  const authority = await lockRuntimeAuthority(client, subject, now);
  await lockSubjectBearers(client, subject);
  const credentials = await lockSubjectCredentials(client, subject);
  now = new Date(Math.max(now.getTime(), (await databaseTime(client)).getTime()));
  const bearer = (await client.query<{ id: string; credential_id: string; sealed_value: string; token_hash: string; expires_at: Date; authority_expires_at: Date; authorization_version: number; assignment_id: string; assignment_revision: number }>(`SELECT * FROM momo_model_bearers
    WHERE binding_id = $1 AND purpose = 'workspace_gateway' AND revoked_at IS NULL`, [subject.bindingId])).rows[0];
  const credential = credentials.find(row => row.id === bearer?.credential_id);
  if (!authority || !bearer || !credential || credential.status !== "ready" || !matchesRuntimeAuthority(credential, authority, now)
    || bearer.authorization_version !== authority.authorizationVersion || bearer.assignment_id !== authority.assignmentId || bearer.assignment_revision !== authority.assignment.revision
    || Math.min(bearer.expires_at.getTime(), bearer.authority_expires_at.getTime(), credentialDeadline(credential), authority.cutoff.getTime()) <= now.getTime()) return null;
  const token = openRuntimeSecret(secretKey, bearerContext(bearer.id, subject, bearer.expires_at), bearer.sealed_value);
  if (hashRuntimeToken(token) !== bearer.token_hash) throw denied();
  return { bearerId: bearer.id, credentialId: credential.id, token, expiresAt: new Date(Math.min(bearer.expires_at.getTime(), bearer.authority_expires_at.getTime(), credentialDeadline(credential), authority.cutoff.getTime())) };
}

export async function ensureWorkspaceModelBearer({ pool, gateway, secretKey, subject, now }: { pool: Pool; gateway: NewApiGateway; secretKey: Buffer; subject: Extract<ModelSubject, { kind: "workspace" }>; now?: () => Date }): Promise<{ status: "ready"; bearerId: string } | { status: "pending" }> {
  void gateway;
  return transaction(pool, async client => {
    let time = now ? now() : await databaseTime(client);
    const result = await scheduleRuntimeCredential(client, subject, time);
    if (result.status !== "ready") return result;
    time = new Date(Math.max(time.getTime(), (await databaseTime(client)).getTime()));
    const current = await readWorkspaceModelBearer(client, { subject, secretKey, now: time });
    if (current) return { status: "ready", bearerId: current.bearerId };
    const authority = await lockRuntimeAuthority(client, subject, time);
    const credential = (await lockSubjectCredentials(client, subject)).find(row => row.id === result.credentialId);
    if (!credential || credential.status !== "ready" || !matchesRuntimeAuthority(credential, authority, time)) return { status: "pending" };
    await client.query("UPDATE momo_model_bearers SET revoked_at = $2 WHERE binding_id = $1 AND revoked_at IS NULL", [subject.bindingId, time]);
    const id = randomUUID(), token = `omb_workspace_${randomBytes(32).toString("base64url")}`;
    const expiresAt = new Date(Math.floor(Math.min(time.getTime() + 3600_000, authority.cutoff.getTime(), credentialDeadline(credential)) / 1000) * 1000);
    await client.query(`INSERT INTO momo_model_bearers(id,purpose,organization_id,binding_id,token_hash,sealed_value,expires_at,authority_expires_at,authorization_version,assignment_id,assignment_revision,credential_id)
      VALUES ($1,'workspace_gateway',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [id, subject.organizationId, subject.bindingId, hashRuntimeToken(token), sealRuntimeSecret(secretKey, bearerContext(id, subject, expiresAt), token), expiresAt, authority.cutoff, authority.authorizationVersion, authority.assignmentId, authority.assignment.revision, credential.id]);
    await synchronizeRuntimeGeneration(client, subject.workspaceId, time);
    return { status: "ready", bearerId: id };
  });
}

export async function withRuntimeKey<T>({ pool, secretKey, authorization, run }: { pool: Pool; secretKey: Buffer; authorization: AuthorizedModelSubject; run: (secret: string) => Promise<T> }): Promise<T> {
  const secret = await transaction(pool, async client => {
    const { subject } = authorization;
    const authority = await lockRuntimeAuthority(client, subject, await databaseTime(client));
    await lockSubjectBearers(client, subject);
    const credentials = await lockSubjectCredentials(client, subject, authorization.credentialId);
    const now = await databaseTime(client);
    const credential = credentials.find(row => row.id === authorization.credentialId);
    const bearer = (await client.query<{ credential_id: string | null; assignment_id: string | null; assignment_revision: number | null; authorization_version: number | null;cloud_home_generation:number|null;cloud_home_model_epoch:number|null }>(`SELECT * FROM momo_model_bearers WHERE id = $1 AND organization_id IS NOT DISTINCT FROM $2::uuid
      AND ${subject.kind === "desktop" ? "device_id" : subject.kind==="cloudHome"?"cloud_home_binding_id":"binding_id"} = $3 AND purpose = $4 AND revoked_at IS NULL
      AND LEAST(expires_at, COALESCE(authority_expires_at, expires_at)) > $5`, [authorization.bearerId, subject.kind==="cloudHome"?null:subject.organizationId, runtimeSubjectId(subject), subject.kind === "desktop" ? "desktop_gateway" : subject.kind==="cloudHome"?"cloud_home_gateway":"workspace_gateway", now])).rows[0];
    if (!credential || !bearer || credential.status !== "ready" || !matchesRuntimeAuthority(credential, authority, now)
      || authority.cutoff <= now || authority.accountId !== authorization.billingAccountId || JSON.stringify(authority.assignment) !== JSON.stringify(authorization.assignment)
      || (subject.kind === "workspace" && (bearer.credential_id !== credential.id || bearer.assignment_id !== authority.assignmentId || bearer.assignment_revision !== authority.assignment.revision || bearer.authorization_version !== authority.authorizationVersion))) throw denied();
    if(subject.kind==="cloudHome"){
      if(bearer.credential_id!==credential.id || bearer.assignment_revision!==authority.assignment.revision || bearer.cloud_home_generation!==subject.generation || bearer.cloud_home_model_epoch!==subject.modelEpoch)throw denied();
      if(!(await client.query("SELECT binding_id FROM momo_cloud_homes WHERE binding_id=$1 AND generation=$2 AND model_epoch=$3 AND revoked_at IS NULL AND model_lease_expires_at>clock_timestamp() AND machine_expires_at>clock_timestamp()",[subject.bindingId,subject.generation,subject.modelEpoch])).rowCount)throw denied();
      const allowed=[...new Set(Object.values(authority.assignment.catalog).flat())].sort();
      if(JSON.stringify(credential.create_request?.models)!==JSON.stringify(allowed))throw denied();
    }
    if (subject.kind === "workspace" && !(await client.query("SELECT id FROM momo_workspaces WHERE id = $1 AND status = 'running'", [subject.workspaceId])).rowCount) throw denied();
    return openRuntimeSecret(secretKey, runtimeKeyContext(credential), credential.sealed_key!);
  });
  return run(secret);
}
