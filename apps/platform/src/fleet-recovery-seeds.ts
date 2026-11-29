import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { canonicalFleetJSON } from "../../../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { encodeFleetRegistration, type FleetJobInput } from "../../../packages/platform-contracts/src/fleet-registration.ts";
import { encodeFleetRecoverySeedMetadata, type FleetRecoverySeedDelivery, type FleetRecoverySeedMetadata } from "../../../packages/platform-contracts/src/fleet-recovery-seed.ts";
import type { FleetSeedInput } from "../../../packages/platform-contracts/src/fleet-seeds.ts";
import { isPlatformOperator } from "./fleet-authorization.ts";
import type { FleetHostIdentity } from "./fleet-dispatch.ts";
import { matchesFleetPendingRecovery, readFleetPendingObservation } from "./fleet-pending-observation.ts";
import { openRuntimeSecret, sealRuntimeSecret, type RuntimeSecretContext } from "./runtime-secrets.ts";
import { activeBinding, bindWorkspaceRuntime, databaseTime, revokeWorkspaceAccess } from "./workspace-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";

interface Job { id: string; host_id: string; host_generation: string; actor_user_id: string; action: string; input_payload: FleetJobInput;
  input_digest: string; source_job_id: string | null; expected_revision: string; status: string; phase: string;
  lease_owner: string | null; lease_expires_at: Date | null; created_at: Date }
interface Seed { id: string; host_id: string; generation: string; claim_id: string; credential_revision: number; job_id: string;
  workspace_id: string; binding_id: string; binding_version: number; input_digest: string; snapshot_revision: string;
  state: string; sealed_token: string | null; expires_at: Date; acknowledged_at?: Date | null }
interface Host { id: string; generation: string; credential_revision: number; registry_revision: string; recovery_job_id: string | null;
  domain: string; revoked_at: Date | null }
type Material = NonNullable<ReturnType<typeof encodeFleetRecoverySeedMetadata>>;
type Failure = "fleet_seed_conflict" | "fleet_seed_expired" | "fleet_seed_revoked" | "operator_required";
type Result = FleetRecoverySeedDelivery | { failure: Failure };
const failed = (failure: Failure): Result => ({ failure });

function context(seed: Seed, material: Material): RuntimeSecretContext {
  return { version: 1, purpose: "fleet_runtime_recovery_seed", subjectId: JSON.stringify([seed.host_id, seed.generation, seed.credential_revision]),
    keyId: seed.id, operationId: JSON.stringify([seed.job_id, seed.claim_id, seed.workspace_id, seed.binding_id, seed.input_digest,
      material.metadata.sourceOperationId, material.metadata.sourceObservationSha256, material.digest]), expiresAt: seed.expires_at.getTime() };
}

