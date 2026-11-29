import type { FleetAction, FleetJobStatus, FleetRelease, WorkspaceStatus } from "@momo/platform-contracts";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { fleetCommandDigest } from "../../../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { encodeFleetRegistration, fleetCommandFromRegistration } from "../../../packages/platform-contracts/src/fleet-registration.ts";
import { transaction } from "./database.ts";
import { isPlatformOperator } from "./fleet-authorization.ts";
import { fleetDispatchTransaction } from "./fleet-dispatch-database.ts";
import type { FleetJobInput } from "./fleet-jobs.ts";
import { matchesFleetPendingRecovery } from "./fleet-pending-observation.ts";
import { lockFleetRuntimeAccess, restrictFleetRuntimeAccess } from "./fleet-runtime.ts";
import { operatorUuid } from "./operator-pagination.ts";
import { lockOrganizations, lockWorkspaces } from "./workspace-locks.ts";

export interface FleetHostIdentity { id: string; generation: string; credentialRevision: number }

interface HostRow {
  generation: string;
  credential_revision: number;
  registry_revision: string;
  revoked_at: Date | null;
  recovery_job_id: string | null;
  architecture: FleetRelease["architecture"];
}

interface QueuedJob { id: string; actor_user_id: string; action: FleetAction }
interface LockedJob {
  action: FleetAction;
  expected_revision: string;
  release_architecture: string | null;
  source_job_id: string | null;
  input_digest: string;
  input_payload: FleetJobInput;
}
interface JobTarget { workspace_id: string; organization_id: string }
interface AssignedTarget extends JobTarget { host_id: string; deleted_at: Date | null; status: WorkspaceStatus }

const ordinaryLifecycle: Record<Exclude<FleetAction, "recover" | "rollback">, readonly WorkspaceStatus[]> = {
  provision: ["registered"], suspend: ["running"], resume: ["suspended", "retained"],
  retain: ["running", "suspended"], purge: ["retained"], upgrade: ["running"],
};

type BlockReason = "identity_conflict" | "host_busy" | "operator_required" | "queue_changed" | "fleet_revision_conflict"
  | "fleet_assignment_conflict" | "fleet_lifecycle_conflict" | "fleet_release_architecture" | "fleet_recovery_required" | "fleet_source_conflict"
  | "invalid_fleet_receipt" | "fleet_receipt_conflict";
type Blocked = { status: "blocked"; reason: BlockReason };
type ReviewRequired = { status: "reconciliation_required" | "finalization_required"; jobId: string };
type InactiveClaim = { status: "empty" } | ReviewRequired | Blocked;
export type FleetQueueReview = InactiveClaim | { status: "preflight_passed"; jobId: string };
interface FleetGrant { status: "claimed"; claimId: string; jobId: string; generation: string; credentialRevision: number; inputDigest: string; input: FleetJobInput; expiresAt: string }
export type FleetClaim = InactiveClaim | FleetGrant;
interface ActiveJob {
  id: string;
  status: "running" | "recovering";
  phase: string;
  host_generation: string;
  source_job_id: string | null;
  lease_owner: string | null;
}
interface Reservation {
  claim_id: string;
  job_id: string;
  replaced_job_id: string | null;
  state: "pending" | "granted" | "rejected";
  rejection: BlockReason | null;
  credential_revision: number;
  expired: boolean;
}
interface ReservedCandidate { reservation: Reservation; candidate: QueuedJob }

const blocked = (reason: BlockReason): Blocked => ({ status: "blocked", reason });

function validIdentity({ id, generation, credentialRevision }: FleetHostIdentity): boolean {
  return operatorUuid.safeParse(id).success && operatorUuid.safeParse(generation).success
    && Number.isInteger(credentialRevision) && credentialRevision >= 1 && credentialRevision <= 2_147_483_647;
}

