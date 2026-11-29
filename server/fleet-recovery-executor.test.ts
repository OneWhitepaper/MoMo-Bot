import { expect, it, vi } from "vitest";
import { openFleetRecoveryExecutor } from "./fleet-recovery-executor.ts";

import { heldRecoveryFixture } from "./testing/fleet-held-recovery-fixture.ts";

const fixture = vi.hoisted(() => ({ open: vi.fn(), platform: vi.fn(), configuration: vi.fn(), request: vi.fn(), release: vi.fn(), reconcile:vi.fn(), verify:vi.fn(), apply:vi.fn(), measure:vi.fn() }));
vi.mock("./fleet-systemd/existing-worker-session.ts", () => ({ openFleetSystemdRecoveryWorkerSession: fixture.open }));
vi.mock("./fleet-provision-platform.ts", () => ({ openFleetProvisionPlatform: fixture.platform }));
vi.mock("./fleet-provision-assets.ts", async original => ({ ...await original<typeof import("./fleet-provision-assets.ts")>(), readFleetProvisionPlatformConfiguration: fixture.configuration, verifyFleetProvisionRelease:fixture.release }));

it("retains the recovery owner after a logical exchange fails until the local transport has joined", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  vi.spyOn(process, "geteuid").mockReturnValue(0); vi.spyOn(process, "getegid").mockReturnValue(0);
  try {
    const close = vi.fn(), check = vi.fn(), adoptPending = vi.fn(async (authorize: () => void) => {
      authorize(); return { source: { operationId: "source", claimId: "claim" }, pending: { measure: () => ({}) } };
    });
    fixture.open.mockReturnValue({ adoptPending, close, check }); fixture.configuration.mockResolvedValue({});
    let finish!: () => void;
    const drain = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    fixture.platform.mockReturnValue({ client: { claim: vi.fn().mockRejectedValue(new Error("exchange deadline")) }, close: drain });
    const executor = openFleetRecoveryExecutor(); await expect(executor.recoverRequested()).rejects.toThrow("exchange deadline");
    const joined = executor.close(); expect(executor.close()).toBe(joined);
    await vi.waitFor(() => expect(drain).toHaveBeenCalledTimes(1)); expect(close).not.toHaveBeenCalled();
    expect(() => adoptPending.mock.calls[0]![0]()).toThrow();
    finish(); await joined; expect(close).toHaveBeenCalledTimes(1);
  } finally { Object.defineProperty(process, "platform", descriptor); vi.restoreAllMocks(); }
});

vi.mock("./fleet-recovery-request.ts", () => ({ readFleetRecoveryRequest:fixture.request }));
vi.mock("./fleet-recovery-private-assets.ts", () => ({ reconcileFleetRecoveryPrivateAssets:fixture.reconcile, verifyFleetRecoveryPrivateAssets:fixture.verify }));
vi.mock("./fleet-startup-fence.ts", () => ({ applyAndMeasureFleetStartupFence:fixture.apply, measureExistingFleetStartupFence:fixture.measure }));