async function lockRecovery(db: PoolClient, jobId: string, workspaceId: string) {
  const initial = (await db.query<Job>("SELECT * FROM momo_fleet_jobs WHERE id=$1", [jobId])).rows[0];
  if (!initial || initial.action !== "recover" || !initial.source_job_id || initial.input_payload.workspaceIds.length !== 1
    || initial.input_payload.workspaceIds[0] !== workspaceId) return;
  const original = (await db.query<Job>("SELECT * FROM momo_fleet_jobs WHERE id=$1", [initial.source_job_id])).rows[0];
  if (!original || original.action !== "provision") return;
  const operator = await isPlatformOperator(db, initial.actor_user_id), sourceOperator = await isPlatformOperator(db, original.actor_user_id);
  const organizationId = await lockWorkspaceAuthority(db, workspaceId);
  if (!organizationId) return;
  const host = (await db.query<Host>("SELECT * FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE", [initial.host_id])).rows[0];
  const assignment = (await db.query<{ host_id: string; organization_id: string; slug: string; deleted_at: Date | null }>(
    "SELECT * FROM momo_fleet_assignments WHERE workspace_id=$1 FOR UPDATE", [workspaceId])).rows[0];
  const job = (await db.query<Job>("SELECT * FROM momo_fleet_jobs WHERE id=$1 FOR UPDATE", [jobId])).rows[0]!;
  const seed = (await db.query<Seed>("SELECT * FROM momo_fleet_seeds WHERE job_id=$1 FOR UPDATE", [jobId])).rows[0];
  const source = (await db.query<Job>("SELECT * FROM momo_fleet_jobs WHERE id=$1 FOR SHARE", [job.source_job_id])).rows[0]!;
  const sourceSeed = (await db.query<Seed & { origin: string }>(`SELECT s.*,b.origin FROM momo_fleet_seeds s
    JOIN momo_runtime_bindings b ON b.id=s.binding_id AND b.workspace_id=s.workspace_id WHERE s.job_id=$1 FOR SHARE OF s`, [job.source_job_id])).rows[0];
  const observation = await readFleetPendingObservation(db, job.source_job_id!);
  const workspace = (await db.query<{ slug: string; status: string }>("SELECT slug,status FROM momo_workspaces WHERE id=$1", [workspaceId])).rows[0];
  return { operator: operator && sourceOperator, organizationId, host, assignment, job, seed, source, sourceSeed, observation, workspace };
}
type Locked = NonNullable<Awaited<ReturnType<typeof lockRecovery>>>;

async function eligible(db: PoolClient, locked: Locked, now: Date): Promise<boolean> {
  const { host, job, source, sourceSeed, assignment, organizationId, observation, workspace } = locked;
  if (!host || host.revoked_at || host.generation !== job.host_generation || !assignment || assignment.host_id !== host.id
    || assignment.organization_id !== organizationId || assignment.deleted_at || !workspace || workspace.status !== "provisioning"
    || workspace.slug !== assignment.slug || job.status !== "running" || job.phase !== "claimed" || job.expected_revision !== "2"
    || host.registry_revision !== job.expected_revision || host.recovery_job_id !== job.source_job_id || !job.lease_owner
    || !job.lease_expires_at || job.lease_expires_at <= now || encodeFleetRegistration(job.input_payload)?.digest !== job.input_digest
    || source.status !== "failed" || source.phase !== "recovery_delegated" || source.source_job_id !== null || source.expected_revision !== "1"
    || source.lease_expires_at === null || source.lease_expires_at > now
    || source.host_id !== host.id || source.host_generation !== host.generation || !sourceSeed || sourceSeed.acknowledged_at !== null
    || sourceSeed.workspace_id !== job.input_payload.workspaceIds[0] || sourceSeed.origin !== `https://${assignment.slug}.${host.domain}`
    || !observation || source.input_digest !== observation.input.inputDigest || source.lease_owner !== observation.input.claimId
    || sourceSeed.claim_id !== observation.input.claimId || sourceSeed.input_digest !== observation.input.inputDigest
    || sourceSeed.host_id !== host.id || sourceSeed.generation !== host.generation
    || sourceSeed.credential_revision !== observation.credentialRevision || encodeFleetRegistration(source.input_payload)?.digest !== source.input_digest) return false;
  const claim = (await db.query<{ job_id: string; state: string; credential_revision: number }>(`SELECT job_id,state,credential_revision
    FROM momo_fleet_claims WHERE host_id=$1 AND generation=$2 AND claim_id=$3 FOR SHARE`, [host.id, host.generation, job.lease_owner])).rows[0];
  const sourceClaim = (await db.query<{ job_id: string; state: string; credential_revision: number }>(`SELECT job_id,state,credential_revision
    FROM momo_fleet_claims WHERE host_id=$1 AND generation=$2 AND claim_id=$3 FOR SHARE`, [host.id, host.generation, observation.input.claimId])).rows[0];
  return !!claim && claim.job_id === job.id && claim.state === "granted" && claim.credential_revision === host.credential_revision
    && !!sourceClaim && sourceClaim.job_id === source.id && sourceClaim.state === "granted" && sourceClaim.credential_revision === observation.credentialRevision
    && await matchesFleetPendingRecovery(db, { id: host.id, generation: host.generation, credentialRevision: host.credential_revision }, job.input_payload, job.id);
}

