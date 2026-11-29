import type { Pool, PoolClient } from "pg";
import type { ModelSubject } from "@momo/platform-contracts";
import { transaction } from "./database.ts";
import { enqueueNativeRevocations } from "./model-access.ts";
import { NewApiGatewayError } from "./new-api-gateway.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";
import { sealRuntimeSecret } from "./runtime-secrets.ts";
import { synchronizeRuntimeGeneration } from "./runtime-generation.ts";
import { databaseTime } from "./workspace-access.ts";
import { scheduleRuntimeCredential, lockRuntimeAuthority, lockSubjectBearers, lockSubjectCredentials, matchesRuntimeAuthority, revokeRuntimeCredential, runtimeKeyContext, runtimeNeedsRenewal } from "./runtime-credentials.ts";
import type { RuntimeAuthority, RuntimeCredentialRow } from "./runtime-credentials.ts";
import { cloudHomeSubject } from "./cloud-home-authority.ts";
import type { CloudHomeMachine } from "./cloud-home-authority.ts";

type RuntimeJobClaim = Readonly<{ jobId: string; attempts: number; leaseUntil: string }>;
interface JobRow { id: string; kind: string; credential_id: string; attempts: number; lease_text: string }
class RuntimeRequestUnavailable extends Error {
  constructor() { super("Runtime original create request unavailable."); this.name = "RuntimeRequestUnavailable"; }
}
interface LockedJob { client: PoolClient; row: RuntimeCredentialRow; subject: ModelSubject; authority: RuntimeAuthority | null; now: Date; kind: string }
const fence = `EXISTS (SELECT 1 FROM momo_runtime_jobs j WHERE j.id = $1 AND j.attempts = $2 AND j.lease_until = $3::timestamptz AND j.completed_at IS NULL AND j.lease_until > clock_timestamp())`;
const claimValues = (claim: RuntimeJobClaim) => [claim.jobId, claim.attempts, claim.leaseUntil];

async function credentialSubject(pool: Pool, credentialId: string): Promise<ModelSubject | null> {
  const row = (await pool.query<{ organization_id: string; device_id: string | null; user_id: string | null; binding_id: string | null; workspace_id: string | null;cloud_home_binding_id:string|null }>(`SELECT c.organization_id,c.device_id,d.user_id,c.binding_id,r.workspace_id,c.cloud_home_binding_id FROM momo_runtime_credentials c
    LEFT JOIN momo_desktop_devices d ON d.id = c.device_id LEFT JOIN momo_runtime_bindings r ON r.id = c.binding_id WHERE c.id = $1`, [credentialId])).rows[0];
  if (!row) return null;
  if(row.cloud_home_binding_id){
    const machine=(await pool.query<CloudHomeMachine>("SELECT binding_id,machine_id,generation,model_epoch,role,owner_user_id,organization_id,team_id FROM momo_cloud_homes WHERE binding_id=$1",[row.cloud_home_binding_id])).rows[0];
    return machine?cloudHomeSubject(machine):null;
  }
  return row.device_id && row.user_id ? { kind: "desktop", organizationId: row.organization_id, userId: row.user_id, deviceId: row.device_id }
    : row.binding_id && row.workspace_id ? { kind: "workspace", organizationId: row.organization_id, workspaceId: row.workspace_id, bindingId: row.binding_id } : null;
}

