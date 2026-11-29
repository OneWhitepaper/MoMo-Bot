import { randomUUID } from "node:crypto";
import type { FleetAccountAction, FleetAction, FleetJobStatus, FleetJobSummary, FleetRegistrationTarget, FleetRelease, WorkspaceStatus } from "@momo/platform-contracts";
import type { Pool, PoolClient } from "pg";
import { canonicalFleetJSON } from "../../../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { encodeFleetRegistration, fleetJobUuid, type FleetJobInput } from "../../../packages/platform-contracts/src/fleet-registration.ts";
import { recordAudit } from "./authorization.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { requirePlatformOperator } from "./fleet-authorization.ts";
import { matchesFleetPendingRecovery, readFleetPendingRecovery } from "./fleet-pending-observation.ts";
import { operatorMissing } from "./operator-pagination.ts";
import { lockOrganizations, lockWorkspaces } from "./workspace-locks.ts";

export type { FleetJobInput } from "../../../packages/platform-contracts/src/fleet-registration.ts";

interface FleetJobSummaryRow {
  id: string;
  host_id: string;
  action: FleetAction;
  status: FleetJobStatus;
  current_workspace_id: string | null;
  phase: string;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
}

interface FleetJobRow extends FleetJobSummaryRow {
  input_digest: string;
  input_payload: FleetJobInput;
}

interface FleetHostRow {
  generation: string;
  credential_revision: number;
  architecture: FleetRelease["architecture"];
  registry_revision: string;
  recovery_job_id: string | null;
  revoked_at: Date | null;
}

interface TargetRow { id: string; organization_id: string; status: WorkspaceStatus }
interface AssignmentRow { workspace_id: string; organization_id: string; host_id: string; deleted_at: Date | null }

const error = {
  invalid: () => new PlatformError(400, "invalid_fleet_job", "主机任务参数不符合要求。"),
  replay: () => new PlatformError(409, "fleet_request_conflict", "此请求标识已经登记了其他主机任务。"),
  assignment: () => new PlatformError(409, "fleet_assignment_conflict", "工作区不属于所选主机。"),
  lifecycle: () => new PlatformError(409, "fleet_lifecycle_conflict", "工作区当前状态不允许登记此操作。"),
  source: () => new PlatformError(409, "fleet_source_conflict", "恢复请求与原主机任务的范围或状态不匹配。"),
};

function summary(row: FleetJobSummaryRow, workspaceIds: string[]): FleetJobSummary {
  return { id: row.id, hostId: row.host_id, workspaceIds, action: row.action, status: row.status,
    currentWorkspaceId: row.current_workspace_id, phase: row.phase, errorCode: row.error_code, canRecover: false, canRollback: false,
    createdAt: row.created_at.toISOString(), updatedAt: row.updated_at.toISOString() };
}

export async function readFleetJob(db: PoolClient, id: string): Promise<FleetJobSummary> {
  if (!fleetJobUuid.safeParse(id).success) throw operatorMissing();
  const { rows: [row] } = await db.query<FleetJobSummaryRow & { workspace_ids: string[] }>(`SELECT
    j.id, j.host_id, j.action, j.status, j.current_workspace_id, j.phase, j.error_code, j.created_at, j.updated_at,
    ARRAY(SELECT t.workspace_id FROM momo_fleet_job_targets t WHERE t.job_id=j.id ORDER BY t.position) AS workspace_ids
    FROM momo_fleet_jobs j WHERE j.id=$1`, [id]);
  if (!row) throw operatorMissing();
  const result = summary(row, row.workspace_ids);
  if (row.action === "provision" && row.status === "recovering") {
    const pendingRecovery = await readFleetPendingRecovery(db, row.id);
    if (pendingRecovery) return { ...result, canRecover: true, pendingRecovery };
  }
  return result;
}