async function destroy(db: PoolClient, seed: Seed, state: "expired" | "revoked") {
  if (seed.state !== "pending") return;
  if ((await activeBinding(db, seed.workspace_id))?.id === seed.binding_id) await revokeWorkspaceAccess(db, seed.workspace_id, "binding_rotated");
  await db.query("UPDATE momo_fleet_seeds SET state=$2,sealed_token=NULL WHERE id=$1 AND state='pending'", [seed.id, state]);
}

function matchesRecoveryBinding(seed: Seed, binding: Awaited<ReturnType<typeof activeBinding>>, origin: string | undefined): boolean {
  return binding?.id === seed.binding_id && binding.authorization_version === seed.binding_version && binding.origin === origin;
}

function metadata(locked: Locked, seed: Seed): FleetRecoverySeedMetadata {
  const observation = locked.observation!;
  return { schemaVersion: 1, hostId: seed.host_id, generation: seed.generation, credentialRevision: seed.credential_revision,
    jobId: seed.job_id, claimId: seed.claim_id, inputDigest: seed.input_digest, expectedRevision: 2,
    sourceOperationId: locked.source.id, sourceObservationSha256: observation.digest, sourceClaimId: observation.input.claimId,
    sourceInputDigest: observation.input.inputDigest, sourceCommandDigest: observation.input.commandDigest,
    sourcePublicationSha256: observation.input.sourcePublicationSha256,
    provision: { bindingId: seed.binding_id, workspaceId: seed.workspace_id, credentialRef: seed.id,
      revision: Number(seed.snapshot_revision), workspaceSlug: locked.assignment!.slug, publicOrigin: locked.sourceSeed!.origin,
      createdAt: locked.source.created_at.toISOString() } };
}

async function readMaterial(db: PoolClient, locked: Locked, seed: Seed): Promise<Material | null> {
  const row = (await db.query<{ metadata: unknown; material_sha256: string; source_job_id: string; source_observation_sha256: string }>(
    "SELECT * FROM momo_fleet_recovery_seed_materials WHERE seed_id=$1 FOR SHARE", [seed.id])).rows[0];
  const encoded = row && encodeFleetRecoverySeedMetadata(row.metadata);
  return encoded && encoded.digest === row.material_sha256 && row.source_job_id === locked.source.id
    && row.source_observation_sha256 === locked.observation?.digest && encoded.payload === canonicalFleetJSON(metadata(locked, seed)) ? encoded : null;
}

