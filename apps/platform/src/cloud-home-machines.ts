import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { CloudHomeStatus, CloudHomeSummary } from "@momo/platform-contracts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { hashRuntimeToken, listAssignedModels, queueRuntimeRevocations, validateModelAssignment } from "./model-access.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";
import { openRuntimeSecret, sealRuntimeSecret } from "./runtime-secrets.ts";

const machineId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/);
const generation = z.number().int().positive().max(2147483646);
const token = z.string().regex(/^mch_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const bootstrapSecret = z.string().min(32).max(256).regex(/^[\x21-\x7e]+$/);
const registrationFields = { machineId, publicOrigin: z.string().max(253), machineToken: token, bootstrapSecret };
const registration = z.discriminatedUnion("role", [
  z.strictObject({ ...registrationFields, role: z.literal("home"), ownerUserId: z.string().min(1).max(256) }),
  z.strictObject({ ...registrationFields, role: z.literal("team"), organizationId: z.uuid(), teamId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/) }),
]);
const mutation = { machineId, expectedGeneration: generation };
const assignmentMutation = { ...mutation, expectedModelEpoch: generation };

export const cloudHomeInputs = {
  register: registration,
  rotate: z.strictObject({ ...mutation, machineToken: token, bootstrapSecret }),
  revoke: z.strictObject(mutation),
  "set-models": z.strictObject({ ...assignmentMutation, assignment: z.unknown().refine(value => value !== undefined) }),
  "clear-models": z.strictObject(assignmentMutation),
  status: z.strictObject({ machineId }),
};

interface MachineRow {
  machine_id: string; binding_id: string; role: "home" | "team"; public_origin: string;
  owner_user_id: string | null; organization_id: string | null; team_id: string | null; billing_account_id: string;
  machine_token_hash: string; bootstrap_secret: string; bootstrap_secret_hash: string; signing_operation_id: string;
  generation: number; access_epoch: number; model_epoch: number; last_rotation_from_generation: number | null;
  machine_expires_at: Date; revoked_at: Date | null;
}

function invalid(): PlatformError { return new PlatformError(400, "invalid_cloud_home", "请检查 Cloud home 的登记参数。"); }
function changed(): PlatformError { return new PlatformError(409, "cloud_home_changed", "Cloud home 已变更，请重新读取状态。"); }
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw invalid();
  return result.data;
}

export function cloudHomeOrigin(value: string, zone: string): string {
  const dns = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!dns.test(zone) || zone.length > 253) throw invalid();
  let url: URL;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.origin !== value || url.protocol !== "https:" || !dns.test(url.hostname)
    || !(url.hostname === zone || url.hostname.endsWith(`.${zone}`))) throw invalid();
  return value;
}

export function cloudHomeSigningContext(row: Pick<MachineRow, "binding_id" | "signing_operation_id" | "machine_expires_at">) {
  return { version: 1 as const, purpose: "cloud-home-pairing", subjectId: row.binding_id, keyId: "bootstrap", operationId: row.signing_operation_id, expiresAt: Math.floor(row.machine_expires_at.getTime()/1000) };
}

function matchesSecret(row: MachineRow, secretKey: Uint8Array, secret: string): boolean {
  try { return hashRuntimeToken(secret) === row.bootstrap_secret_hash && openRuntimeSecret(secretKey, cloudHomeSigningContext(row), row.bootstrap_secret) === secret; }
  catch { return false; }
}

async function machineStatus(db: Pool | PoolClient, id: string): Promise<CloudHomeStatus> {
  const result = await db.query<MachineRow & { state: CloudHomeSummary["state"]; models: CloudHomeSummary["models"] }>(`SELECT h.*,
    CASE WHEN h.revoked_at IS NOT NULL THEN 'revoked' WHEN h.machine_expires_at > clock_timestamp() AND h.last_seen_at IS NOT NULL THEN 'active' ELSE 'registered' END AS state,
    CASE WHEN a.binding_id IS NULL OR a.cleared_at IS NOT NULL THEN 'unconfigured'
      WHEN h.revoked_at IS NOT NULL OR h.machine_expires_at <= clock_timestamp() OR g.account_id IS NULL THEN 'unavailable'
      WHEN EXISTS (SELECT 1 FROM momo_runtime_credentials c WHERE c.cloud_home_binding_id=h.binding_id
        AND c.cloud_home_generation=h.generation AND c.cloud_home_model_epoch=h.model_epoch AND c.assignment_revision=a.revision
        AND c.status='ready' AND c.expires_at > clock_timestamp()) AND h.model_lease_expires_at > clock_timestamp() THEN 'ready'
      ELSE 'pending' END AS models
    FROM momo_cloud_homes h LEFT JOIN momo_cloud_home_assignments a ON a.binding_id=h.binding_id
    LEFT JOIN momo_gateway_bindings g ON g.account_id=h.billing_account_id WHERE h.machine_id=$1`, [id]);
  const row = result.rows[0];
  if (!row) throw new PlatformError(404, "cloud_home_not_found", "Cloud home 不存在。");
  return { machineId: row.machine_id, role: row.role, publicOrigin: row.public_origin, organizationId: row.organization_id,
    state: row.state, generation: row.generation, models: row.models, modelEpoch: row.model_epoch };
}