async function lockHost(db: PoolClient, identity: FleetHostIdentity): Promise<HostRow | undefined> {
  const { rows: [host] } = await db.query<HostRow>(`SELECT generation,credential_revision,registry_revision,revoked_at,recovery_job_id,architecture
    FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE`, [identity.id]);
  if (host && !host.revoked_at && host.generation === identity.generation && host.credential_revision === identity.credentialRevision) return host;
}

function reconciliation(jobId: string): ReviewRequired {
  return { status: "reconciliation_required", jobId };
}

function finalization(jobId: string): ReviewRequired {
  return { status: "finalization_required", jobId };
}

async function lockActiveJob(db: PoolClient, hostId: string): Promise<ActiveJob | undefined> {
  return (await db.query<ActiveJob>(`SELECT id,status,phase,host_generation,source_job_id,lease_owner
    FROM momo_fleet_jobs WHERE host_id=$1 AND status IN ('running','recovering') FOR UPDATE`, [hostId])).rows[0];
}

function activeConflict(identity: FleetHostIdentity, host: HostRow, active: ActiveJob): Blocked | undefined {
  if (active.host_generation !== identity.generation) return blocked("identity_conflict");
  const expectedMarker = active.source_job_id ?? (active.status === "recovering" ? active.id : null);
  if (expectedMarker !== host.recovery_job_id) return blocked("fleet_source_conflict");
}

async function markRecovery(db: PoolClient, identity: FleetHostIdentity, host: HostRow, job: ActiveJob) {
  if (host.recovery_job_id === null) {
    await db.query("UPDATE momo_fleet_hosts SET recovery_job_id=$2 WHERE id=$1", [identity.id, job.id]);
  }
}

async function reconcileExpiredLease(db: PoolClient, identity: FleetHostIdentity, host: HostRow, active: ActiveJob): Promise<InactiveClaim> {
  const conflict = activeConflict(identity, host, active);
  if (conflict) return conflict;
  if (active.phase === "host_confirmed") return finalization(active.id);
  if (active.status === "running") {
    const changed = await db.query(`UPDATE momo_fleet_jobs SET status='recovering',updated_at=clock_timestamp()
      WHERE id=$1 AND lease_expires_at<=clock_timestamp()`, [active.id]);
    if (changed.rowCount !== 1) return blocked("host_busy");
    await markRecovery(db, identity, host, active);
  }
  return reconciliation(active.id);
}

async function firstDueJob(db: PoolClient, identity: FleetHostIdentity, sourceId: string | null): Promise<QueuedJob | undefined> {
  const { rows: [job] } = await db.query<QueuedJob>(`SELECT j.id,j.actor_user_id,j.action
    FROM momo_fleet_jobs j JOIN momo_fleet_outbox o ON o.job_id=j.id
    WHERE j.host_id=$1 AND j.host_generation=$2 AND j.status='queued' AND o.available_at<=statement_timestamp()
    AND j.source_job_id IS NOT DISTINCT FROM $3::uuid
    ORDER BY o.available_at,j.created_at,j.id LIMIT 1`, [identity.id, identity.generation, sourceId]);
  return job;
}

async function jobTargets(db: PoolClient, jobId: string): Promise<JobTarget[]> {
  return (await db.query<JobTarget>(`SELECT workspace_id,organization_id FROM momo_fleet_job_targets
    WHERE job_id=$1 ORDER BY position`, [jobId])).rows;
}

async function lockTargetWorkspaces(db: PoolClient, targets: JobTarget[]): Promise<boolean> {
  const byOrganization = new Map<string, string[]>();
  for (const { organization_id, workspace_id } of targets) {
    const ids = byOrganization.get(organization_id) ?? [];
    ids.push(workspace_id);
    byOrganization.set(organization_id, ids);
  }
  const organizations = [...byOrganization.keys()].sort();
  await lockOrganizations(db, organizations);
  for (const organization of organizations) {
    const ids = byOrganization.get(organization)!;
    if ((await lockWorkspaces(db, organization, ids)).length !== ids.length) return false;
  }
  return true;
}

