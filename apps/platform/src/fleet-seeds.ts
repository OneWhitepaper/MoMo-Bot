import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { encodeFleetRegistration } from "../../../packages/platform-contracts/src/fleet-registration.ts";
import type { FleetRuntimeProvisioning, FleetSeedInput, FleetSeedResult } from "../../../packages/platform-contracts/src/fleet-seeds.ts";
import { PlatformError } from "./errors.ts";
import { isPlatformOperator } from "./fleet-authorization.ts";
import { fleetDispatchTransaction } from "./fleet-dispatch-database.ts";
import type { FleetHostIdentity } from "./fleet-dispatch.ts";
import type { FleetJobInput } from "./fleet-jobs.ts";
import { openRuntimeSecret, sealRuntimeSecret, type RuntimeSecretContext } from "./runtime-secrets.ts";
import { activeBinding, bindWorkspaceRuntime, databaseTime, revokeWorkspaceAccess } from "./workspace-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";
import { expireRecoveryFleetSeed, prepareRecoveryFleetSeed } from "./fleet-recovery-seeds.ts";

interface Seed {
  id: string; job_id: string; host_id: string; generation: string; claim_id: string; credential_revision: number;
  workspace_id: string; binding_id: string; binding_version: number; input_digest: string; snapshot_revision: string;
  sealed_token: string | null; state: "pending" | "acknowledged" | "expired" | "revoked"; expires_at: Date;
}
interface Host {
  id: string; generation: string; credential_revision: number; registry_revision: string; revoked_at: Date | null;
  domain: string; recovery_job_id: string | null;
}
interface Job {
  actor_user_id: string; action: string; host_id: string; host_generation: string; expected_revision: string;
  input_digest: string; input_payload: FleetJobInput; status: string; phase: string; lease_owner: string | null; lease_expires_at: Date | null;
  created_at: Date;
}
interface Assignment { host_id: string; organization_id: string; slug: string; deleted_at: Date | null }
type SeedFailure = "fleet_seed_conflict" | "fleet_seed_consumed" | "fleet_seed_expired" | "fleet_seed_revoked" | "operator_required";
type Result = FleetSeedResult | { failure: SeedFailure };
const failed = (failure: SeedFailure): Result => ({ failure });

function context(seed: Seed): RuntimeSecretContext {
  return { version: 1, purpose: "fleet_runtime_seed", subjectId: JSON.stringify([seed.host_id, seed.generation, seed.credential_revision]),
    keyId: seed.id, operationId: JSON.stringify([seed.job_id, seed.claim_id, seed.workspace_id, seed.binding_id, seed.input_digest]), expiresAt: seed.expires_at.getTime() };
}

async function destroySeed(db: PoolClient, seed: Seed, state: "expired" | "revoked"): Promise<void> {
  if (seed.state !== "pending") return;
  const binding = await activeBinding(db, seed.workspace_id);
  if (binding?.id === seed.binding_id) await revokeWorkspaceAccess(db, seed.workspace_id, "binding_rotated");
  await db.query("UPDATE momo_fleet_seeds SET state=$2,sealed_token=NULL WHERE id=$1 AND state='pending'", [seed.id, state]);
}

async function lockedContext(db: PoolClient, jobId: string, workspaceId: string) {
  const { rows: [observed] } = await db.query<Job>("SELECT * FROM momo_fleet_jobs WHERE id=$1", [jobId]);
  if (!observed || !["provision", "resume"].includes(observed.action)
    || observed.input_payload.workspaceIds.length !== 1 || observed.input_payload.workspaceIds[0] !== workspaceId) return;
  const operator = await isPlatformOperator(db, observed.actor_user_id);
  const organizationId = await lockWorkspaceAuthority(db, workspaceId);
  if (!organizationId) return;
  const { rows: [host] } = await db.query<Host>("SELECT * FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE", [observed.host_id]);
  const { rows: [assignment] } = await db.query<Assignment>("SELECT * FROM momo_fleet_assignments WHERE workspace_id=$1 FOR UPDATE", [workspaceId]);
  const { rows: [job] } = await db.query<Job>("SELECT * FROM momo_fleet_jobs WHERE id=$1 FOR UPDATE", [jobId]);
  const { rows: [seed] } = await db.query<Seed>("SELECT * FROM momo_fleet_seeds WHERE job_id=$1 FOR UPDATE", [jobId]);
  return { operator, organizationId, host, assignment, job, seed };
}

