import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { fleetCommandDigest } from "../../../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { encodeFleetPendingObservation, type FleetPendingObservationInput, type FleetPendingObservationResult } from "../../../packages/platform-contracts/src/fleet-pending-observation.ts";
import { encodeFleetRegistration } from "../../../packages/platform-contracts/src/fleet-registration.ts";
import type { FleetJobInput } from "../../../packages/platform-contracts/src/fleet-registration.ts";
import { isPlatformOperator } from "./fleet-authorization.ts";
import { fleetDispatchTransaction } from "./fleet-dispatch-database.ts";
import type { FleetHostIdentity } from "./fleet-dispatch.ts";
import { operatorUuid } from "./operator-pagination.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";

interface Source {
  id: string; host_id: string; host_generation: string; actor_user_id: string; action: string; expected_revision: string;
  input_digest: string; input_payload: unknown; source_job_id: string | null; target_count: number; status: string; phase: string;
  lease_owner: string | null; lease_expired: boolean; created_at: Date;
}
interface Host {
  generation: string; credential_revision: number; registry_revision: string; recovery_job_id: string | null; revoked_at: Date | null; domain: string;
}
interface Seed {
  id: string; job_id: string; host_id: string; generation: string; claim_id: string; credential_revision: number;
  workspace_id: string; binding_id: string; snapshot_revision: string; acknowledged_at: Date | null; origin: string;
  input_digest: string;
}
interface Observation {
  source_job_id: string; host_id: string; generation: string; claim_id: string; credential_revision: number; workspace_id: string;
  input_digest: string; command_digest: string; base_revision: string; base_sha256: string; claim_revision: string; claim_sha256: string;
  source_publication_sha256: string; observation_sha256: string;
}
type Reason = Extract<FleetPendingObservationResult, { status: "blocked" }>["reason"];
type Encoded = NonNullable<ReturnType<typeof encodeFleetPendingObservation>>;
const blocked = (reason: Reason): FleetPendingObservationResult => ({ status: "blocked", reason });

function originalCommandDigest(source: Source, host: Host, slug: string, seed: Seed): string | null {
  const registration = encodeFleetRegistration(source.input_payload), revision = Number(seed.snapshot_revision);
  if (!registration || registration.digest !== source.input_digest || registration.input.action !== "provision" || !registration.input.release
    || registration.input.hostId !== source.host_id || registration.input.expectedRevision !== 1 || registration.input.workspaceIds.length !== 1
    || registration.input.workspaceIds[0] !== seed.workspace_id || !Number.isSafeInteger(revision) || revision < 1
    || seed.origin !== `https://${slug}.${host.domain}`) return null;
  const createdAt = source.created_at.toISOString();
  const metadata = JSON.stringify({ bindingId: seed.binding_id, workspaceId: seed.workspace_id, workspaceSlug: slug,
    publicOrigin: seed.origin, credentialRef: seed.id, revision, createdAt });
  const seedSha256 = createHash("sha256").update("momo.fleet.provisioning.v1\n").update(metadata).digest("hex");
  return fleetCommandDigest({ version: 1, kind: "remote", action: "provision", operationId: source.id, hostId: source.host_id,
    generation: source.host_generation, expectedRevision: 1, workspaceIds: registration.input.workspaceIds, release: registration.input.release,
    workspaceSlug: slug, createdAt, seedRef: seed.id, seedSha256 });
}

function fromObservation(row: Observation): Encoded | null {
  return encodeFleetPendingObservation({ schemaVersion: 1, hostId: row.host_id, generation: row.generation, sourceOperationId: row.source_job_id,
    claimId: row.claim_id, inputDigest: row.input_digest, commandDigest: row.command_digest, workspaceId: row.workspace_id,
    base: { revision: Number(row.base_revision), sha256: row.base_sha256 }, claim: { revision: Number(row.claim_revision), sha256: row.claim_sha256 },
    sourcePublicationSha256: row.source_publication_sha256 }, row.credential_revision);
}