export function createRuntimeJobWorker({ pool, gateway, secretKey, now: clock }: { pool: Pool; gateway: NewApiGateway; secretKey: Buffer; now?: () => Date }): { runOnce(): Promise<number>; start(): () => void } {
  const currentTime = async (client: PoolClient) => clock ? clock() : databaseTime(client);

  async function mutate<T>(claim: RuntimeJobClaim, credentialId: string, run: (locked: LockedJob) => Promise<T>): Promise<T | null> {
    const subject = await credentialSubject(pool, credentialId);
    if (!subject) return null;
    return transaction(pool, async client => {
      const authority = await lockRuntimeAuthority(client, subject, await currentTime(client));
      await lockSubjectBearers(client, subject);
      const row = (await lockSubjectCredentials(client, subject, credentialId)).find(value => value.id === credentialId);
      const job = (await client.query<JobRow>(`SELECT *,lease_until::text AS lease_text FROM momo_runtime_jobs WHERE id = $1 ORDER BY id FOR UPDATE`, [claim.jobId])).rows[0];
      if (!row || !job || job.credential_id !== credentialId || !(await client.query(`SELECT 1 WHERE ${fence}`, claimValues(claim))).rowCount) return null;
      const now = await currentTime(client);
      const result = await run({ client, row, subject, authority, now, kind: job.kind });
      if (subject.kind === "workspace") await synchronizeRuntimeGeneration(client, subject.workspaceId, now);
      return result;
    });
  }

  async function updateCredential(locked: LockedJob, claim: RuntimeJobClaim, set: string, values: unknown[] = []): Promise<void> {
    const result = await locked.client.query(`UPDATE momo_runtime_credentials SET ${set},updated_at = clock_timestamp() WHERE id = $4 AND ${fence}`, [...claimValues(claim), locked.row.id, ...values]);
    if (result.rowCount !== 1) throw new Error("Runtime lease lost.");
  }

  async function complete(locked: LockedJob, claim: RuntimeJobClaim, errorCode: string | null = null): Promise<void> {
    const result = await locked.client.query(`UPDATE momo_runtime_jobs SET completed_at = clock_timestamp(), lease_until = NULL,last_error = $4 WHERE id = $1 AND attempts = $2 AND lease_until = $3::timestamptz AND completed_at IS NULL AND lease_until > clock_timestamp()`, [...claimValues(claim), errorCode]);
    if (result.rowCount !== 1) throw new Error("Runtime lease lost.");
  }

  async function persistDeliveredRuntimeKey(claim: RuntimeJobClaim, credentialId: string, delivery: Awaited<ReturnType<NewApiGateway["deliverKey"]>>): Promise<boolean> {
    return await mutate(claim, credentialId, async locked => {
      if (locked.row.status === "revoked" || locked.row.status === "failed") { await complete(locked, claim); return false; }
      if (delivery.keyId !== locked.row.gateway_key_id || delivery.expiresAt * 1000 <= locked.now.getTime()) throw new NewApiGatewayError("delivery_unavailable");
      const sealed = sealRuntimeSecret(secretKey, runtimeKeyContext(locked.row), delivery.secret);
      const valid = locked.row.status === "pending" && matchesRuntimeAuthority(locked.row, locked.authority, locked.now) && locked.authority.cutoff > locked.now;
      await updateCredential(locked, claim, "sealed_key = $5,status = $6", [sealed, valid ? "delivered" : "revoking"]);
      if (!valid) { await enqueueNativeRevocations(locked.client, [credentialId]); await complete(locked, claim); }
      return valid;
    }) ?? false;
  }

  async function markRuntimeCredentialReady(claim: RuntimeJobClaim, credentialId: string): Promise<void> {
    await mutate(claim, credentialId, async locked => {
      if (locked.row.status === "revoked" || locked.row.status === "failed") { await complete(locked, claim); return; }
      const valid = locked.row.status === "delivered" && matchesRuntimeAuthority(locked.row, locked.authority, locked.now) && locked.authority.cutoff > locked.now;
      await updateCredential(locked, claim, "status = $5", [valid ? "ready" : "revoking"]);
      if (!valid) await enqueueNativeRevocations(locked.client, [credentialId]);
      await complete(locked, claim);
    });
  }

  async function fail(claim: RuntimeJobClaim, credentialId: string, error: unknown): Promise<void> {
    await mutate(claim, credentialId, async locked => {
      const delay = [1, 5, 30, 60][Math.min(claim.attempts - 1, 3)];
      const code = error instanceof NewApiGatewayError ? error.code : error instanceof RuntimeRequestUnavailable ? "runtime_request_missing" : "unavailable";
      const result = await locked.client.query(`UPDATE momo_runtime_jobs SET next_attempt_at = clock_timestamp() + $4 * interval '1 second', lease_until = NULL,last_error = $5
        WHERE id = $1 AND attempts = $2 AND lease_until = $3::timestamptz AND completed_at IS NULL AND lease_until > clock_timestamp()`, [...claimValues(claim), delay, code]);
      if (result.rowCount !== 1) throw new Error("Runtime lease lost.");
    });
  }

  async function processJob(job: JobRow): Promise<void> {
    const claim: RuntimeJobClaim = Object.freeze({ jobId: job.id, attempts: job.attempts, leaseUntil: job.lease_text });
    const initial = await mutate(claim, job.credential_id, async locked => {
      if (locked.row.status === "revoked" || locked.row.status === "failed") { await complete(locked, claim); return null; }
      if (locked.kind === "revoke" && locked.row.status !== "revoking") {
        await updateCredential(locked, claim, "status = 'revoking'");
        await locked.client.query(`UPDATE momo_model_bearers SET revoked_at = clock_timestamp() WHERE credential_id = $4 AND purpose<>'cloud_home_gateway' AND revoked_at IS NULL AND ${fence}`, [...claimValues(claim), locked.row.id]);
      }
      if (locked.kind !== "revoke" && (locked.row.status === "revoking" || !matchesRuntimeAuthority(locked.row, locked.authority, locked.now) || locked.authority.cutoff <= locked.now)) {
        await updateCredential(locked, claim, "status = 'revoking'");
        await enqueueNativeRevocations(locked.client, [locked.row.id]);
        await complete(locked, claim);
        return null;
      }
      return { row: locked.row, authority: locked.authority };
    });
    if (!initial) return;
    const { row } = initial;
    const creatorId = `runtime:${row.id}`;
    try {
      if (job.kind === "revoke") {
        let keyId = row.gateway_key_id;
        if (!keyId) {
          const operation = await gateway.readOperation(row.operation_id);
          if (operation && (operation.externalAccountId !== row.account_id || operation.kind !== "key_create")) throw new NewApiGatewayError("unavailable");
          if (operation) keyId = operation.resourceId;
          else {
            const recovery = await mutate(claim, row.id, async locked => {
              if (!locked.row.gateway_key_id && locked.row.create_request && locked.row.expires_at <= locked.now) {
                await updateCredential(locked, claim, "status = 'revoked',revoked_at = clock_timestamp(),sealed_key = NULL");
                await complete(locked, claim);
                return { retired: true, keyId: null };
              }
              return { retired: false, keyId: locked.row.gateway_key_id };
            });
            if (!recovery || recovery.retired) return;
            keyId = recovery.keyId;
            if (!keyId) {
              if (!row.create_request) throw new RuntimeRequestUnavailable();
              keyId = (await gateway.createKey(row.account_id, row.create_request)).keyId;
            }
          }
        }
        if (keyId) await gateway.revokeKey(row.account_id, keyId);
        await mutate(claim, row.id, async locked => {
          await updateCredential(locked, claim, "gateway_key_id = COALESCE(gateway_key_id,$5),status = 'revoked',revoked_at = clock_timestamp(),sealed_key = NULL", [keyId]);
          await complete(locked, claim);
        });
        return;
      }
      let keyId = row.gateway_key_id;
      if (!keyId) {
        const operation = await gateway.readOperation(row.operation_id);
        if (operation && (operation.externalAccountId !== row.account_id || operation.kind !== "key_create")) throw new NewApiGatewayError("unavailable");
        if (operation) keyId = operation.resourceId;
        else {
          if (!row.create_request) throw new RuntimeRequestUnavailable();
          const key = await gateway.createKey(row.account_id, row.create_request);
          keyId = key.keyId;
        }
        const valid = await mutate(claim, row.id, async locked => {
          if (locked.row.status === "revoked" || locked.row.status === "failed") { await complete(locked, claim); return false; }
          const current = locked.row.status !== "revoking" && matchesRuntimeAuthority(locked.row, locked.authority, locked.now) && locked.authority.cutoff > locked.now;
          await updateCredential(locked, claim, "gateway_key_id = $5,status = $6", [keyId, current ? locked.row.status : "revoking"]);
          if (!current) { await enqueueNativeRevocations(locked.client, [row.id]); await complete(locked, claim); }
          return current;
        });
        if (!valid) return;
      }
      if (!row.sealed_key) {
        const delivery = await gateway.deliverKey(row.operation_id, creatorId);
        if (!await persistDeliveredRuntimeKey(claim, row.id, delivery)) return;
      }
      await gateway.acknowledgeKey(row.operation_id, creatorId);
      await markRuntimeCredentialReady(claim, row.id);
    } catch (error) {
      if (error instanceof NewApiGatewayError && error.code === "delivery_unavailable") {
        await mutate(claim, row.id, async locked => {
          if (locked.row.status === "revoked" || locked.row.status === "failed") { await complete(locked, claim); return; }
          await updateCredential(locked, claim, "status = 'revoking'");
          await enqueueNativeRevocations(locked.client, [row.id]);
          await complete(locked, claim, "delivery_unavailable");
        });
      } else await fail(claim, row.id, error);
    }
  }

  async function scan(): Promise<void> {
    const now = clock ? clock() : (await pool.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0].now;
    const candidates = await pool.query<{ id: string }>(`SELECT id FROM (
      (SELECT id,LEAST(expires_at,authority_expires_at) AS deadline FROM momo_runtime_credentials
        WHERE binding_id IS NOT NULL AND status IN ('pending','delivered','ready')
        AND LEAST(expires_at,authority_expires_at) <= $1::timestamptz + interval '60 seconds'
        ORDER BY LEAST(expires_at,authority_expires_at),id LIMIT 50)
      UNION ALL
      (SELECT id,expires_at AS deadline FROM momo_runtime_credentials WHERE device_id IS NOT NULL AND status IN ('pending','delivered','ready')
        AND expires_at <= $1::timestamptz + interval '60 seconds' ORDER BY expires_at,id LIMIT 50)
      UNION ALL
      (SELECT id,expires_at AS deadline FROM momo_runtime_credentials WHERE cloud_home_binding_id IS NOT NULL AND status IN ('pending','delivered','ready')
        AND expires_at <= $1::timestamptz + interval '60 seconds' ORDER BY expires_at,id LIMIT 50)
      ) candidates ORDER BY deadline,id LIMIT 50`, [now]);
    for (const { id } of candidates.rows) {
      const subject = await credentialSubject(pool, id);
      if (!subject) continue;
      await transaction(pool, async client => {
        const authority = await lockRuntimeAuthority(client, subject, await currentTime(client));
        await lockSubjectBearers(client, subject);
        const row = (await lockSubjectCredentials(client, subject)).find(value => value.id === id);
        const now = await currentTime(client);
        if (row && ["pending", "delivered", "ready"].includes(row.status) && (!matchesRuntimeAuthority(row, authority, now) || (authority && runtimeNeedsRenewal(row, authority, now)))) await revokeRuntimeCredential(client, row, now);
      });
    }
  }

  async function runOnce(): Promise<number> {
    await scan();
    const jobs = await transaction(pool, async client => (await client.query<JobRow>(`WITH selected AS (
      SELECT id FROM momo_runtime_jobs WHERE completed_at IS NULL AND next_attempt_at <= clock_timestamp()
      AND (lease_until IS NULL OR lease_until <= clock_timestamp()) ORDER BY next_attempt_at,id LIMIT 10 FOR UPDATE SKIP LOCKED
    ) UPDATE momo_runtime_jobs j SET attempts = attempts + 1, lease_until = clock_timestamp() + interval '30 seconds'
      FROM selected WHERE j.id = selected.id RETURNING j.*,j.lease_until::text AS lease_text`)).rows);
    for (const job of jobs) {
      await processJob(job);
      if (job.kind === "revoke") {
        const subject = await credentialSubject(pool, job.credential_id);
        if (subject) await transaction(pool, async client => scheduleRuntimeCredential(client, subject, await currentTime(client)));
      }
    }
    return jobs.length;
  }

  function start(): () => void {
    let running = false, stopped = false;
    const tick = async () => {
      if (running || stopped) return;
      running = true;
      try { await runOnce(); } catch { process.stderr.write("Platform runtime credential worker interrupted.\n"); } finally { running = false; }
    };
    const timer = setInterval(() => { void tick(); }, 1000);
    timer.unref();
    void tick();
    return () => { stopped = true; clearInterval(timer); };
  }
  return { runOnce, start };
}
