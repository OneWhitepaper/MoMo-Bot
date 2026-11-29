import { createHash } from "node:crypto";
import type { FleetCheckpoint, FleetJournalErrorCode, FleetJournalRecord } from "./fleet-journal-record.ts";

const workspacePhases = ["select_release", "restart", "health", "confirm_release"] as const;
export type FleetReleaseStep = Readonly<{ phase: "verify_release"; workspaceId: null }
  | { phase: typeof workspacePhases[number] | "verify_previous_release" | "reconcile_source_selected" | "reconcile_source_previous"; workspaceId: string }>;
export type FleetReleaseDecision = { kind: "queued" | "cancelled" | "ready_to_finalize" } | { kind: "complete" }
  | { kind: "next" | "observe"; step: FleetReleaseStep }
  | { kind: "blocked"; errorCode: FleetJournalErrorCode; step: FleetReleaseStep | null };
export type FleetReleaseProgress = Readonly<{ checkpoints: number; checkpointSha256: string }>;

type SequenceIdentity = { action: "upgrade" | "rollback"; planSha256: string; operationId: string; inputSha256: string };
const issuedProgress = new WeakMap<FleetReleaseProgress, { planSha256: string; status: FleetJournalRecord["status"]; errorCode: FleetJournalErrorCode | null }>();

export function workspaceReleaseSteps(workspaceId: string): FleetReleaseStep[] {
  return workspacePhases.map((phase) => Object.freeze({ phase, workspaceId }));
}

function checkpointDigest(checkpoints: FleetCheckpoint[]): string {
  return createHash("sha256").update(JSON.stringify(checkpoints)).digest("hex");
}

function nextDecision(steps: readonly FleetReleaseStep[], record: FleetJournalRecord, action: SequenceIdentity["action"]): FleetReleaseDecision {
  const inconsistent = (): never => { throw new Error(`Fleet ${action} history is inconsistent with the plan`); };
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
  if (!record.errorCode) return inconsistent();
  return { kind: "blocked", step, errorCode: record.errorCode };
}

export function observeFleetReleaseSequence(steps: readonly FleetReleaseStep[], record: FleetJournalRecord, identity: SequenceIdentity, prior: FleetReleaseProgress | null) {
  const { action, planSha256, operationId, inputSha256 } = identity;
  if (record.command.operationId !== operationId || record.inputSha256 !== inputSha256) {
    throw new Error(`Fleet ${action} journal does not match the plan`);
  }
  if (prior !== null) {
    const previous = issuedProgress.get(prior);
    if (previous?.planSha256 !== planSha256) throw new Error(`Fleet ${action} progress does not match the plan`);
    const { status, errorCode } = previous;
    const sameState = record.status === status && record.errorCode === errorCode;
    const advances = status === "queued" || status === "running" && record.status !== "queued";
    if (record.checkpoints.length < prior.checkpoints || checkpointDigest(record.checkpoints.slice(0, prior.checkpoints)) !== prior.checkpointSha256
      || (!sameState && !advances) || (!advances && record.checkpoints.length !== prior.checkpoints)) {
      throw new Error(`Fleet ${action} journal lost or rewrote observed progress`);
    }
  }
  const decision = nextDecision(steps, record, action);
  const progress = Object.freeze({ checkpoints: record.checkpoints.length, checkpointSha256: checkpointDigest(record.checkpoints) });
  issuedProgress.set(progress, { planSha256, status: record.status, errorCode: record.errorCode });
  return { decision, progress };
}