async function observe(db: PoolClient, identity: FleetHostIdentity, encoded: Encoded): Promise<FleetPendingObservationResult> {
  const input = encoded.input;
  const { rows: [initial] } = await db.query<Source>("SELECT * FROM momo_fleet_jobs WHERE id=$1", [input.sourceOperationId]);
  if (!initial || initial.host_id !== identity.id || initial.host_generation !== identity.generation || initial.action !== "provision"
    || initial.input_digest !== input.inputDigest) return blocked("fleet_source_conflict");
  const registration = encodeFleetRegistration(initial.input_payload);
  if (!registration || registration.digest !== input.inputDigest || registration.input.action !== "provision"
    || registration.input.workspaceIds.length !== 1 || registration.input.workspaceIds[0] !== input.workspaceId) return blocked("fleet_source_conflict");
  if (!await isPlatformOperator(db, initial.actor_user_id)) return blocked("operator_required");
  const organizationId = await lockWorkspaceAuthority(db, input.workspaceId);
  if (!organizationId) return blocked("fleet_source_conflict");
  const { rows: [host] } = await db.query<Host>("SELECT * FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE", [identity.id]);
  if (!host || host.revoked_at || host.generation !== identity.generation || host.credential_revision !== identity.credentialRevision) return blocked("identity_conflict");
  const { rows: [assignment] } = await db.query<{ host_id: string; organization_id: string; slug: string; deleted_at: Date | null }>(
    "SELECT host_id,organization_id,slug,deleted_at FROM momo_fleet_assignments WHERE workspace_id=$1 FOR SHARE", [input.workspaceId]);
  const { rows: [workspace] } = await db.query<{ status: string; slug: string }>("SELECT status,slug FROM momo_workspaces WHERE id=$1", [input.workspaceId]);
  if (!assignment || assignment.host_id !== identity.id || assignment.organization_id !== organizationId || assignment.deleted_at
    || !workspace || workspace.slug !== assignment.slug) return blocked("fleet_source_conflict");
  const { rows: [source] } = await db.query<Source>(`SELECT *,lease_expires_at<=clock_timestamp() AS lease_expired
    FROM momo_fleet_jobs WHERE id=$1 FOR UPDATE`, [input.sourceOperationId]);
  const { rows: [claim] } = await db.query<{ job_id: string; state: string; credential_revision: number }>(`SELECT job_id,state,credential_revision
    FROM momo_fleet_claims WHERE host_id=$1 AND generation=$2 AND claim_id=$3 FOR SHARE`, [identity.id, identity.generation, input.claimId]);
  const targets = (await db.query<{ workspace_id: string; organization_id: string }>(`SELECT workspace_id,organization_id
    FROM momo_fleet_job_targets WHERE job_id=$1 ORDER BY position FOR SHARE`, [input.sourceOperationId])).rows;
  const { rows: [seed] } = await db.query<Seed>(`SELECT s.*,b.origin FROM momo_fleet_seeds s
    JOIN momo_runtime_bindings b ON b.id=s.binding_id AND b.workspace_id=s.workspace_id WHERE s.job_id=$1 FOR SHARE OF s`, [input.sourceOperationId]);
  if (!source || source.host_id !== identity.id || source.host_generation !== identity.generation || source.action !== "provision"
    || source.source_job_id !== null || source.expected_revision !== "1" || source.target_count !== 1 || source.input_digest !== input.inputDigest
    || source.lease_owner !== input.claimId || !claim || claim.job_id !== source.id || claim.state !== "granted"
    || claim.credential_revision !== identity.credentialRevision || targets.length !== 1 || targets[0]!.workspace_id !== input.workspaceId
    || targets[0]!.organization_id !== organizationId || !seed || seed.host_id !== identity.id || seed.generation !== identity.generation
    || seed.claim_id !== input.claimId || seed.credential_revision !== identity.credentialRevision || seed.workspace_id !== input.workspaceId || seed.input_digest !== input.inputDigest
    || originalCommandDigest(source, host, assignment.slug, seed) !== input.commandDigest) return blocked("fleet_source_conflict");
  const { rows: [existing] } = await db.query<Observation>("SELECT * FROM momo_fleet_pending_observations WHERE source_job_id=$1", [source.id]);
  const accepted = (replay: boolean): FleetPendingObservationResult => ({ status: "observed", observationSha256: encoded.digest, claim: input.claim, replay });
  if (existing) {
    const previous = fromObservation(existing);
    if (!previous || previous.digest !== existing.observation_sha256 || previous.payload !== encoded.payload) return blocked("fleet_observation_conflict");
    if (BigInt(host.registry_revision) < BigInt(input.claim.revision)) return blocked("fleet_revision_conflict");
    return accepted(true);
  }
  const active = (await db.query<{ id: string }>("SELECT id FROM momo_fleet_jobs WHERE host_id=$1 AND status IN ('running','recovering') FOR UPDATE", [identity.id])).rows;
  if (source.status !== "recovering" || source.phase === "host_confirmed" || source.lease_expired !== true || host.recovery_job_id !== source.id
    || active.length !== 1 || active[0]!.id !== source.id || workspace.status !== "provisioning" || seed.acknowledged_at !== null) return blocked("fleet_source_conflict");
  if (host.registry_revision !== String(input.base.revision)) return blocked("fleet_revision_conflict");
  const changed = await db.query(`UPDATE momo_fleet_hosts SET registry_revision=$2 WHERE id=$1 AND generation=$3
    AND credential_revision=$4 AND revoked_at IS NULL AND registry_revision=$5 AND recovery_job_id=$6`,
  [identity.id, input.claim.revision, identity.generation, identity.credentialRevision, input.base.revision, source.id]);
  if (changed.rowCount !== 1) return blocked("fleet_revision_conflict");
  await insertObservation(db, identity.credentialRevision, input, encoded.digest);
  return accepted(false);
}

