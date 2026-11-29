import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { FleetRegistryRelease } from "./fleet-registry.ts";
import { planFleetReleaseSelection } from "./fleet-release-selection.ts";
import { reconcileFleetRestart, type FleetRestartInput } from "./fleet-restart.ts";

const bootId = "90df6f7d-771a-4674-a763-a34e67111be5";
const oldInvocation = "6d82384190a141ad824c8fca2f733f96";
const newInvocation = "d2218b6eec244babbaeeb02246bdbe9a";
const unit = "openmausbot@alpha.service";
const cgroup = `/system.slice/system-openmausbot.slice/${unit}`;
const workspace = { slug: "alpha", uid: 18101, port: 18979 };
function release(version: string, digit: string): FleetRegistryRelease {
  return {
    version, architecture: "arm64", sha256: digit.repeat(64), sourceCommit: digit.repeat(40), buildId: `momo-${version}`,
    url: `https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v${version}/momobot-${version}-linux-arm64.tar.gz`,
    bytes: 32, dataSchema: 1, readableSchemas: [1],
  };
}
const previous = release("0.1.173", "a"), selected = release("0.1.174", "b");
const selection = planFleetReleaseSelection({ slug: workspace.slug, architecture: "arm64", previousRelease: previous, selectedRelease: selected });
const root = `/opt/momo/releases/${selected.version}-${selected.sha256}`;
const node = `${root}/runtime/node`;
const freshUnit: FleetRestartInput["beforeProbe"] = {
  bootId, unit, cgroup, invocationId: newInvocation, mainPid: 1228, startedAtUs: 275426254,
  activeState: "active", configuredNode: node, reloadRequired: false, jobs: [],
};
const listener: NonNullable<FleetRestartInput["listener"]> = {
  cgroup, invocationId: newInvocation, mainPid: 1228, serverPid: 1237, uid: workspace.uid,
  address: "127.0.0.1", port: workspace.port, inode: 9160,
  nodeExecutable: node, serverScript: `${root}/payload/node_modules/momobot/dist-server/index.js`,
  probeNamespace: 4026532366, listenerNamespace: 4026532366, identityStable: true,
};
const preRestart = { bootId, invocationId: oldInvocation, mainPid: 1002, startedAtUs: 271455044 };
const initial = {
  workspace, architecture: "arm64", previousRelease: previous, selectedRelease: selected,
  intent: { ...preRestart, unit, dropInSha256: createHash("sha256").update(selection.selectedContent).digest("hex") },
  dropIn: Buffer.from(selection.selectedContent), beforeProbe: freshUnit, afterProbe: { ...freshUnit }, listener,
} satisfies FleetRestartInput;

function both(changes: Partial<FleetRestartInput["beforeProbe"]>) {
  return { ...initial, beforeProbe: { ...freshUnit, ...changes }, afterProbe: { ...freshUnit, ...changes } };
}
const operator = { kind: "operator_required" };
const observe = { kind: "observe_again" };

describe("Fleet restart observation", () => {
  it("advances the same-boot, stable new invocation and its exact listener to health", () => {
    expect(reconcileFleetRestart(initial)).toEqual({ kind: "verify_health", invocationId: newInvocation, serverPid: 1237, listenerInode: 9160 });
  });

  it("waits for an already accepted restart without offering a second restart", () => {
    const pending = both({ ...preRestart, activeState: "deactivating", jobs: [{ id: 978, unit, kind: "restart" }] });
    expect(reconcileFleetRestart({ ...pending, listener: null })).toEqual(observe);
  });

  it("allows bounded observation after systemd started the target but before a listener appears", () => {
    expect(reconcileFleetRestart({ ...initial, listener: null })).toEqual(observe);
  });

  it("binds the restart intent to the exact unit and selected drop-in", () => {
    expect(reconcileFleetRestart({ ...initial, intent: { ...initial.intent, unit: "openmausbot@beta.service" } })).toEqual(operator);
    expect(reconcileFleetRestart({ ...initial, intent: { ...initial.intent, dropInSha256: "c".repeat(64) } })).toEqual(operator);
  });

  it("cannot infer safe reissue from an old running invocation or a stopped unit", () => {
    expect(reconcileFleetRestart({ ...both(preRestart), listener: null })).toEqual(operator);
    expect(reconcileFleetRestart({ ...both({ activeState: "inactive", invocationId: null, mainPid: 0, startedAtUs: 0 }), listener: null })).toEqual(operator);
  });

  it("fences a new boot and a regressed start time or reused process ID", () => {
    expect(reconcileFleetRestart(both({ bootId: "d682804b-915c-41c6-baa4-835992892bb0" }))).toEqual(operator);
    expect(reconcileFleetRestart(both({ startedAtUs: initial.intent.startedAtUs }))).toEqual(operator);
    expect(reconcileFleetRestart(both({ mainPid: initial.intent.mainPid }))).toEqual(operator);
  });

  it("does not accept a stale manager after the exact drop-in was installed", () => {
    expect(reconcileFleetRestart(both({ reloadRequired: true }))).toEqual(operator);
    expect(reconcileFleetRestart(both({ configuredNode: node.replace(selected.version, previous.version) }))).toEqual(operator);
    expect(reconcileFleetRestart({ ...initial, dropIn: Buffer.from(selection.previousContent) })).toEqual(operator);
    expect(reconcileFleetRestart({ ...initial, dropIn: null })).toEqual(operator);
  });

  it("does not follow a different unit, job kind, or ambiguous job", () => {
    const job = { id: 978, unit, kind: "restart" };
    expect(reconcileFleetRestart(both({ unit: "openmausbot@beta.service" }))).toEqual(operator);
    expect(reconcileFleetRestart(both({ jobs: [{ ...job, unit: "openmausbot@beta.service" }] }))).toEqual(operator);
    expect(reconcileFleetRestart(both({ jobs: [{ ...job, kind: "stop" }] }))).toEqual(operator);
    expect(reconcileFleetRestart(both({ jobs: [job, { ...job, id: 979 }] }))).toEqual(operator);
  });

  it("refuses a manager invocation or job that changed while the listener was being read", () => {
    expect(reconcileFleetRestart({ ...initial, afterProbe: { ...freshUnit, invocationId: "b".repeat(32) } })).toEqual(operator);
    expect(reconcileFleetRestart({ ...initial, afterProbe: { ...freshUnit, jobs: [{ id: 978, unit, kind: "restart" }] } })).toEqual(operator);
  });

  it.each<Partial<typeof listener>>([
    { invocationId: oldInvocation }, { mainPid: 1 }, { serverPid: freshUnit.mainPid }, { cgroup: `${cgroup}/sibling` }, { uid: 18102 }, { port: 18989 },
    { address: "0.0.0.0" }, { inode: 0 }, { probeNamespace: 4026532378 }, { identityStable: false },
    { nodeExecutable: `${node} (deleted)` }, { serverScript: "/tmp/wrong-runtime/index.js" },
  ])("rejects conflicting listener evidence %j", (changes) => {
    expect(reconcileFleetRestart({ ...initial, listener: { ...listener, ...changes } })).toEqual(operator);
  });
});
