import { createHash } from "node:crypto";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { parseFleetJournalRecord } from "./fleet-journal-record.ts";
import { parseFleetRegistryV2, type FleetRegistryRelease } from "./fleet-registry.ts";
import { pinFleetRelease, type PinnedFleetRelease } from "./fleet-release.ts";
import { planFleetReleaseSelection, type FleetReleaseSelection } from "./fleet-release-selection.ts";
import { observeFleetReleaseSequence, workspaceReleaseSteps, type FleetReleaseProgress, type FleetReleaseStep } from "./fleet-release-sequence.ts";

type UpgradeTarget = Readonly<{ workspaceId: string; slug: string; port: number; previousRelease: PinnedFleetRelease; selection: FleetReleaseSelection }>;

/** Describes the observed sequence. Host operations require a durable publication claim and effect reconciliation. */
export function planFleetUpgrade(registryRaw: string, input: unknown, architecture: FleetRegistryRelease["architecture"]) {
  const { command, inputSha256 } = createFleetCommandIdentity(input);
  if (command.action !== "upgrade") throw new Error("Fleet upgrade requires an upgrade command");
  const release = pinFleetRelease(command.release, architecture);
  const registry = parseFleetRegistryV2(registryRaw);
  const rows = Object.values(registry.workspaces);
  if (registry.hostId !== command.hostId || registry.generation !== command.generation || registry.revision !== command.expectedRevision
    || registry.recoveryRequiredJobId !== null || rows.some((row) => row.activeJobId !== null)) {
    throw new Error("Fleet upgrade registry is stale, foreign or busy");
  }
  const byId = new Map(rows.map((row) => [row.reservation.workspaceId, row]));
  const targets = Object.freeze(command.workspaceIds.map((workspaceId): UpgradeTarget => {
    const workspace = byId.get(workspaceId);
    if (workspace?.status !== "running" || !workspace.currentRelease) {
      throw new Error("Fleet upgrade target is not a running workspace with a known release");
    }
    const previousRelease = pinFleetRelease(workspace.currentRelease, architecture);
    if (!release.readableSchemas.includes(previousRelease.dataSchema)) {
      throw new Error("Fleet upgrade cannot read a target's declared data schema");
    }
    const selection = planFleetReleaseSelection({ slug: workspace.slug, architecture, previousRelease, selectedRelease: release });
    return Object.freeze({ workspaceId, slug: workspace.slug, port: workspace.port, previousRelease, selection });
  }));
  const steps: FleetReleaseStep[] = [Object.freeze({ phase: "verify_release", workspaceId: null }), ...targets.flatMap(({ workspaceId }) => workspaceReleaseSteps(workspaceId))];
  const planSha256 = createHash("sha256").update(inputSha256).update("\n").update(registryRaw).digest("hex");
  const identity = { action: "upgrade" as const, operationId: command.operationId, inputSha256, planSha256 };
  const observe = (journalRaw: string, prior: FleetReleaseProgress | null) => observeFleetReleaseSequence(steps, parseFleetJournalRecord(journalRaw), identity, prior);
  return Object.freeze({ release, targets, observe });
}