async function workspacesForJob(db: PoolClient, ids: string[]): Promise<TargetRow[]> {
  const read = () => db.query<TargetRow>("SELECT id,organization_id,status FROM momo_workspaces WHERE id=ANY($1::uuid[]) ORDER BY id", [ids]);
  const { rows: initial } = await read();
  if (initial.length !== ids.length) throw error.assignment();
  const organizations = [...new Set(initial.map(row => row.organization_id))].sort();
  await lockOrganizations(db, organizations);
  for (const organizationId of organizations) {
    const targets = initial.filter(row => row.organization_id === organizationId).map(row => row.id);
    if ((await lockWorkspaces(db, organizationId, targets)).length !== targets.length) throw error.assignment();
  }
  return (await read()).rows;
}

const lifecycle: Record<Exclude<FleetAction, "recover" | "rollback">, readonly WorkspaceStatus[]> = {
  provision: ["registered"], suspend: ["running"], resume: ["suspended", "retained"],
  retain: ["running", "suspended"], purge: ["retained"], upgrade: ["running"],
};

async function confirmRecoveryScope(db: PoolClient, input: FleetJobInput, host: FleetHostRow): Promise<void> {
  const sourceId = input.sourceOperationId;
  if (!sourceId) {
    if (host.recovery_job_id) throw new PlatformError(409, "fleet_recovery_required", "主机有未处理的恢复任务。");
    return;
  }
  if (host.recovery_job_id !== sourceId) throw error.source();
  const { rows: [source] } = await db.query<Pick<FleetJobRow, "status" | "input_payload" | "action">>(`SELECT status,input_payload,action FROM momo_fleet_jobs
    WHERE id=$1 AND host_id=$2 AND host_generation=$3 FOR SHARE`, [sourceId, input.hostId, host.generation]);
  if (!source || !["recovering", "failed"].includes(source.status)) throw error.source();
  if (input.action === "rollback" && !["upgrade", "recover", "rollback"].includes(source.action)) throw error.source();
  const previous = source.input_payload.workspaceIds;
  if (input.workspaceIds.length !== previous.length || input.workspaceIds.some((id, i) => id !== previous[i])) throw error.source();
  if (source.action === "provision") {
    if (!await matchesFleetPendingRecovery(db, { id: input.hostId, generation: host.generation, credentialRevision: host.credential_revision }, input)) throw error.source();
  } else if (input.sourceObservationSha256 !== undefined) throw error.source();
}

type FleetRegistration = NonNullable<ReturnType<typeof encodeFleetRegistration>>;
const accountActions = ["suspend", "resume", "retain", "purge"] as const satisfies readonly FleetAccountAction[];

type FleetRegistrationTargetRow = TargetRow & {
  name: string; organization_name: string; host_id: string; host_name: string; registry_revision: string; recovery_job_id: string | null;
};

export async function readFleetRegistrationTarget(db: PoolClient, id: string): Promise<FleetRegistrationTarget> {
  if (!fleetJobUuid.safeParse(id).success) throw operatorMissing();
  const { rows: [row] } = await db.query<FleetRegistrationTargetRow>(`SELECT w.id,w.name,w.status,w.organization_id,o.name AS organization_name,
    h.id AS host_id,h.name AS host_name,h.registry_revision,h.recovery_job_id
    FROM momo_workspaces w JOIN momo_organizations o ON o.id=w.organization_id
    JOIN momo_fleet_assignments a ON a.workspace_id=w.id AND a.organization_id=w.organization_id
    JOIN momo_fleet_hosts h ON h.id=a.host_id
    WHERE w.id=$1 AND w.status<>'deleted' AND a.deleted_at IS NULL AND h.revoked_at IS NULL`, [id]);
  if (!row) throw operatorMissing();
  return {
    workspace: { id: row.id, organizationId: row.organization_id, organizationName: row.organization_name, name: row.name, status: row.status },
    host: { id: row.host_id, name: row.host_name, registryRevision: Number(row.registry_revision) },
    allowedActions: row.recovery_job_id ? [] : accountActions.filter(action => lifecycle[action].includes(row.status)),
  };
}

export async function enqueueAccountFleetJob(db: PoolClient, actorId: string, raw: unknown): Promise<FleetJobSummary> {
  const registration = encodeFleetRegistration(raw);
  if (!registration || !accountActions.some(action => action === registration.input.action)) throw error.invalid();
  return writeFleetJob(db, actorId, registration);
}