async function insertObservation(db: PoolClient, credentialRevision: number, input: FleetPendingObservationInput, observationSha256: string) {
  await db.query(`INSERT INTO momo_fleet_pending_observations(source_job_id,host_id,generation,claim_id,credential_revision,workspace_id,
    input_digest,command_digest,base_revision,base_sha256,claim_revision,claim_sha256,source_publication_sha256,observation_sha256)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
  [input.sourceOperationId, input.hostId, input.generation, input.claimId, credentialRevision, input.workspaceId, input.inputDigest, input.commandDigest,
    input.base.revision, input.base.sha256, input.claim.revision, input.claim.sha256, input.sourcePublicationSha256, observationSha256]);
}

export async function recordFleetPendingObservation(pool: Pool, identity: FleetHostIdentity, raw: unknown): Promise<FleetPendingObservationResult> {
  if (!operatorUuid.safeParse(identity.id).success || !operatorUuid.safeParse(identity.generation).success
    || !Number.isInteger(identity.credentialRevision) || identity.credentialRevision < 1 || identity.credentialRevision > 2_147_483_647) return blocked("identity_conflict");
  const encoded = encodeFleetPendingObservation(raw, identity.credentialRevision);
  if (!encoded) return blocked("invalid_pending_observation");
  if (encoded.input.hostId !== identity.id || encoded.input.generation !== identity.generation) return blocked("identity_conflict");
  return fleetDispatchTransaction(pool, db => observe(db, identity, encoded));
}

export async function readFleetPendingObservation(db: PoolClient, sourceOperationId: string) {
  const { rows: [row] } = await db.query<Observation>("SELECT * FROM momo_fleet_pending_observations WHERE source_job_id=$1 FOR SHARE", [sourceOperationId]);
  if (!row) return null;
  const encoded = fromObservation(row);
  return encoded && encoded.digest === row.observation_sha256
    ? { ...encoded, credentialRevision: row.credential_revision } : null;
}

export async function readFleetPendingRecovery(db: PoolClient, sourceOperationId: string): Promise<
  { expectedRevision: 2; sourceObservationSha256: string } | undefined> {
  const observation = await readFleetPendingObservation(db, sourceOperationId);
  if (!observation) return;
  const input = observation.input;
  const { rowCount } = await db.query(`SELECT j.id FROM momo_fleet_jobs j
    JOIN momo_fleet_hosts h ON h.id=j.host_id AND h.generation=j.host_generation
    JOIN momo_fleet_assignments a ON a.host_id=h.id AND a.workspace_id=$4 AND a.deleted_at IS NULL
    JOIN momo_fleet_job_targets t ON t.job_id=j.id AND t.workspace_id=a.workspace_id AND t.organization_id=a.organization_id
    JOIN momo_workspaces w ON w.id=a.workspace_id AND w.organization_id=a.organization_id AND w.status='provisioning'
    WHERE j.id=$1 AND j.host_id=$2 AND j.host_generation=$3 AND j.action='provision' AND j.status='recovering'
      AND j.phase<>'host_confirmed' AND j.lease_expires_at<=clock_timestamp()
      AND h.revoked_at IS NULL AND h.credential_revision=$5 AND h.registry_revision=2 AND h.recovery_job_id=j.id
      AND NOT EXISTS(SELECT 1 FROM momo_fleet_jobs child WHERE child.source_job_id=j.id AND child.status<>'cancelled')`,
  [sourceOperationId, input.hostId, input.generation, input.workspaceId, observation.credentialRevision]);
  if (rowCount === 1) return { expectedRevision: 2, sourceObservationSha256: observation.digest };
}

export async function matchesFleetPendingRecovery(db: PoolClient, identity: FleetHostIdentity, input: FleetJobInput, candidateId?: string): Promise<boolean> {
  if (input.action !== "recover" || !input.sourceOperationId || !input.sourceObservationSha256) return false;
  const observation = await readFleetPendingObservation(db, input.sourceOperationId);
  if (!observation || observation.digest !== input.sourceObservationSha256 || observation.credentialRevision !== identity.credentialRevision
    || observation.input.hostId !== identity.id || observation.input.generation !== identity.generation
    || input.expectedRevision !== observation.input.claim.revision || input.workspaceIds.length !== 1
    || input.workspaceIds[0] !== observation.input.workspaceId) return false;
  const workspace = await db.query("SELECT id FROM momo_workspaces WHERE id=$1 AND status='provisioning'", [observation.input.workspaceId]);
  if (workspace.rowCount !== 1) return false;
  const children = (await db.query<{ id: string }>("SELECT id FROM momo_fleet_jobs WHERE source_job_id=$1 AND status<>'cancelled' FOR SHARE", [input.sourceOperationId])).rows;
  return candidateId ? children.length === 1 && children[0]!.id === candidateId : children.length === 0;
}