export async function prepareRecoveryFleetSeed(db: PoolClient, jobId: string, identity: FleetHostIdentity,
  input: Extract<FleetSeedInput, { kind: "recover_deliver" }>, key: Uint8Array): Promise<Result> {
  const locked = await lockRecovery(db, jobId, input.workspaceId);
  if (!locked) return failed("fleet_seed_conflict");
  const { host, job, observation } = locked;
  let seed = locked.seed;
  if (!host || host.id !== identity.id || host.generation !== identity.generation || host.credential_revision !== identity.credentialRevision
    || host.revoked_at || job.lease_owner !== input.claimId || job.input_digest !== input.inputDigest || job.source_job_id !== input.sourceOperationId
    || !observation || observation.digest !== input.sourceObservationSha256) return failed("fleet_seed_conflict");
  if (!locked.operator) { if (seed) await destroy(db, seed, "revoked"); return failed("operator_required"); }
  const now = await databaseTime(db);
  if (seed?.state !== undefined && seed.state !== "pending") return failed(seed.state === "expired" ? "fleet_seed_expired" : "fleet_seed_revoked");
  if (job.lease_expires_at === null || job.lease_expires_at <= now || seed && seed.expires_at <= now) {
    if (seed) await destroy(db, seed, "expired"); return failed("fleet_seed_expired");
  }
  if (!await eligible(db, locked, now)) { if (seed) await destroy(db, seed, "revoked"); return failed("fleet_seed_conflict"); }
  let material: Material | null;
  if (!seed) {
    const current = await activeBinding(db, input.workspaceId);
    if (current && current.id !== locked.sourceSeed!.binding_id) return failed("fleet_seed_conflict");
    const binding = await bindWorkspaceRuntime(db, { kind: "operator", id: job.actor_user_id }, input.workspaceId, locked.sourceSeed!.origin);
    const head = (await db.query<{ revision: string }>("SELECT revision FROM momo_runtime_snapshot_heads WHERE workspace_id=$1", [input.workspaceId])).rows[0]!;
    seed = { id: randomUUID(), host_id: host.id, generation: host.generation, credential_revision: identity.credentialRevision,
      job_id: jobId, claim_id: input.claimId, input_digest: input.inputDigest, workspace_id: input.workspaceId, binding_id: binding.bindingId,
      binding_version: 1, snapshot_revision: head.revision, state: "pending", sealed_token: null,
      expires_at: new Date(Math.min(now.getTime() + 90_000, job.lease_expires_at.getTime())) };
    material = encodeFleetRecoverySeedMetadata(metadata(locked, seed));
    if (!material) throw new Error("Invalid recovery seed material");
    seed.sealed_token = sealRuntimeSecret(key, context(seed, material), binding.token);
    await db.query(`INSERT INTO momo_fleet_seeds(id,job_id,host_id,generation,claim_id,credential_revision,workspace_id,binding_id,binding_version,
      input_digest,snapshot_revision,sealed_token,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,$9,$10,$11,$12)`,
    [seed.id, jobId, host.id, host.generation, input.claimId, identity.credentialRevision, input.workspaceId, binding.bindingId,
      input.inputDigest, head.revision, seed.sealed_token, seed.expires_at]);
    await db.query(`INSERT INTO momo_fleet_recovery_seed_materials(seed_id,source_job_id,source_observation_sha256,metadata,material_sha256)
      VALUES($1,$2,$3,$4::jsonb,$5)`, [seed.id, job.source_job_id, observation.digest, material.payload, material.digest]);
  } else material = await readMaterial(db, locked, seed);
  const binding = await activeBinding(db, input.workspaceId);
  if (!material || seed.claim_id !== input.claimId || seed.credential_revision !== identity.credentialRevision
    || seed.host_id !== identity.id || seed.generation !== identity.generation || seed.input_digest !== input.inputDigest
    || !matchesRecoveryBinding(seed, binding, locked.sourceSeed?.origin)) {
    await destroy(db, seed, "revoked"); return failed("fleet_seed_revoked");
  }
  let token: string;
  try { token = openRuntimeSecret(key, context(seed, material), seed.sealed_token!); }
  catch { await destroy(db, seed, "revoked"); return failed("fleet_seed_revoked"); }
  if (await databaseTime(db) >= seed.expires_at) { await destroy(db, seed, "expired"); return failed("fleet_seed_expired"); }
  return { status: "recovery_delivered", metadata: material.metadata, materialSha256: material.digest, token, expiresAt: seed.expires_at.toISOString() };
}

export async function expireRecoveryFleetSeed(db: PoolClient, jobId: string, workspaceId: string): Promise<number> {
  const locked = await lockRecovery(db, jobId, workspaceId);
  if (!locked?.seed || locked.seed.state !== "pending") return 0;
  const { seed } = locked, now = await databaseTime(db), binding = await activeBinding(db, workspaceId);
  const expired = seed.expires_at <= now || locked.job.lease_expires_at === null || locked.job.lease_expires_at <= now;
  if (expired || !locked.operator || !await eligible(db, locked, now)
    || !matchesRecoveryBinding(seed, binding, locked.sourceSeed?.origin) || !await readMaterial(db, locked, seed)) {
    await destroy(db, seed, expired ? "expired" : "revoked"); return 1;
  }
  return 0;
}