export function cloudHomeStatus(pool: Pool | PoolClient, input: unknown): Promise<CloudHomeStatus> {
  return machineStatus(pool, parse(cloudHomeInputs.status, input).machineId);
}

async function summary(client: PoolClient, id: string): Promise<CloudHomeSummary> {
  const status = await machineStatus(client, id);
  return { machineId: status.machineId, role: status.role, publicOrigin: status.publicOrigin, organizationId: status.organizationId,
    state: status.state, generation: status.generation, models: status.models };
}

async function lockOwner(client: PoolClient, owner: { organization_id: string | null; owner_user_id: string | null }, intent: "active" | "revocation" = "active"): Promise<void> {
  if (owner.organization_id) {
    if (!(await client.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [owner.organization_id])).rowCount) throw invalid();
  } else {
    const row = (await client.query<{ emailVerified: boolean }>('SELECT "emailVerified" FROM "user" WHERE id=$1 FOR UPDATE', [owner.owner_user_id])).rows[0];
    if (!row || (!row.emailVerified && intent === "active")) throw invalid();
  }
}

async function lockMachine(client: PoolClient, id: string, intent: "active" | "revocation" = "active"): Promise<MachineRow> {
  const initial = (await client.query<MachineRow>("SELECT * FROM momo_cloud_homes WHERE machine_id=$1", [id])).rows[0];
  if (!initial) throw new PlatformError(404, "cloud_home_not_found", "Cloud home 不存在。");
  await lockOwner(client, initial, intent);
  await client.query("SELECT id FROM momo_billing_accounts WHERE id=$1 FOR SHARE", [initial.billing_account_id]);
  const row = (await client.query<MachineRow>("SELECT * FROM momo_cloud_homes WHERE machine_id=$1 FOR UPDATE", [id])).rows[0];
  const account = await client.query("SELECT id FROM momo_billing_accounts WHERE id=$1 AND owner_user_id IS NOT DISTINCT FROM $2 AND organization_id IS NOT DISTINCT FROM $3", [row.billing_account_id,row.owner_user_id,row.organization_id]);
  if (!account.rowCount) throw new PlatformError(409, "cloud_home_owner_changed", "Cloud home 所有权需要人工处理。");
  return row;
}

function requireCurrent(row: MachineRow, expectedGeneration: number, expectedModelEpoch?: number): void {
  if (row.revoked_at || row.generation !== expectedGeneration || (expectedModelEpoch !== undefined && row.model_epoch !== expectedModelEpoch)) throw changed();
}

async function audit(client: PoolClient, bindingId: string, event: string, actorId: string | null = null): Promise<void> {
  await client.query(`INSERT INTO momo_cloud_home_audit(id,binding_id,actor_user_id,event,generation,model_epoch,assignment_revision)
    SELECT $1,h.binding_id,$2,$3,h.generation,h.model_epoch,a.revision FROM momo_cloud_homes h
    LEFT JOIN momo_cloud_home_assignments a ON a.binding_id=h.binding_id WHERE h.binding_id=$4`, [randomUUID(),actorId,event,bindingId]);
}

async function cutOffModels(client: PoolClient, bindingId: string): Promise<void> {
  await client.query("SELECT id FROM momo_model_bearers WHERE cloud_home_binding_id=$1 AND revoked_at IS NULL ORDER BY id FOR UPDATE", [bindingId]);
  await client.query("UPDATE momo_model_bearers SET revoked_at=clock_timestamp() WHERE cloud_home_binding_id=$1 AND revoked_at IS NULL", [bindingId]);
  await queueRuntimeRevocations(client, null, { kind: "cloud_home", bindingId });
}