async function lockAssignments(db: PoolClient, targets: JobTarget[]): Promise<Map<string, AssignedTarget>> {
  const { rows } = await db.query<AssignedTarget>(`SELECT a.workspace_id,a.organization_id,a.host_id,a.deleted_at,w.status
    FROM momo_fleet_assignments a JOIN momo_workspaces w ON w.id=a.workspace_id AND w.organization_id=a.organization_id
    WHERE a.workspace_id=ANY($1::uuid[]) ORDER BY a.workspace_id FOR SHARE OF a`, [targets.map(target => target.workspace_id)]);
  return new Map(rows.map(row => [row.workspace_id, row]));
}

async function lockDueJob(db: PoolClient, id: string): Promise<LockedJob | undefined> {
  const { rows: [job] } = await db.query<LockedJob>(`SELECT j.action,j.expected_revision,j.source_job_id,j.input_digest,j.input_payload,
    j.input_payload #>> '{release,architecture}' AS release_architecture
    FROM momo_fleet_jobs j JOIN momo_fleet_outbox o ON o.job_id=j.id
    WHERE j.id=$1 AND j.status='queued' AND o.available_at<=clock_timestamp() FOR UPDATE OF j FOR SHARE OF o`, [id]);
  return job;
}

async function validateRecoverySource(db: PoolClient, identity: FleetHostIdentity, host: HostRow, job: LockedJob, targets: JobTarget[], candidateId: string, replaced: ActiveJob | undefined): Promise<boolean> {
  if (job.source_job_id !== host.recovery_job_id) return false;
  if (!job.source_job_id) return job.action !== "recover" && job.action !== "rollback";
  const { rows: [source] } = await db.query<{ action: FleetAction; status: FleetJobStatus }>(`SELECT action,status FROM momo_fleet_jobs
    WHERE id=$1 AND host_id=$2 AND host_generation=$3 FOR SHARE`, [job.source_job_id, identity.id, identity.generation]);
  if (!source || source.status !== (replaced?.id === job.source_job_id ? "recovering" : "failed")) return false;
  if (job.action === "rollback" && !["upgrade", "recover", "rollback"].includes(source.action)) return false;
  const previous = await jobTargets(db, job.source_job_id);
  if (previous.length !== targets.length || !targets.every((target, index) => target.workspace_id === previous[index].workspace_id
    && target.organization_id === previous[index].organization_id)) return false;
  return source.action === "provision"
    ? matchesFleetPendingRecovery(db, identity, job.input_payload, candidateId)
    : job.input_payload.sourceObservationSha256 === undefined;
}

async function validateQueueHead(db: PoolClient, identity: FleetHostIdentity, host: HostRow, candidate: QueuedJob,
  targets: JobTarget[], assignments: Map<string, AssignedTarget>, replaced?: ActiveJob): Promise<Blocked | { job: LockedJob }> {
  if ((await firstDueJob(db, identity, host.recovery_job_id))?.id !== candidate.id) return blocked("queue_changed");
  const job = await lockDueJob(db, candidate.id);
  if (!job) return blocked("queue_changed");
  if (job.expected_revision !== host.registry_revision) return blocked("fleet_revision_conflict");
  if ((job.action === "provision" || job.action === "upgrade") && job.release_architecture !== host.architecture) return blocked("fleet_release_architecture");
  for (const target of targets) {
    const assignment = assignments.get(target.workspace_id);
    if (!assignment || assignment.host_id !== identity.id || assignment.organization_id !== target.organization_id || assignment.deleted_at) {
      return blocked("fleet_assignment_conflict");
    }
    if (assignment.status === "deleted" || (job.action !== "recover" && job.action !== "rollback" && !ordinaryLifecycle[job.action].includes(assignment.status))) {
      return blocked("fleet_lifecycle_conflict");
    }
  }
  if (!await validateRecoverySource(db, identity, host, job, targets, candidate.id, replaced)) return blocked("fleet_source_conflict");
  return { job };
}