export async function enqueueOperatorFleetJob(db: PoolClient, actorId: string, raw: unknown): Promise<FleetJobSummary> {
  const registration = encodeFleetRegistration(raw);
  if (!registration || (!accountActions.some(action => action === registration.input.action)
    && !(registration.input.action === "recover" && registration.input.sourceObservationSha256))) throw error.invalid();
  return writeFleetJob(db, actorId, registration);
}

export async function enqueueFleetJob(pool: Pool, actorId: string, raw: unknown): Promise<FleetJobSummary> {
  const registration = encodeFleetRegistration(raw);
  if (!registration) throw error.invalid();
  return transaction(pool, async db => {
    await requirePlatformOperator(db, actorId);
    return writeFleetJob(db, actorId, registration);
  });
}

async function writeFleetJob(db: PoolClient, actorId: string, { input, payload, digest }: FleetRegistration): Promise<FleetJobSummary> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1208369550))", [JSON.stringify([actorId, input.requestId])]);
  const { rows: [existing] } = await db.query<FleetJobRow>("SELECT * FROM momo_fleet_jobs WHERE actor_user_id=$1 AND request_id=$2", [actorId, input.requestId]);
  if (existing) {
    if (existing.input_digest !== digest || canonicalFleetJSON(existing.input_payload) !== payload) throw error.replay();
    return summary(existing, existing.input_payload.workspaceIds);
  }
  const targets = await workspacesForJob(db, input.workspaceIds);
  const { rows: [host] } = await db.query<FleetHostRow>(`SELECT generation, credential_revision, architecture, registry_revision, recovery_job_id, revoked_at
    FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE`, [input.hostId]);
  if (!host || host.revoked_at) throw new PlatformError(409, "fleet_host_unavailable", "所选主机不可用。");
  if (Number(host.registry_revision) !== input.expectedRevision) throw new PlatformError(409, "fleet_revision_conflict", "主机版本已经变更，请刷新后重新登记任务。");
  if (input.release && input.release.architecture !== host.architecture) throw new PlatformError(409, "fleet_release_architecture", "软件包架构不适用于所选主机。");
  const { rows: assignments } = await db.query<AssignmentRow>(`SELECT workspace_id,organization_id,host_id,deleted_at FROM momo_fleet_assignments
    WHERE workspace_id=ANY($1::uuid[]) ORDER BY workspace_id FOR UPDATE`, [input.workspaceIds]);
  const assigned = new Map(assignments.map(row => [row.workspace_id, row]));
  for (const target of targets) {
    const row = assigned.get(target.id);
    if (!row || row.host_id !== input.hostId || row.organization_id !== target.organization_id || row.deleted_at) throw error.assignment();
    if (target.status === "deleted" || (input.action !== "recover" && input.action !== "rollback" && !lifecycle[input.action].includes(target.status))) throw error.lifecycle();
  }
  await confirmRecoveryScope(db, input, host);
  const { rows: [job] } = await db.query<FleetJobRow>(`INSERT INTO momo_fleet_jobs
    (id,host_id,host_generation,actor_user_id,request_id,action,expected_revision,input_digest,input_payload,source_job_id,target_count)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11) RETURNING *`,
  [randomUUID(), input.hostId, host.generation, actorId, input.requestId, input.action, input.expectedRevision, digest, payload, input.sourceOperationId ?? null, targets.length]);
  const organizations = new Map(targets.map(row => [row.id, row.organization_id]));
  await db.query(`INSERT INTO momo_fleet_job_targets (job_id,host_id,host_generation,workspace_id,organization_id,position)
    SELECT $1,$2,$3,target.workspace_id,target.organization_id,(target.position - 1)::integer
    FROM unnest($4::uuid[],$5::uuid[]) WITH ORDINALITY AS target(workspace_id,organization_id,position)`,
  [job.id, job.host_id, host.generation, input.workspaceIds, input.workspaceIds.map(id => organizations.get(id))]);
  await db.query("INSERT INTO momo_fleet_outbox(job_id) VALUES($1)", [job.id]);
  for (const organizationId of [...new Set(organizations.values())].sort()) {
    await recordAudit(db, organizationId, actorId, "fleet.job_queued", job.id);
  }
  return summary(job, job.input_payload.workspaceIds);
}