export async function registerCloudHome(pool: Pool, input: unknown, secretKey: Uint8Array, options: { zone: string }): Promise<CloudHomeSummary> {
  const value = parse(registration, input);
  if (value.role === "team" && value.teamId === value.organizationId) throw invalid();
  cloudHomeOrigin(value.publicOrigin, options.zone);
  if (secretKey.length !== 32) throw invalid();
  try {
    return await transaction(pool, async client => {
      const owner = { owner_user_id: value.role === "home" ? value.ownerUserId : null, organization_id: value.role === "team" ? value.organizationId : null };
      await lockOwner(client, owner);
      const existing = (await client.query<MachineRow>("SELECT * FROM momo_cloud_homes WHERE machine_id=$1 FOR UPDATE", [value.machineId])).rows[0];
      if (existing) {
        if (existing.revoked_at || existing.generation !== 1 || existing.role !== value.role || existing.public_origin !== value.publicOrigin
          || existing.owner_user_id !== owner.owner_user_id || existing.organization_id !== owner.organization_id
          || existing.team_id !== (value.role === "team" ? value.teamId : null) || existing.machine_token_hash !== hashRuntimeToken(value.machineToken)
          || !matchesSecret(existing, secretKey, value.bootstrapSecret)) throw changed();
        return summary(client, value.machineId);
      }
      if (owner.owner_user_id) await client.query("INSERT INTO momo_billing_accounts(id,owner_user_id) VALUES ($1,$2) ON CONFLICT(owner_user_id) DO NOTHING", [randomUUID(),owner.owner_user_id]);
      const account = (await client.query<{ id: string }>("SELECT id FROM momo_billing_accounts WHERE owner_user_id IS NOT DISTINCT FROM $1 AND organization_id IS NOT DISTINCT FROM $2 FOR SHARE", [owner.owner_user_id,owner.organization_id])).rows[0];
      if (!account) throw invalid();
      const expiry = (await client.query<{ expiry: Date }>("SELECT date_trunc('milliseconds',clock_timestamp()+interval '90 days') AS expiry")).rows[0].expiry;
      const binding = randomUUID(), operation = randomUUID();
      const sealed = sealRuntimeSecret(secretKey, { version: 1, purpose: "cloud-home-pairing", subjectId: binding, keyId: "bootstrap", operationId: operation, expiresAt: Math.floor(expiry.getTime()/1000) }, value.bootstrapSecret);
      await client.query(`INSERT INTO momo_cloud_homes(machine_id,binding_id,role,public_origin,owner_user_id,organization_id,team_id,billing_account_id,machine_token_hash,bootstrap_secret,bootstrap_secret_hash,signing_operation_id,machine_expires_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [value.machineId,binding,value.role,value.publicOrigin,owner.owner_user_id,owner.organization_id,value.role === "team" ? value.teamId : null,account.id,hashRuntimeToken(value.machineToken),sealed,hashRuntimeToken(value.bootstrapSecret),operation,expiry]);
      await audit(client,binding,"registered");
      return summary(client,value.machineId);
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "23505") throw changed();
    throw error;
  }
}

export async function rotateCloudHome(pool: Pool, input: unknown, secretKey: Uint8Array): Promise<CloudHomeSummary> {
  const value = parse(cloudHomeInputs.rotate,input);
  return transaction(pool,async client => {
    const row = await lockMachine(client,value.machineId);
    const matches = matchesSecret(row,secretKey,value.bootstrapSecret);
    if (!row.revoked_at && row.generation === value.expectedGeneration+1 && row.last_rotation_from_generation === value.expectedGeneration
      && row.machine_token_hash === hashRuntimeToken(value.machineToken) && matches) return summary(client,value.machineId);
    requireCurrent(row,value.expectedGeneration);
    if (!matches) throw new PlatformError(409,"cloud_home_bootstrap_rollout_required","更换 Cloud home 根密钥需要协调运行时部署。");
    if (row.machine_token_hash === hashRuntimeToken(value.machineToken)) throw invalid();
    const expiry = (await client.query<{ expiry: Date }>("SELECT date_trunc('milliseconds',clock_timestamp()+interval '90 days') AS expiry")).rows[0].expiry;
    const operation = randomUUID();
    const sealed = sealRuntimeSecret(secretKey,{ ...cloudHomeSigningContext(row),operationId:operation,expiresAt:Math.floor(expiry.getTime()/1000) },value.bootstrapSecret);
    await client.query(`UPDATE momo_cloud_homes SET machine_token_hash=$2,bootstrap_secret=$3,signing_operation_id=$4,machine_expires_at=$5,
      last_rotation_from_generation=generation,generation=generation+1,access_epoch=access_epoch+1,model_epoch=model_epoch+1,last_seen_at=NULL,model_lease_expires_at=NULL WHERE binding_id=$1`,
    [row.binding_id,hashRuntimeToken(value.machineToken),sealed,operation,expiry]);
    await cutOffModels(client,row.binding_id);
    await audit(client,row.binding_id,"rotated");
    return summary(client,value.machineId);
  });
}

export async function revokeCloudHome(pool: Pool, input: unknown): Promise<CloudHomeSummary> {
  const value = parse(cloudHomeInputs.revoke,input);
  return transaction(pool,async client => {
    const row = await lockMachine(client,value.machineId,"revocation");
    requireCurrent(row,value.expectedGeneration);
    await client.query(`UPDATE momo_cloud_homes SET revoked_at=clock_timestamp(),generation=generation+1,access_epoch=access_epoch+1,model_epoch=model_epoch+1,
      model_lease_expires_at=NULL,last_rotation_from_generation=NULL WHERE binding_id=$1`,[row.binding_id]);
    await cutOffModels(client,row.binding_id);
    await audit(client,row.binding_id,"revoked");
    return summary(client,value.machineId);
  });
}

export async function setCloudHomeAssignment(pool: Pool,input: unknown,gateway: Pick<NewApiGateway,"listModels">): Promise<CloudHomeSummary> {
  const value = parse(cloudHomeInputs["set-models"],input);
  const assignment = validateModelAssignment(value.assignment);
  const initial = await transaction(pool,async client => {
    const row = await lockMachine(client,value.machineId);
    requireCurrent(row,value.expectedGeneration,value.expectedModelEpoch);
    const wallet = (await client.query<{ wallet_id: string }>("SELECT wallet_id FROM momo_gateway_bindings WHERE account_id=$1",[row.billing_account_id])).rows[0];
    if (!wallet) throw new PlatformError(409,"cloud_home_wallet_unavailable","请先启用对应的钱包。");
    return { row,wallet };
  });
  const catalog = await listAssignedModels(gateway,initial.row.billing_account_id,assignment);
  if (JSON.stringify(catalog) !== JSON.stringify(assignment.catalog)) throw new PlatformError(409,"cloud_home_model_unavailable","分配的模型尚未在钱包中可用。");
  return transaction(pool,async client => {
    const row = await lockMachine(client,value.machineId);
    requireCurrent(row,value.expectedGeneration,value.expectedModelEpoch);
    const wallet = (await client.query<{ wallet_id: string }>("SELECT wallet_id FROM momo_gateway_bindings WHERE account_id=$1 FOR SHARE",[row.billing_account_id])).rows[0];
    if (row.binding_id !== initial.row.binding_id || !wallet || wallet.wallet_id !== initial.wallet.wallet_id) throw changed();
    await client.query(`INSERT INTO momo_cloud_home_assignments(binding_id,revision,catalog,credential_quota,credential_ttl_seconds) VALUES ($1,1,$2,$3,$4)
      ON CONFLICT(binding_id) DO UPDATE SET revision=momo_cloud_home_assignments.revision+1,catalog=EXCLUDED.catalog,
      credential_quota=EXCLUDED.credential_quota,credential_ttl_seconds=EXCLUDED.credential_ttl_seconds,cleared_at=NULL,updated_at=clock_timestamp()`,
    [row.binding_id,assignment.catalog,assignment.credentialQuota,assignment.credentialTtlSeconds]);
    await client.query("UPDATE momo_cloud_homes SET model_epoch=model_epoch+1,model_lease_expires_at=NULL,last_rotation_from_generation=NULL WHERE binding_id=$1",[row.binding_id]);
    await cutOffModels(client,row.binding_id);
    await audit(client,row.binding_id,"models_set");
    return summary(client,value.machineId);
  });
}

export async function clearCloudHomeAssignment(pool: Pool,input: unknown): Promise<CloudHomeSummary> {
  const value = parse(cloudHomeInputs["clear-models"],input);
  return transaction(pool,async client => {
    const row = await lockMachine(client,value.machineId);
    requireCurrent(row,value.expectedGeneration,value.expectedModelEpoch);
    await client.query("UPDATE momo_cloud_home_assignments SET revision=revision+1,cleared_at=clock_timestamp(),updated_at=clock_timestamp() WHERE binding_id=$1 AND cleared_at IS NULL",[row.binding_id]);
    await client.query("UPDATE momo_cloud_homes SET model_epoch=model_epoch+1,model_lease_expires_at=NULL,last_rotation_from_generation=NULL WHERE binding_id=$1",[row.binding_id]);
    await cutOffModels(client,row.binding_id);
    await audit(client,row.binding_id,"models_cleared");
    return summary(client,value.machineId);
  });
}

export async function invalidateOrganizationCloudHomes(client: PoolClient,organizationId: string,change: { actorId: string }): Promise<void> {
  const machines = (await client.query<{ binding_id: string }>("SELECT binding_id FROM momo_cloud_homes WHERE organization_id=$1 AND revoked_at IS NULL ORDER BY binding_id FOR UPDATE",[organizationId])).rows;
  for (const row of machines) {
    await client.query("UPDATE momo_cloud_homes SET access_epoch=access_epoch+1,model_epoch=model_epoch+1,model_lease_expires_at=NULL,last_rotation_from_generation=NULL WHERE binding_id=$1",[row.binding_id]);
    await cutOffModels(client,row.binding_id);
    await audit(client,row.binding_id,"member_changed",change.actorId);
  }
}
