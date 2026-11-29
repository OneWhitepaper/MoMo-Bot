import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { serializeFleetJournalRecord } from "./fleet-journal-record.ts";
import { parseFleetPublication } from "./fleet-publication.ts";
import { parseFleetRegistryV2, type FleetRegistryRelease, type FleetRegistryV2 } from "./fleet-registry.ts";
import { pinFleetRelease, type PinnedFleetRelease } from "./fleet-release.ts";
import { planFleetReleaseSelection } from "./fleet-release-selection.ts";
import { observeFleetReleaseSequence, workspaceReleaseSteps, type FleetReleaseDecision, type FleetReleaseProgress, type FleetReleaseStep } from "./fleet-release-sequence.ts";
import { planFleetUpgrade } from "./fleet-upgrade.ts";

interface RollbackInput {
  input: unknown;
  architecture: FleetRegistryRelease["architecture"];
  sourcePublication: Uint8Array;
  sourceRegistryRaw: string;
  registryRaw: string;
  sourceSelection?: { workspaceId: string; bytes: Uint8Array | null };
  rollbackHistory?: Uint8Array;
}

interface PreviousReleaseInspection {
  workspaceId: string;
  verifiedInstalledRelease: unknown;
  dataSchema: number | null;
  dropInBytes: Uint8Array | null;
}

type RollbackDecision = Exclude<FleetReleaseDecision, { kind: "complete" }> | { kind: "inspect_previous"; step: FleetReleaseStep }
  | { kind: "observe_finalization" } | { kind: "recorded_complete" };
type Envelope = ReturnType<typeof parseFleetPublication>;
type Publication = Envelope["publication"];
type ReconciliationPhase = "reconcile_source_selected" | "reconcile_source_previous";
const publicationPhases = ["prepared", "claimed", "finalizing", "committed"] as const;
const observedPublications = new WeakMap<FleetReleaseProgress, Pick<Publication, "phase" | "final">>();

const sha = (raw: string | Uint8Array) => createHash("sha256").update(raw).digest("hex");
const rowsById = (registry: FleetRegistryV2) => new Map(Object.values(registry.workspaces).map((row) => [row.reservation.workspaceId, row]));
const sameOrder = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((id, i) => id === b[i]);

function assertPublicationProgress(child: Publication, before: Pick<Publication, "phase" | "final">) {
  if (publicationPhases.indexOf(child.phase) < publicationPhases.indexOf(before.phase) || (before.final && !isDeepStrictEqual(child.final, before.final))) {
    throw new Error("Fleet rollback publication lost or rewrote observed progress");
  }
}

function readReconciliation(record: Envelope["record"] | undefined, workspaceId: string): { phase: ReconciliationPhase; confirmed: boolean } | null {
  const first = record?.checkpoints[0];
  if (!first) return null;
  if (first.workspaceId !== workspaceId || (first.phase !== "reconcile_source_selected" && first.phase !== "reconcile_source_previous")) {
    throw new Error("Fleet rollback journal does not start with source selection reconciliation");
  }
  return { phase: first.phase, confirmed: record?.checkpoints[1]?.outcome === "confirmed" };
}

function sameRelease(a: FleetRegistryRelease | PinnedFleetRelease | null, b: FleetRegistryRelease | PinnedFleetRelease | null): boolean {
  return isDeepStrictEqual(a, b);
}

function requirePreviousRelease(step: FleetReleaseStep, target: { release: PinnedFleetRelease; selection: ReturnType<typeof planFleetReleaseSelection> }, inspection: PreviousReleaseInspection | null): RollbackDecision | null {
  if (!inspection || inspection.workspaceId !== step.workspaceId) return { kind: "inspect_previous", step };
  try {
    if (!sameRelease(pinFleetRelease(inspection.verifiedInstalledRelease, target.release.architecture), target.release)) {
      return { kind: "blocked", step, errorCode: "artifact_invalid" };
    }
  } catch {
    return { kind: "blocked", step, errorCode: "artifact_invalid" };
  }
  const { dataSchema } = inspection;
  if (dataSchema === null || !Number.isSafeInteger(dataSchema) || dataSchema < 1) return { kind: "blocked", step, errorCode: "operator_required" };
  if (!target.release.readableSchemas.includes(dataSchema)) return { kind: "blocked", step, errorCode: "backup_restore_required" };
  const requiredSelection = step.phase === "restart" ? "selected" : "previous";
  if (target.selection.observe(inspection.dropInBytes) !== requiredSelection) return { kind: "blocked", step, errorCode: "identity_conflict" };
  return null;
}