function currentLease(host: Host, job: Job, now: Date): boolean {
  return !host.revoked_at && host.generation === job.host_generation && !host.recovery_job_id
    && host.registry_revision === job.expected_revision && job.status === "running" && job.phase === "claimed"
    && job.lease_expires_at !== null && job.lease_expires_at > now;
}

function sameSeedIdentity(seed: Seed, host: Host): boolean {
  return seed.host_id === host.id && seed.generation === host.generation && seed.credential_revision === host.credential_revision;
}

async function prepareSeed(db: PoolClient, jobId: string, identity: FleetHostIdentity, input: FleetSeedInput, key: Uint8Array): Promise<Result> {
  if (input.kind === "recover_deliver") return prepareRecoveryFleetSeed(db, jobId, identity, input, key);
  const locked = await lockedContext(db, jobId, input.workspaceId);
  if (!locked) return failed("fleet_seed_conflict");
  const { operator, organizationId, host, assignment, job } = locked;
  let { seed } = locked;
  if (!host || host.id !== identity.id || host.generation !== identity.generation || host.credential_revision !== identity.credentialRevision || host.revoked_at) {
    return failed("fleet_seed_conflict");
  }
  if (!assignment || assignment.host_id !== identity.id || assignment.organization_id !== organizationId || assignment.deleted_at
    || job.input_digest !== input.inputDigest || encodeFleetRegistration(job.input_payload)?.digest !== job.input_digest) return failed("fleet_seed_conflict");
  const { rows: [claim] } = await db.query<{ state: string; job_id: string; credential_revision: number }>(`SELECT state,job_id,credential_revision
    FROM momo_fleet_claims WHERE host_id=$1 AND generation=$2 AND claim_id=$3 FOR UPDATE`, [identity.id, identity.generation, input.claimId]);
  if (!claim || claim.state !== "granted" || claim.job_id !== jobId || claim.credential_revision !== identity.credentialRevision
    || job.lease_owner !== input.claimId) return failed("fleet_seed_conflict");
  if (seed && (seed.claim_id !== input.claimId || seed.workspace_id !== input.workspaceId || seed.input_digest !== input.inputDigest)) return failed("fleet_seed_conflict");
  if (!operator) {
    if (seed) await destroySeed(db, seed, "revoked");
    return failed("operator_required");
  }
  if (seed && !sameSeedIdentity(seed, host)) {
    await destroySeed(db, seed, "revoked");
    return failed("fleet_seed_revoked");
  }
  const now = await databaseTime(db);
  if (seed?.state === "acknowledged") return input.kind === "ack" && input.credentialRef === seed.id && input.bindingId === seed.binding_id
    ? { status: "acknowledged", credentialRef: seed.id } : failed(input.kind === "deliver" ? "fleet_seed_consumed" : "fleet_seed_conflict");
  if (seed && seed.state !== "pending") return failed(seed.state === "expired" ? "fleet_seed_expired" : "fleet_seed_revoked");
  if (!currentLease(host, job, now) || seed && seed.expires_at <= now) {
    if (seed) await destroySeed(db, seed, "expired");
    return failed("fleet_seed_expired");
  }
  const { rows: [workspace] } = await db.query<{ status: string; slug: string }>("SELECT status,slug FROM momo_workspaces WHERE id=$1", [input.workspaceId]);
  const origin = `https://${assignment.slug}.${host.domain}`;
  if (workspace.slug !== assignment.slug || (seed ? workspace.status !== "provisioning"
    : !((job.action === "provision" && workspace.status === "registered") || (job.action === "resume" && ["suspended", "retained"].includes(workspace.status))))) {
    if (seed) await destroySeed(db, seed, "revoked");
    return failed("fleet_seed_conflict");
  }
  if (!seed) {
    if (input.kind === "ack") return failed("fleet_seed_conflict");
    await db.query("UPDATE momo_workspaces SET status='provisioning' WHERE id=$1", [input.workspaceId]);
    const binding = await bindWorkspaceRuntime(db, { kind: "operator", id: job.actor_user_id }, input.workspaceId, origin);
    const { rows: [head] } = await db.query<{ revision: string }>("SELECT revision FROM momo_runtime_snapshot_heads WHERE workspace_id=$1", [input.workspaceId]);
    const expiresAt = new Date(Math.min(now.getTime() + 90_000, job.lease_expires_at!.getTime()));
    seed = { id: randomUUID(), job_id: jobId, host_id: identity.id, generation: identity.generation, claim_id: input.claimId,
      credential_revision: identity.credentialRevision, workspace_id: input.workspaceId, binding_id: binding.bindingId, binding_version: 1,
      input_digest: input.inputDigest, snapshot_revision: head.revision, sealed_token: null, state: "pending", expires_at: expiresAt };
    seed.sealed_token = sealRuntimeSecret(key, context(seed), binding.token);
    await db.query(`INSERT INTO momo_fleet_seeds(id,job_id,host_id,generation,claim_id,credential_revision,workspace_id,binding_id,binding_version,
      input_digest,snapshot_revision,sealed_token,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [seed.id, jobId, identity.id, identity.generation, input.claimId, identity.credentialRevision, input.workspaceId, binding.bindingId, 1,
      input.inputDigest, head.revision, seed.sealed_token, expiresAt]);
  }
  const binding = await activeBinding(db, input.workspaceId);
  if (!binding || binding.id !== seed.binding_id || binding.authorization_version !== seed.binding_version || binding.origin !== origin) {
    await destroySeed(db, seed, "revoked");
    return failed("fleet_seed_revoked");
  }
  if (input.kind === "ack") {
    if (input.credentialRef !== seed.id || input.bindingId !== seed.binding_id) return failed("fleet_seed_conflict");
    await db.query("UPDATE momo_fleet_seeds SET state='acknowledged',sealed_token=NULL,acknowledged_at=clock_timestamp() WHERE id=$1", [seed.id]);
    return { status: "acknowledged", credentialRef: seed.id };
  }
  let token: string;
  try { token = openRuntimeSecret(key, context(seed), seed.sealed_token!); } catch {
    await destroySeed(db, seed, "revoked");
    return failed("fleet_seed_revoked");
  }
  if ((await databaseTime(db)) >= seed.expires_at) {
    await destroySeed(db, seed, "expired");
    return failed("fleet_seed_expired");
  }
  const provision: FleetRuntimeProvisioning = { bindingId: seed.binding_id, workspaceId: seed.workspace_id, workspaceSlug: assignment.slug,
    publicOrigin: origin, credentialRef: seed.id, revision: Number(seed.snapshot_revision), createdAt: job.created_at.toISOString() };
  return { status: "delivered", provision, token, expiresAt: seed.expires_at.toISOString() };
}

export async function deliverFleetSeed(pool: Pool, jobId: string, identity: FleetHostIdentity, input: FleetSeedInput, key: Uint8Array): Promise<FleetSeedResult> {
  const result = await fleetDispatchTransaction(pool, db => prepareSeed(db, jobId, identity, input, key));
  if ("failure" in result) throw new PlatformError(result.failure === "operator_required" ? 403 : 409, result.failure, "主机安装凭据不可用，请核对任务或执行恢复。");
  return result;
}

export async function expireFleetSeeds(pool: Pool): Promise<number> {
  const candidates = await pool.query<{ job_id: string; workspace_id: string; action: string }>(`SELECT s.job_id,s.workspace_id,j.action FROM momo_fleet_seeds s
    JOIN momo_fleet_hosts h ON h.id=s.host_id JOIN momo_fleet_jobs j ON j.id=s.job_id JOIN momo_runtime_bindings b ON b.id=s.binding_id
    LEFT JOIN momo_platform_operators o ON o.user_id=j.actor_user_id JOIN "user" u ON u.id=j.actor_user_id
    LEFT JOIN momo_fleet_pending_observations observation ON observation.source_job_id=j.source_job_id
    LEFT JOIN momo_fleet_jobs source ON source.id=j.source_job_id
    LEFT JOIN momo_fleet_seeds source_seed ON source_seed.job_id=source.id
    LEFT JOIN momo_runtime_bindings source_binding ON source_binding.id=source_seed.binding_id AND source_binding.workspace_id=source_seed.workspace_id
    LEFT JOIN momo_platform_operators source_operator ON source_operator.user_id=source.actor_user_id
    LEFT JOIN "user" source_user ON source_user.id=source.actor_user_id
    LEFT JOIN momo_fleet_recovery_seed_materials material ON material.seed_id=s.id
    LEFT JOIN momo_fleet_assignments assignment ON assignment.workspace_id=s.workspace_id
    LEFT JOIN momo_workspaces workspace ON workspace.id=s.workspace_id
    LEFT JOIN momo_fleet_claims recovery_claim ON recovery_claim.host_id=s.host_id AND recovery_claim.generation=s.generation AND recovery_claim.claim_id=s.claim_id
    LEFT JOIN momo_fleet_claims source_claim ON source_claim.host_id=observation.host_id AND source_claim.generation=observation.generation AND source_claim.claim_id=observation.claim_id
    WHERE s.state='pending' AND (s.expires_at<=clock_timestamp() OR b.revoked_at IS NOT NULL OR h.revoked_at IS NOT NULL
      OR h.generation<>s.generation OR h.credential_revision<>s.credential_revision OR j.status<>'running' OR j.phase<>'claimed'
      OR h.registry_revision<>j.expected_revision
      OR h.recovery_job_id IS DISTINCT FROM CASE WHEN j.action='recover' THEN j.source_job_id ELSE NULL END
      OR j.lease_owner IS DISTINCT FROM s.claim_id OR j.lease_expires_at IS NULL OR j.lease_expires_at<=clock_timestamp()
      OR o.user_id IS NULL OR o.revoked_at IS NOT NULL OR NOT u."emailVerified"
      OR (j.action='recover' AND (source.action IS DISTINCT FROM 'provision' OR source.status IS DISTINCT FROM 'failed'
        OR source.phase IS DISTINCT FROM 'recovery_delegated' OR source_operator.user_id IS NULL OR source_operator.revoked_at IS NOT NULL
        OR source_user."emailVerified" IS DISTINCT FROM true OR observation.credential_revision IS DISTINCT FROM h.credential_revision
        OR source.lease_expires_at IS NULL OR source.lease_expires_at>clock_timestamp()
        OR source.lease_owner IS DISTINCT FROM observation.claim_id
        OR b.authorization_version IS DISTINCT FROM s.binding_version OR b.origin IS DISTINCT FROM source_binding.origin
        OR source_binding.origin IS DISTINCT FROM ('https://' || assignment.slug || '.' || h.domain)
        OR recovery_claim.state IS DISTINCT FROM 'granted' OR recovery_claim.job_id IS DISTINCT FROM j.id
        OR recovery_claim.credential_revision IS DISTINCT FROM h.credential_revision
        OR source_claim.state IS DISTINCT FROM 'granted' OR source_claim.job_id IS DISTINCT FROM source.id
        OR source_claim.credential_revision IS DISTINCT FROM observation.credential_revision
        OR j.input_payload->>'sourceObservationSha256' IS DISTINCT FROM observation.observation_sha256
        OR material.source_job_id IS DISTINCT FROM j.source_job_id OR material.source_observation_sha256 IS DISTINCT FROM observation.observation_sha256
        OR workspace.status IS DISTINCT FROM 'provisioning' OR assignment.host_id IS DISTINCT FROM h.id OR assignment.deleted_at IS NOT NULL
        OR assignment.organization_id IS DISTINCT FROM workspace.organization_id OR assignment.slug IS DISTINCT FROM workspace.slug)))
    ORDER BY s.expires_at,s.id LIMIT 100`);
  let destroyed = 0;
  for (const candidate of candidates.rows) destroyed += await fleetDispatchTransaction(pool, async db => {
    if (candidate.action === "recover") return expireRecoveryFleetSeed(db, candidate.job_id, candidate.workspace_id);
    const locked = await lockedContext(db, candidate.job_id, candidate.workspace_id);
    if (!locked?.seed || locked.seed.state !== "pending") return 0;
    const { seed, host, job, operator } = locked;
    const binding = await activeBinding(db, seed.workspace_id);
    const now = await databaseTime(db);
    const expired = seed.expires_at <= now || job.lease_expires_at === null || job.lease_expires_at <= now;
    if (expired || !operator || !host || !currentLease(host, job, now) || !sameSeedIdentity(seed, host)
      || job.lease_owner !== seed.claim_id || binding?.id !== seed.binding_id) {
      await destroySeed(db, seed, expired ? "expired" : "revoked");
      return 1;
    }
    return 0;
  });
  return destroyed;
}

export function startFleetSeedCleanup(pool: Pool): () => void {
  let running = false;
  const cleanup = setInterval(() => {
    if (running) return;
    running = true;
    void expireFleetSeeds(pool).catch(() => { process.stderr.write("Fleet seed cleanup deferred.\n"); }).finally(() => { running = false; });
  }, 30_000);
  cleanup.unref();
  return () => clearInterval(cleanup);
}
