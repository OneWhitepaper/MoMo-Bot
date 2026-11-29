import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { parseFleetJournalRecord, type FleetCheckpoint, type FleetJournalErrorCode, type FleetJournalRecord } from "./fleet-journal-record.ts";
import { createFleetRegistryMetadataClaim } from "./fleet-registry-claim.ts";
import { parseFleetRegistryV2 } from "./fleet-registry.ts";

const retentionPhases = ["revoke_access", "stop_service", "disable_service", "confirm_stopped", "remove_site", "remove_environment", "confirm_retention"] as const;
type RetentionStep = Readonly<{ phase: typeof retentionPhases[number]; workspaceId: string }>;
type RetentionDecision = { kind: "queued" | "cancelled" | "ready_to_finalize" | "complete" }
  | { kind: "next" | "observe"; step: RetentionStep }
  | { kind: "blocked"; step: RetentionStep | null; errorCode: FleetJournalErrorCode };
type RetentionProgress = Readonly<{ checkpoints: number; checkpointSha256: string }>;

const issuedProgress = new WeakMap<RetentionProgress, { planSha256: string; status: FleetJournalRecord["status"]; errorCode: FleetJournalErrorCode | null }>();

function checkpointDigest(checkpoints: FleetCheckpoint[]): string {
  return createHash("sha256").update(JSON.stringify(checkpoints)).digest("hex");
}

function inconsistent(): never { throw new Error("Fleet retention history is inconsistent with the plan"); }

function nextDecision(steps: readonly RetentionStep[], record: FleetJournalRecord): RetentionDecision {
  let confirmed = 0;
  for (const checkpoint of record.checkpoints) {
    const step = steps[confirmed];
    if (!step || checkpoint.phase !== step.phase || checkpoint.workspaceId !== step.workspaceId) inconsistent();
    if (checkpoint.outcome === "confirmed") confirmed++;
  }
  const step = steps[confirmed] ?? null;
  const outcome = record.checkpoints.at(-1)?.outcome;
  switch (record.status) {
    case "queued": return { kind: "queued" };
    case "cancelled": return { kind: "cancelled" };
    case "succeeded":
      if (step) inconsistent();
      return { kind: "complete" };
    case "running":
      if (!step) return { kind: "ready_to_finalize" };
      return { kind: outcome === "started" ? "observe" : "next", step };
    case "recovering":
      if (step && record.errorCode === "effect_unknown" && (outcome === "started" || outcome === "unknown")) return { kind: "observe", step };
      break;
    case "failed": break;
  }
  if (!record.errorCode) inconsistent();
  return { kind: "blocked", step, errorCode: record.errorCode };
}

/** Plans retention without executing effects. Confirmed phases require measured platform and host postconditions before durable publication. */
export function planFleetRetention(baseRegistryRaw: string, input: unknown) {
  const claim = createFleetRegistryMetadataClaim(baseRegistryRaw, input);
  const { command, inputSha256 } = createFleetCommandIdentity(input);
  if (command.kind !== "remote" || command.action !== "retain") throw new Error("Fleet retention requires a retain command");
  const target = Object.values(claim.registry.workspaces).find((row) => row.reservation.workspaceId === command.workspaceIds[0])!;
  const reservation = Object.freeze({ ...target.reservation });
  const steps: readonly RetentionStep[] = Object.freeze(retentionPhases.map((phase) => Object.freeze({ phase, workspaceId: reservation.workspaceId })));
  const planSha256 = createHash("sha256").update(inputSha256).update("\n").update(baseRegistryRaw).digest("hex");
  const expected = parseFleetRegistryV2(Buffer.from(claim.bytes).toString("utf8"));
  expected.revision++;
  expected.recoveryRequiredJobId = null;
  expected.workspaces[reservation.slug]!.activeJobId = null;
  expected.workspaces[reservation.slug]!.status = "retained";

  const observe = (journalRaw: string, prior: RetentionProgress | null) => {
    const record = parseFleetJournalRecord(journalRaw);
    if (record.command.operationId !== command.operationId || record.inputSha256 !== inputSha256) {
      throw new Error("Fleet retention journal does not match the plan");
    }
    if (prior !== null) {
      const previous = issuedProgress.get(prior);
      if (previous?.planSha256 !== planSha256) throw new Error("Fleet retention progress does not match the plan");
      const { status, errorCode } = previous;
      const sameState = record.status === status && record.errorCode === errorCode;
      const advances = status === "queued" || status === "running" && record.status !== "queued";
      if (record.checkpoints.length < prior.checkpoints || checkpointDigest(record.checkpoints.slice(0, prior.checkpoints)) !== prior.checkpointSha256
        || (!sameState && !advances) || (!advances && record.checkpoints.length !== prior.checkpoints)) {
        throw new Error("Fleet retention journal lost or rewrote observed progress");
      }
    }
    const decision = nextDecision(steps, record);
    const progress = Object.freeze({ checkpoints: record.checkpoints.length, checkpointSha256: checkpointDigest(record.checkpoints) });
    issuedProgress.set(progress, { planSha256, status: record.status, errorCode: record.errorCode });
    return { decision, progress };
  };

  const assertCompleted = (registryRaw: string, progress: RetentionProgress) => {
    const previous = issuedProgress.get(progress);
    if (previous?.planSha256 !== planSha256 || previous.status !== "succeeded") throw new Error("Fleet retention is not completed");
    let completed;
    try { completed = parseFleetRegistryV2(registryRaw); }
    catch { throw new Error("Fleet retention registry does not match the completed plan"); }
    if (!isDeepStrictEqual(completed, expected)) throw new Error("Fleet retention registry does not match the completed plan");
  };
  return Object.freeze({ reservation, steps, observe, assertCompleted });
}