/** Describes rollback from snapshots read under the host's durable fence. Observations do not authorize systemd effects. */
export function planFleetRollback({ input, architecture, sourcePublication, sourceRegistryRaw, registryRaw, sourceSelection, rollbackHistory }: RollbackInput) {
  const { command, inputSha256 } = createFleetCommandIdentity(input);
  if (command.action !== "rollback") throw new Error("Fleet rollback requires a rollback command");
  const { record: source, publication } = parseFleetPublication(sourcePublication);
  const sourceStorageSha256 = sha(sourcePublication);
  const from = source.command;
  if (from.action !== "upgrade" || from.operationId !== command.sourceOperationId || from.hostId !== command.hostId || from.generation !== command.generation
    || !sameOrder(from.workspaceIds, command.workspaceIds) || publication.base.sha256 !== sha(sourceRegistryRaw)) {
    throw new Error("Fleet rollback source does not match the command or its original registry");
  }
  const vertex = publication.phase === "claimed" && source.status === "recovering" ? publication.claim
    : publication.phase === "committed" && publication.outcome === "blocked" ? publication.final : null;
  const registry = parseFleetRegistryV2(registryRaw);
  const scope = new Set(from.workspaceIds);
  if (!vertex || vertex.revision !== command.expectedRevision || vertex.sha256 !== sha(registryRaw)
    || registry.hostId !== command.hostId || registry.generation !== command.generation || registry.revision !== vertex.revision
    || registry.recoveryRequiredJobId !== from.operationId
    || Object.values(registry.workspaces).some((row) => row.activeJobId !== (scope.has(row.reservation.workspaceId) ? from.operationId : null))) {
    throw new Error("Fleet rollback registry is not the source's blocked state");
  }
  const upgrade = planFleetUpgrade(sourceRegistryRaw, from, architecture);
  upgrade.observe(serializeFleetJournalRecord(source), null);
  const original = rowsById(parseFleetRegistryV2(sourceRegistryRaw)), current = rowsById(registry);
  for (const { workspaceId } of upgrade.targets) {
    const before = original.get(workspaceId)!, now = current.get(workspaceId);
    if (!now || !isDeepStrictEqual(now.reservation, before.reservation) || now.host !== before.host || (now.status !== "running" && now.status !== "error")) {
      throw new Error("Fleet rollback workspace identity no longer matches the source");
    }
  }
  const confirmedSelections = new Set<string>();
  const confirmedReleases = new Set<string>();
  for (const { workspaceId, phase, outcome } of source.checkpoints) {
    if (!workspaceId || outcome !== "confirmed") continue;
    if (phase === "select_release") confirmedSelections.add(workspaceId);
    if (phase === "confirm_release") confirmedReleases.add(workspaceId);
  }
  const readChild = (bytes: Uint8Array): Envelope => {
    const envelope = parseFleetPublication(bytes);
    const { record, publication: child } = envelope;
    if (record.command.operationId !== command.operationId || record.inputSha256 !== inputSha256
      || child.source?.operationId !== from.operationId || child.source.storageSha256 !== sourceStorageSha256 || !isDeepStrictEqual(child.base, vertex)) {
      throw new Error("Fleet rollback journal does not match the command and source publication");
    }
    return envelope;
  };
  const history = rollbackHistory === undefined ? null : readChild(rollbackHistory);
  const tail = source.checkpoints.at(-1);
  let reconciliation: FleetReleaseStep | null = null;
  if (tail?.phase === "select_release" && tail.outcome !== "confirmed") {
    const target = upgrade.targets.find((row) => row.workspaceId === tail.workspaceId)!;
    const recorded = readReconciliation(history?.record, target.workspaceId);
    let phase: ReconciliationPhase;
    if (recorded?.confirmed) {
      if (sourceSelection !== undefined) throw new Error("Fleet rollback source selection is already recorded");
      phase = recorded.phase;
    } else {
      if (sourceSelection === undefined) return { kind: "reconcile_source" as const, workspaceId: target.workspaceId, selection: target.selection };
      if (sourceSelection.workspaceId !== target.workspaceId) throw new Error("Fleet rollback selection observation does not match the source checkpoint");
      const observed = target.selection.observe(sourceSelection.bytes);
      if (observed === "conflict") return { kind: "blocked" as const, errorCode: "identity_conflict" as const, workspaceId: target.workspaceId };
      phase = observed === "selected" ? "reconcile_source_selected" : "reconcile_source_previous";
      if (recorded && recorded.phase !== phase) return { kind: "blocked" as const, errorCode: "identity_conflict" as const, workspaceId: target.workspaceId };
    }
    reconciliation = Object.freeze({ phase, workspaceId: target.workspaceId });
    if (phase === "reconcile_source_selected") confirmedSelections.add(target.workspaceId);
  } else {
    if (sourceSelection !== undefined) throw new Error("Unexpected Fleet rollback selection observation");
    if (tail && (tail.outcome === "unknown" || tail.outcome === "started" || (tail.phase === "restart" && tail.outcome === "failed"))) {
      return { kind: "reconcile_source_step" as const, phase: tail.phase, workspaceId: tail.workspaceId };
    }
  }
  const targets = Object.freeze(upgrade.targets.filter(({ workspaceId, previousRelease }) => confirmedSelections.has(workspaceId) && !sameRelease(previousRelease, upgrade.release))
    .reverse().map(({ workspaceId, slug, port, previousRelease }) => Object.freeze({
      workspaceId, slug, port, release: previousRelease,
      selection: planFleetReleaseSelection({ slug, architecture, previousRelease: upgrade.release, selectedRelease: previousRelease }),
    })));
  const selectedIds = new Set(targets.map(({ workspaceId }) => workspaceId));
  for (const { workspaceId, previousRelease } of upgrade.targets) {
    const before = original.get(workspaceId)!, now = current.get(workspaceId)!;
    const preserved = sameRelease(now.currentRelease, previousRelease) && sameRelease(now.previousRelease, before.previousRelease);
    const advanced = selectedIds.has(workspaceId) && sameRelease(now.currentRelease, upgrade.release) && sameRelease(now.previousRelease, previousRelease);
    const mustBeAdvanced = publication.phase === "committed" && selectedIds.has(workspaceId) && confirmedReleases.has(workspaceId);
    if (!advanced && (!preserved || mustBeAdvanced)) throw new Error("Fleet rollback registry release does not match the source history");
  }
  if (!targets.length && !reconciliation && !history) return { kind: "nothing_changed" as const, sourceStorageSha256 };

  const byWorkspace = new Map(targets.map((row) => [row.workspaceId, row]));
  const steps: FleetReleaseStep[] = [
    ...(reconciliation ? [reconciliation] : []),
    ...targets.map(({ workspaceId }) => Object.freeze({ phase: "verify_previous_release" as const, workspaceId })),
    ...targets.flatMap(({ workspaceId }) => workspaceReleaseSteps(workspaceId)),
  ];
  const planDigest = sha(JSON.stringify([inputSha256, sourceStorageSha256, vertex.sha256, steps]));
  const observeChild = ({ record, publication: child }: Envelope, prior: FleetReleaseProgress | null) => {
    const identity = { action: "rollback" as const, operationId: command.operationId, inputSha256, planSha256: sha(planDigest + child.claim.sha256) };
    const result = observeFleetReleaseSequence(steps, record, identity, prior);
    if (prior !== null) assertPublicationProgress(child, observedPublications.get(prior)!);
    observedPublications.set(result.progress, { phase: child.phase, final: child.final });
    return result;
  };
  const anchored = history === null ? null : observeChild(history, null).progress;
  const observe = (rollbackPublication: Uint8Array, prior: FleetReleaseProgress | null, inspection: PreviousReleaseInspection | null) => {
    const envelope = readChild(rollbackPublication);
    if (prior && anchored) observeChild(envelope, anchored);
    const { decision, progress } = observeChild(envelope, prior ?? anchored);
    const child = envelope.publication;
    if (decision.kind === "complete") return { decision: { kind: child.phase === "finalizing" ? "observe_finalization" : "recorded_complete" } as const, progress };
    const result: RollbackDecision = decision;
    if (result.kind !== "next" || !result.step.workspaceId || !["verify_previous_release", "select_release", "restart"].includes(result.step.phase)) return { decision: result, progress };
    const checked = requirePreviousRelease(result.step, byWorkspace.get(result.step.workspaceId)!, inspection);
    return { decision: checked ?? result, progress };
  };
  return Object.freeze({ kind: "ready" as const, sourceStorageSha256, targets, observe });
}