it.each(["fresh", "confirmed private", "interrupted", "confirmed fence", "unknown", "invalid assets", "site drift", "missing rules", "expiry", "revoked while draining"])("coordinates the held executor: %s", async scenario => {
  const f = heldRecoveryFixture(), order: string[] = [], raw = JSON.stringify({workspaces:{alpha:f.reservation,beta:{status:"retained"}}});
  const until = {value: Date.now()}, rawClose = vi.fn(), count = scenario === "fresh" ? 0 : ["interrupted","missing rules"].includes(scenario) ? 3 : ["confirmed fence","unknown"].includes(scenario) ? 4 : 2;
  let admitted = true, imageCurrent = true;
  const prefix = Array.from({length:count}, (_,i) => ({phase:i < 2 ? "provision_private_assets" : "startup_fence",outcome:i % 2 === 0 ? "started" : i === 3 && scenario === "unknown" ? "unknown" : "confirmed"}));
  vi.spyOn(process,"platform","get").mockReturnValue("linux"); vi.spyOn(process,"geteuid").mockReturnValue(0); vi.spyOn(process,"getegid").mockReturnValue(0);
  vi.spyOn(Date,"now").mockImplementation(() => until.value);
  const registry = vi.fn((id: string) => {expect(id).toBe(f.command.operationId); if (!imageCurrent) throw Error("store changed"); return raw;});
  try {
    fixture.open.mockReturnValue({ close:rawClose, check:() => { if (!admitted) throw Error("owner revoked"); }, adoptPending:async () => ({source:f.source, pending:{
      measure:() => ({input:f.observation.input, observationSha256:f.observation.digest}), claimRecover:() => ({record:{status:scenario === "unknown" ? "recovering" : "running",checkpoints:prefix}}),
      sourceReservation:() => f.reservation, readRecoveryRegistry:registry, checkpointRecover: (_id: string,c:{sequence:number;phase:string;outcome:string}) => { order.push(`${c.sequence}:${c.phase}:${c.outcome}`); },
    }}) });
    fixture.platform.mockReturnValue({client:{claim:async (id:string) => id === f.source.claimId ? {status:"reconciliation_required",jobId:f.source.operationId} : f.grant,
      observePendingProvision:async () => f.accepted, deliverRecoverySeed:async () => f.seed},close:async () => {order.push("transport close");}});
    fixture.configuration.mockResolvedValue({platformOrigin:f.platformOrigin}); fixture.request.mockResolvedValue(f.request);
    fixture.release.mockImplementation(async () => {order.push("release");}); fixture.reconcile.mockImplementation(async () => {order.push("reconcile");});
    fixture.verify.mockImplementation(async ({check}) => {check(); order.push("verify"); if (scenario === "invalid assets" || (scenario === "site drift" && order.includes("apply"))) throw Error("site changed");});
    let closePipes!: () => void, during!: () => void;
    const inside = new Promise<void>(r => {during=r;});
    for (const [name, helper] of [["apply",fixture.apply],["measure",fixture.measure]] as const) helper.mockImplementation(async (registry:string, _signal:AbortSignal, check:() => void) => {
      expect(registry).toBe(raw); check(); order.push(name);
      if (scenario === "missing rules") throw Error("absent");
      if (scenario === "expiry") until.value = Date.parse(f.seed.expiresAt);
      if (scenario === "revoked while draining") {imageCurrent=false; expect(check).toThrow("store changed"); during(); await new Promise<void>(r => {closePipes=r;});}
      check();
    });
    const executor = openFleetRecoveryExecutor(), result = executor.recoverRequested();
    if (scenario === "revoked while draining") {
      await Promise.race([inside,result.then(() => {throw Error("worker returned before helper drain");})]); const failed = expect(result).rejects.toThrow(); const closing = executor.close(); await Promise.resolve();
      expect(rawClose).not.toHaveBeenCalled(); expect(order).not.toContain("transport close"); closePipes(); await failed; await closing;
      expect(order).toEqual(["release","verify","release","3:startup_fence:started","apply","transport close"]); expect(rawClose).toHaveBeenCalledOnce(); return;
    }
    if (["unknown","invalid assets","site drift","missing rules","expiry"].includes(scenario)) await expect(result).rejects.toThrow();
    else expect(await result).toEqual({status:"prepared",unitAssets:"staged",activationAllowed:false,operationId:f.command.operationId,workspaceId:f.reservation.workspaceId});
    const setup = scenario === "fresh" ? ["1:provision_private_assets:started","reconcile","2:provision_private_assets:confirmed"] : [];
    const suffix = scenario === "unknown" ? [] : scenario === "invalid assets" ? ["verify"] : scenario === "confirmed fence" ? ["verify","measure","verify"] :
      ["verify", ...(count < 3 ? ["3:startup_fence:started","apply"] : ["measure"]), ...(["missing rules","expiry"].includes(scenario) ? [] : ["verify"]),
        ...(scenario === "expiry" ? [] : [`4:startup_fence:${["missing rules","site drift"].includes(scenario) ? "unknown" : "confirmed"}`])];
    const verified = suffix.flatMap((event, index) => event === "verify" && !(scenario === "invalid assets" || (scenario === "site drift" && index > 0)) ? [event,"release"] : [event]);
    expect(order).toEqual(["release",...setup,...verified]); admitted=false; await executor.close(); expect(rawClose).toHaveBeenCalledOnce();
  } finally { vi.restoreAllMocks(); }
});

it("pins both new operational imports in the parent and worker installation graph", async () => {
  const {systemdGraph} = await import("./fleet-systemd/authority.ts");
  for (const path of ["server/fleet-recovery-executor.ts","server/fleet-recovery-private-assets.ts","server/fleet-startup-fence.ts","server/fleet-fence.ts"]) {
    expect(systemdGraph.filter(name => name === path)).toEqual([path]);
  }
});
