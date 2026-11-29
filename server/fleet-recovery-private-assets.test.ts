import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as privateAssets from "./fleet-recovery-private-assets.ts";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn }));

it("does not inspect partial inputs or start an OS effect after cancellation", async () => {
  const signal = AbortSignal.abort(new Error("fixture cancelled"));
  const input = { signal, check() { throw new Error("held owner released"); } };
  await expect(privateAssets.reconcileFleetRecoveryPrivateAssets(input as unknown as Parameters<typeof privateAssets.reconcileFleetRecoveryPrivateAssets>[0])).rejects.toThrow("fixture cancelled");
});

const absent = "org.freedesktop.systemd1.NoSuchUnit\n";
it.each([
  { label: "the manager's exact missing-unit error", output: absent, code: 0, eligible: true },
  { label: "a loaded unit", output: "", code: 0, eligible: false },
  { label: "a different D-Bus error", output: "org.freedesktop.DBus.Error.AccessDenied\n", code: 0, eligible: false },
  { label: "an error message mentioning NoSuchUnit", output: "denied: org.freedesktop.systemd1.NoSuchUnit\n", code: 0, eligible: false },
  { label: "a failed transport even with an absence marker", output: absent, code: 1, eligible: false },
])("checks an existing unit name: $label", async ({ output, code, eligible }) => {
  spawn.mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    queueMicrotask(() => { child.stdout.end(output); child.emit("close", code); });
    return child;
  });
  const result = privateAssets.requireFleetRecoveryUnitUnloaded("team-blue", new AbortController().signal, () => {});
  if (eligible) await expect(result).resolves.toBeUndefined();
  else await expect(result).rejects.toMatchObject({ code: "operator_required" });
});

describe("the private command lifetime", () => {
  const refused = expect.objectContaining({ code: "operator_required" });
  function start(withPid = true, withPipe = true) {
    const controller = new AbortController(), lease = { current: true }, reason = new Error("fixture lease lost");
    const child = Object.assign(new EventEmitter(), { pid: withPid ? 95275 : undefined, stdout: withPipe ? new PassThrough() : undefined, kill: vi.fn(() => true) });
    spawn.mockReturnValueOnce(child);
    const settled = vi.fn();
    const task = privateAssets.requireFleetRecoveryUnitUnloaded("team-blue", controller.signal, () => { if (!lease.current) throw reason; }).then(settled, settled);
    return { child, controller, lease, reason, settled, task };
  }
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(process, "kill").mockImplementation(() => true); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each(["abort", "authority loss", "timeout"])("stops a live child once on %s and joins it before rejecting", async cause => {
    const { child, controller, lease, reason, settled, task } = start();
    if (cause === "abort") controller.abort(reason);
    if (cause === "authority loss") lease.current = false;
    await vi.advanceTimersByTimeAsync(12000);
    expect(process.kill).not.toHaveBeenCalled(); expect(child.kill.mock.calls).toEqual([["SIGKILL"]]);
    child.emit("exit", null, "SIGKILL"); expect(settled).not.toHaveBeenCalled();
    child.emit("close", null, "SIGKILL"); await task;
    expect(settled).toHaveBeenCalledWith(cause === "timeout" ? refused : reason);
    expect(vi.getTimerCount()).toBe(0); expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it.each(["abort", "authority loss", "timeout"])("holds an exited child's open pipe without signaling on %s", async cause => {
    const { child, controller, lease, reason, settled, task } = start();
    child.stdout!.end(absent); child.emit("exit", 0, null);
    if (cause === "abort") controller.abort(reason);
    if (cause === "authority loss") lease.current = false;
    await vi.advanceTimersByTimeAsync(12000);
    expect(process.kill).not.toHaveBeenCalled(); expect(child.kill).not.toHaveBeenCalled(); expect(settled).not.toHaveBeenCalled();
    child.emit("close", 0, null); await task;
    expect(settled).toHaveBeenCalledWith(cause === "timeout" ? refused : reason);
    expect(vi.getTimerCount()).toBe(0); expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it.each([false, true])("joins a stdout read error when the direct child has already exited: %s", async exited => {
    const { child, controller, settled, task } = start();
    if (exited) child.emit("exit", 0, null);
    child.stdout!.emit("error", Object.assign(new Error("stdout read failed"), { code: "EIO" }));
    await vi.advanceTimersByTimeAsync(12000);
    expect(process.kill).not.toHaveBeenCalled(); expect(child.kill.mock.calls).toEqual(exited ? [] : [["SIGKILL"]]); expect(settled).not.toHaveBeenCalled();
    if (!exited) child.emit("exit", null, "SIGKILL");
    child.emit("close", exited ? 0 : null, exited ? null : "SIGKILL"); await task;
    expect(settled).toHaveBeenCalledWith(refused); expect(vi.getTimerCount()).toBe(0); expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("joins a failed EMFILE spawn without a PID or pipe, then releases all registrations", async () => {
    const { child, controller, settled, task } = start(false, false);
    child.emit("error", Object.assign(new Error("spawn EMFILE"), { code: "EMFILE" }));
    await vi.advanceTimersByTimeAsync(12000);
    expect(settled).not.toHaveBeenCalled(); expect(process.kill).not.toHaveBeenCalled(); expect(child.kill).not.toHaveBeenCalled();
    child.emit("close", -24, null); await task;
    expect(settled).toHaveBeenCalledWith(refused); expect(vi.getTimerCount()).toBe(0); expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("stops and joins a child whose required output pipe is missing after spawn", async () => {
    const { child, controller, settled, task } = start(true, false);
    await vi.advanceTimersByTimeAsync(12000);
    expect(process.kill).not.toHaveBeenCalled(); expect(child.kill.mock.calls).toEqual([["SIGKILL"]]); expect(settled).not.toHaveBeenCalled();
    child.emit("exit", null, "SIGKILL"); child.emit("close", null, "SIGKILL"); await task;
    expect(settled).toHaveBeenCalledWith(refused); expect(vi.getTimerCount()).toBe(0); expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });
});