async function reviewQueuedJob(db: PoolClient, identity: FleetHostIdentity, candidate: QueuedJob): Promise<FleetQueueReview> {
  if (!await isPlatformOperator(db, candidate.actor_user_id)) return blocked("operator_required");
  const targets = await jobTargets(db, candidate.id);
  if (!targets.length || !await lockTargetWorkspaces(db, targets)) return blocked("fleet_assignment_conflict");
  const host = await lockHost(db, identity);
  if (!host) return blocked("identity_conflict");
  const assignments = await lockAssignments(db, targets);
  if (await lockActiveJob(db, identity.id)) return blocked("queue_changed");
  const result = await validateQueueHead(db, identity, host, candidate, targets, assignments);
  return "job" in result ? { status: "preflight_passed", jobId: candidate.id } : result;
}

// A review result never grants a lease or authority to dispatch.
export async function reviewFleetQueue(pool: Pool, identity: FleetHostIdentity): Promise<FleetQueueReview> {
  if (!validIdentity(identity)) return blocked("identity_conflict");
  const observed = await transaction<FleetQueueReview | { candidate: QueuedJob }>(pool, async db => {
    const host = await lockHost(db, identity);
    if (!host) return blocked("identity_conflict");
    const active = await lockActiveJob(db, identity.id);
    if (active) return reconcileExpiredLease(db, identity, host, active);
    const candidate = await firstDueJob(db, identity, host.recovery_job_id);
    if (!candidate) return host.recovery_job_id ? blocked("fleet_recovery_required") : { status: "empty" };
    return { candidate };
  });
  if ("status" in observed) return observed;
  return transaction(pool, db => reviewQueuedJob(db, identity, observed.candidate));
}

async function readReservation(db: PoolClient, identity: FleetHostIdentity, claimId: string): Promise<Reservation | undefined> {
  return (await db.query<Reservation>(`SELECT *,expires_at<=clock_timestamp() AS expired FROM momo_fleet_claims
    WHERE host_id=$1 AND generation=$2 AND claim_id=$3`, [identity.id, identity.generation, claimId])).rows[0];
}

async function rejectReservation(db: PoolClient, identity: FleetHostIdentity, claimId: string, reason: BlockReason): Promise<Blocked> {
  await db.query(`UPDATE momo_fleet_claims SET state='rejected',rejection=$4
    WHERE host_id=$1 AND generation=$2 AND claim_id=$3 AND state='pending'`, [identity.id, identity.generation, claimId, reason]);
  return blocked(reason);
}

async function replayGrant(db: PoolClient, identity: FleetHostIdentity, host: HostRow, reservation: Reservation): Promise<FleetClaim> {
  const active = await lockActiveJob(db, identity.id);
  if (active?.id !== reservation.job_id || active.lease_owner !== reservation.claim_id) return reconciliation(reservation.job_id);
  const state = await reconcileExpiredLease(db, identity, host, active);
  if (state.status !== "blocked" || state.reason !== "host_busy") return state;
  const { rows: [job] } = await db.query<{ input_digest: string; input_payload: FleetJobInput; lease_expires_at: Date }>(`SELECT
    input_digest,input_payload,lease_expires_at FROM momo_fleet_jobs WHERE id=$1`, [reservation.job_id]);
  return reservation.credential_revision === identity.credentialRevision
    ? grant(identity.generation, reservation.credential_revision, reservation.claim_id, reservation.job_id, job) : reconciliation(reservation.job_id);
}

function grant(generation: string, credentialRevision: number, claimId: string, jobId: string, job: { input_digest: string; input_payload: FleetJobInput; lease_expires_at: Date }): FleetGrant {
  return { status: "claimed", claimId, jobId, generation, credentialRevision, inputDigest: job.input_digest, input: job.input_payload, expiresAt: job.lease_expires_at.toISOString() };
}

