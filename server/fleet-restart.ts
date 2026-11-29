import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { FLEET_SLUG } from "./fleet.ts";
import type { FleetRegistryRelease, FleetReservation } from "./fleet-registry.ts";
import { pinFleetRelease } from "./fleet-release.ts";
import { planFleetReleaseSelection } from "./fleet-release-selection.ts";

type FleetUnitObservation = Readonly<{
  bootId: string;
  unit: string;
  cgroup: string;
  invocationId: string | null;
  mainPid: number;
  startedAtUs: number;
  activeState: string;
  configuredNode: string;
  reloadRequired: boolean;
  jobs: readonly Readonly<{ id: number; unit: string; kind: string }>[];
}>;

type FleetListenerObservation = Readonly<{
  cgroup: string;
  invocationId: string;
  mainPid: number;
  serverPid: number;
  uid: number;
  address: string;
  port: number;
  inode: number;
  probeNamespace: number;
  listenerNamespace: number;
  identityStable: boolean;
  nodeExecutable: string;
  serverScript: string;
}>;

export type FleetRestartInput = Readonly<{
  workspace: Pick<FleetReservation, "slug" | "uid" | "port">;
  architecture: FleetRegistryRelease["architecture"];
  previousRelease: unknown;
  selectedRelease: unknown;
  intent: Readonly<{ unit: string; dropInSha256: string; bootId: string; invocationId: string; mainPid: number; startedAtUs: number }>;
  dropIn: Uint8Array | null;
  beforeProbe: FleetUnitObservation;
  afterProbe: FleetUnitObservation;
  listener: FleetListenerObservation | null;
}>;

type FleetRestartDecision = Readonly<{ kind: "operator_required" | "observe_again" }
  | { kind: "verify_health"; invocationId: string; serverPid: number; listenerInode: number }>;

const bootIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const invocationPattern = /^[0-9a-f]{32}$/;
const operatorRequired = Object.freeze({ kind: "operator_required" } as const);
const observeAgain = Object.freeze({ kind: "observe_again" } as const);

function positive(value: number, max = Number.MAX_SAFE_INTEGER): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
}

function invocationId(value: string | null): value is string {
  return typeof value === "string" && invocationPattern.test(value) && value !== "0".repeat(32);
}

/** Classifies trusted, read-only host observations after a synced restart intent. It cannot authorize reissue or activation. */
export function reconcileFleetRestart(input: FleetRestartInput): FleetRestartDecision {
  try {
    const { workspace, architecture, previousRelease, selectedRelease, intent, beforeProbe, afterProbe, listener, dropIn } = input;
    const { slug, uid, port } = workspace;
    if (!FLEET_SLUG.test(slug) || !positive(uid, 4294967294) || !positive(port, 65535)) return operatorRequired;
    const unit = `openmausbot@${slug}.service`;
    const cgroup = `/system.slice/system-openmausbot.slice/${unit}`;
    const release = pinFleetRelease(selectedRelease, architecture);
    const selection = planFleetReleaseSelection({ slug, architecture, previousRelease, selectedRelease: release });
    const selectedSha256 = createHash("sha256").update(selection.selectedContent).digest("hex");
    const releaseRoot = `/opt/momo/releases/${release.version}-${release.sha256}`;
    const node = `${releaseRoot}/runtime/node`;
    if (intent.unit !== unit || intent.dropInSha256 !== selectedSha256 || selection.observe(dropIn) !== "selected"
      || !bootIdPattern.test(intent.bootId) || !invocationId(intent.invocationId)
      || !positive(intent.mainPid) || !positive(intent.startedAtUs)
      || beforeProbe.bootId !== intent.bootId || beforeProbe.unit !== unit || beforeProbe.cgroup !== cgroup
      || beforeProbe.configuredNode !== node || beforeProbe.reloadRequired !== false || !isDeepStrictEqual(beforeProbe, afterProbe)) return operatorRequired;
    const { jobs, activeState, invocationId: currentInvocation, mainPid, startedAtUs } = beforeProbe;
    if (jobs.length !== 0) {
      const job = jobs[0];
      return jobs.length === 1 && job?.unit === unit && job.kind === "restart" && positive(job.id)
        && (activeState === "active" || activeState === "activating" || activeState === "deactivating") ? observeAgain : operatorRequired;
    }
    if (!invocationId(currentInvocation) || currentInvocation === intent.invocationId || !positive(mainPid) || mainPid === intent.mainPid
      || !positive(startedAtUs) || startedAtUs <= intent.startedAtUs || activeState !== "active") return operatorRequired;
    if (listener === null) return observeAgain;
    if (listener.invocationId !== currentInvocation || listener.cgroup !== cgroup || listener.mainPid !== mainPid
      || !positive(listener.serverPid) || listener.serverPid === mainPid || listener.uid !== uid || listener.port !== port
      || listener.address !== "127.0.0.1" || !positive(listener.inode) || !positive(listener.listenerNamespace)
      || listener.probeNamespace !== listener.listenerNamespace || listener.identityStable !== true || listener.nodeExecutable !== node
      || listener.serverScript !== `${releaseRoot}/payload/node_modules/momobot/dist-server/index.js`) return operatorRequired;
    return { kind: "verify_health", invocationId: currentInvocation, serverPid: listener.serverPid, listenerInode: listener.inode };
  } catch {
    return operatorRequired;
  }
}