async function reserveQueueHead(db: PoolClient, identity: FleetHostIdentity, claimId: string): Promise<FleetClaim | ReservedCandidate> {
  const host = await lockHost(db, identity);
  if (!host) return blocked("identity_conflict");
  await db.query(`UPDATE momo_fleet_claims SET state='rejected',rejection=CASE
      WHEN generation<>$2 OR credential_revision<>$3 THEN 'identity_conflict' ELSE 'queue_changed' END
    WHERE host_id=$1 AND state='pending' AND (generation<>$2 OR credential_revision<>$3 OR expires_at<=clock_timestamp())`,
  [identity.id, identity.generation, identity.credentialRevision]);
  const existing = await readReservation(db, identity, claimId);
  if (existing) {
    if (existing.state === "granted") return replayGrant(db, identity, host, existing);
    if (existing.credential_revision !== identity.credentialRevision) return blocked("identity_conflict");
    if (existing.state === "rejected") return blocked(existing.rejection!);
    const { rows: [candidate] } = await db.query<QueuedJob>("SELECT id,actor_user_id,action FROM momo_fleet_jobs WHERE id=$1", [existing.job_id]);
    return { reservation: existing, candidate };
  }
  if ((await db.query("SELECT 1 FROM momo_fleet_claims WHERE host_id=$1 AND state='pending'", [identity.id])).rowCount) return blocked("host_busy");
  const active = await lockActiveJob(db, identity.id);
  if (active) {
    const conflict = activeConflict(identity, host, active);
    if (conflict) return conflict;
    if (active.phase === "host_confirmed" || active.status === "running") return reconcileExpiredLease(db, identity, host, active);
  }
  const candidate = await firstDueJob(db, identity, host.recovery_job_id);
  if (!candidate) return active ? reconciliation(active.id) : host.recovery_job_id ? blocked("fleet_recovery_required") : { status: "empty" };
  const { rows: [reservation] } = await db.query<Reservation>(`INSERT INTO momo_fleet_claims
    (host_id,generation,claim_id,credential_revision,job_id,replaced_job_id,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '30 seconds') RETURNING *,false AS expired`,
  [identity.id, identity.generation, claimId, identity.credentialRevision, candidate.id, active?.id ?? null]);
  return { reservation, candidate };
}

async function authorizeReservation(db: PoolClient, identity: FleetHostIdentity, { reservation, candidate }: ReservedCandidate): Promise<FleetClaim> {
  const { claim_id: claimId } = reservation;
  const operator = await isPlatformOperator(db, candidate.actor_user_id);
  const targets = operator ? await jobTargets(db, candidate.id) : [];
  const tenantLocked = targets.length > 0 && await lockTargetWorkspaces(db, targets);
  if (tenantLocked) await lockFleetRuntimeAccess(db, candidate.action, targets.map(target => target.workspace_id));
  const host = await lockHost(db, identity);
  if (!host) return blocked("identity_conflict");
  const current = await readReservation(db, identity, claimId);
  if (!current || current.credential_revision !== identity.credentialRevision) return blocked("identity_conflict");
  if (current.state === "granted") return replayGrant(db, identity, host, current);
  if (current.state === "rejected") return blocked(current.rejection!);
  const reject = (reason: BlockReason) => rejectReservation(db, identity, claimId, reason);
  if (current.expired) return reject("queue_changed");
  if ((await firstDueJob(db, identity, host.recovery_job_id))?.id !== candidate.id) return reject("queue_changed");
  const rejectIneligible = async (reason: BlockReason) => {
    await db.query(`UPDATE momo_fleet_jobs SET status='cancelled',phase='dispatch_refused',error_code=$2,updated_at=clock_timestamp()
      WHERE id=$1 AND status='queued'`, [candidate.id, reason]);
    return reject(reason);
  };
  if (!operator) return rejectIneligible("operator_required");
  if (!tenantLocked) return rejectIneligible("fleet_assignment_conflict");
  const assignments = await lockAssignments(db, targets);
  const active = await lockActiveJob(db, identity.id);
  if (active?.phase === "host_confirmed") {
    await reject("queue_changed");
    return finalization(active.id);
  }
  if ((active?.id ?? null) !== current.replaced_job_id || (active && active.status !== "recovering")) return reject("queue_changed");
  const conflict = active && activeConflict(identity, host, active);
  if (conflict) return reject(conflict.reason);
  const result = await validateQueueHead(db, identity, host, candidate, targets, assignments, active);
  if ((await readReservation(db, identity, claimId))?.expired !== false) return reject("queue_changed");
  if (!("job" in result)) return result.reason === "queue_changed" ? reject(result.reason) : rejectIneligible(result.reason);
  await db.query("SAVEPOINT fleet_runtime_grant");
  if (active) {
    await db.query(`UPDATE momo_fleet_jobs SET status='failed',phase='recovery_delegated',error_code='effect_unknown',updated_at=clock_timestamp()
      WHERE id=$1`, [active.id]);
  }
  await restrictFleetRuntimeAccess(db, result.job.action, targets.map(target => target.workspace_id));
  const { rows: [lease] } = await db.query<{ lease_expires_at: Date }>(`UPDATE momo_fleet_jobs SET status='running',phase='claimed',
    lease_owner=$2,lease_expires_at=clock_timestamp()+interval '2 minutes',attempt_count=attempt_count+1,updated_at=clock_timestamp()
    WHERE id=$1 RETURNING lease_expires_at`, [candidate.id, claimId]);
  const authorized = await db.query(`UPDATE momo_fleet_claims SET state='granted'
    WHERE host_id=$1 AND generation=$2 AND claim_id=$3 AND state='pending' AND expires_at>clock_timestamp()`,
  [identity.id, identity.generation, claimId]);
  if (authorized.rowCount !== 1) {
    await db.query("ROLLBACK TO SAVEPOINT fleet_runtime_grant");
    await db.query("RELEASE SAVEPOINT fleet_runtime_grant");
    return reject("queue_changed");
  }
  await db.query("RELEASE SAVEPOINT fleet_runtime_grant");
  return grant(identity.generation, current.credential_revision, claimId, candidate.id, { ...result.job, ...lease });
}

export async function claimFleetJob(pool: Pool, identity: FleetHostIdentity, claimId: string): Promise<FleetClaim> {
  if (!validIdentity(identity) || !operatorUuid.safeParse(claimId).success) return blocked("identity_conflict");
  const reserved = await fleetDispatchTransaction(pool, db => reserveQueueHead(db, identity, claimId));
  if ("status" in reserved) return reserved;
  return fleetDispatchTransaction(pool, db => authorizeReservation(db, identity, reserved));
}

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const receiptFields = {
  jobId: operatorUuid,
  claimId: operatorUuid,
  inputDigest: digest,
  commandDigest: digest,
  workspaceId: operatorUuid.nullable(),
  sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
};
const receiptSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...receiptFields, kind: z.literal("progress") }),
  z.strictObject({ ...receiptFields, kind: z.literal("succeeded"), workspaceId: z.null() }),
  z.strictObject({ ...receiptFields, kind: z.literal("uncertain"), errorCode: z.enum(["host_busy", "host_offline", "identity_conflict",
    "health_failed", "artifact_invalid", "operator_required", "backup_restore_required", "execution_failed", "effect_unknown", "input_conflict"]) }),
]);
export type FleetReceipt = z.infer<typeof receiptSchema>;
export type FleetReceiptResult = Blocked | { status: "accepted"; sequence: number; replay: boolean };

async function storeReceipt(db: PoolClient, identity: FleetHostIdentity, host: HostRow, receipt: FleetReceipt): Promise<FleetReceiptResult> {
  const { claimId, jobId, inputDigest, commandDigest, workspaceId, sequence } = receipt;
  const conflict = () => blocked("fleet_receipt_conflict");
  const accepted = (replay: boolean) => ({ status: "accepted" as const, sequence, replay });
  const { rows: [job] } = await db.query<{ input_digest: string; input_payload: FleetJobInput; state: Reservation["state"] }>(`SELECT
    j.input_digest,j.input_payload,c.state FROM momo_fleet_jobs j JOIN momo_fleet_claims c
    ON c.job_id=j.id AND c.host_id=j.host_id AND c.generation=j.host_generation
    WHERE j.id=$1 AND j.host_id=$2 AND j.host_generation=$3 AND c.claim_id=$4`, [jobId, identity.id, identity.generation, claimId]);
  if (job?.state !== "granted" || job.input_digest !== inputDigest) return conflict();
  const registration = encodeFleetRegistration(job.input_payload);
  if (!registration || registration.digest !== inputDigest || registration.input.hostId !== identity.id) return conflict();
  const command = fleetCommandFromRegistration(registration.input, jobId, identity.generation);
  if (!command || fleetCommandDigest(command) !== commandDigest) return conflict();
  const payload = JSON.stringify(receipt);
  const { rows: [exact] } = await db.query<{ matches: boolean }>(`SELECT job_id=$4 AND payload=$5::jsonb AS matches FROM momo_fleet_events
    WHERE host_id=$1 AND generation=$2 AND sequence=$3`, [identity.id, identity.generation, sequence, jobId, payload]);
  if (exact) return exact.matches ? accepted(true) : conflict();
  const active = await lockActiveJob(db, identity.id);
  if (active?.id !== jobId || active.lease_owner !== claimId || activeConflict(identity, host, active)) return conflict();
  const { rows: [head] } = await db.query<{ sequence: string }>(`SELECT sequence FROM momo_fleet_events
    WHERE host_id=$1 AND generation=$2 ORDER BY sequence DESC LIMIT 1`, [identity.id, identity.generation]);
  if (head && Number(head.sequence) >= sequence) return conflict();
  const { rows: [previous] } = await db.query<{ kind: FleetReceipt["kind"]; command_digest: string }>(`SELECT payload->>'kind' AS kind,
    payload->>'commandDigest' AS command_digest FROM momo_fleet_events WHERE job_id=$1 ORDER BY sequence DESC LIMIT 1`, [jobId]);
  if (previous && (previous.kind !== "progress" || previous.command_digest !== commandDigest)) return conflict();
  if (workspaceId && !(await db.query("SELECT 1 FROM momo_fleet_job_targets WHERE job_id=$1 AND workspace_id=$2", [jobId, workspaceId])).rowCount) return conflict();
  if (receipt.kind === "progress" && active.status === "running") await reconcileExpiredLease(db, identity, host, active);
  await db.query("INSERT INTO momo_fleet_events(host_id,generation,sequence,job_id,payload) VALUES($1,$2,$3,$4,$5::jsonb)",
    [identity.id, identity.generation, sequence, jobId, payload]);
  if (receipt.kind === "progress") {
    await db.query(`UPDATE momo_fleet_jobs SET phase='host_in_progress',current_workspace_id=$2,updated_at=clock_timestamp() WHERE id=$1`,
      [jobId, workspaceId]);
  } else {
    await markRecovery(db, identity, host, active);
    await db.query(`UPDATE momo_fleet_jobs SET status='recovering',phase=$2,error_code=$3,current_workspace_id=$4,updated_at=clock_timestamp()
      WHERE id=$1`, [jobId, receipt.kind === "succeeded" ? "host_confirmed" : "host_effect_unconfirmed",
      receipt.kind === "uncertain" ? receipt.errorCode : null, workspaceId]);
  }
  return accepted(false);
}

export async function recordFleetReceipt(pool: Pool, identity: FleetHostIdentity, raw: unknown): Promise<FleetReceiptResult> {
  if (!validIdentity(identity)) return blocked("identity_conflict");
  const result = receiptSchema.safeParse(raw);
  if (!result.success) return blocked("invalid_fleet_receipt");
  return fleetDispatchTransaction(pool, async db => {
    const host = await lockHost(db, identity);
    return host ? storeReceipt(db, identity, host, result.data) : blocked("identity_conflict");
  });
}
