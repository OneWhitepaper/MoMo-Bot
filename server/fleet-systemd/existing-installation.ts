import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { loadFleetStoreOwnerNative } from "../fleet-store-owner-native.ts";
import { existingInstallationRecordBytes, existingInstalledRecords, existingPredecessorGone } from "./existing-authority.ts";
import { measureFleetExistingSnapshot } from "./existing-measurement.ts";
import { fleetReopenSelectorDigest, parseFleetParentAdmission, parseFleetParentRebind, readFleetReopenRequest, validateFleetReopenSelection, validateFleetParentRebindHistory } from "./reopen-records.ts";
import { systemdBoot, systemdFail, systemdHash, systemdInstaller, systemdObservation, systemdParentProcess, systemdProcess, systemdRead } from "./authority.ts";

export async function openFleetSystemdExistingInstallation() {
  if (arguments.length) systemdFail("arguments_not_supported");
  const parent = systemdParentProcess(), manager = systemdObservation("existing-parent"), request = await readFleetReopenRequest();
  if (!request) throw new Error("reopen_request_unavailable");
  if (manager.mainPid !== parent.pid) systemdFail();
  const helper = spawn(systemdInstaller, ["reopen"], { env: { LANG: "C" }, stdio: ["pipe", "pipe", "pipe", "pipe"] });
  let stopping = false, joined = false, failed = false, errorText = "", output = "", exitCode: number | null = null, exitSignal: NodeJS.Signals | null = null;
  let seal!: () => void;
  const sealed = new Promise<void>(resolve => { seal = resolve; });
  const steps = new Map<string, { resolve: () => void; reject: () => void }>();
  const lost = () => { failed = true; seal(); for (const step of steps.values()) step.reject(); steps.clear(); };
  const closed = new Promise<void>(resolve => helper.once("close", (code, signal) => {
    exitCode = code; exitSignal = signal; joined = true;
    if (!stopping) lost();
    resolve();
  }));
  helper.once("error", lost); helper.stdin!.on("error", lost);
  (helper.stdio[3] as Writable).on("error", lost);
  helper.stderr!.on("data", bytes => { errorText = (errorText + String(bytes)).slice(0, 4096); });
  helper.stdout!.on("data", bytes => {
    output += String(bytes);
    if (output.length > 4096) { lost(); return; }
    for (;;) {
      const newline = output.indexOf("\n"); if (newline < 0) break;
      const line = output.slice(0, newline); output = output.slice(newline + 1);
      try {
        const value = JSON.parse(line), step = steps.get(value.type);
        if (Object.keys(value).length !== 2 || !isDeepStrictEqual(value.manager, manager) || !step) throw new Error();
        steps.delete(value.type); step.resolve();
      } catch { lost(); }
    }
  });
  const wait = (type: string) => new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => { steps.delete(type); reject(new Error("installation_uncertain")); }, 5000);
    steps.set(type, { resolve: () => { clearTimeout(timeout); resolve(); }, reject: () => { clearTimeout(timeout); reject(new Error("installation_uncertain")); } });
  });
  const close = async () => {
    stopping = true;
    if (!joined) try { (helper.stdio[3] as Writable).end("Q"); } catch { failed = true; }
    const timeout = setTimeout(() => { failed = true; helper.kill("SIGKILL"); }, 2000);
    await closed; clearTimeout(timeout);
    if (failed || exitCode !== 0 || errorText) systemdFail("installation_uncertain");
  };
  let owner: ReturnType<ReturnType<typeof loadFleetStoreOwnerNative>["open"]> | undefined;
  try {
    await wait("locked");
    const helperPid = helper.pid ?? systemdFail(), monitor = systemdProcess(helperPid);
    const { install, installationBytes: installedBytes, installJournalBytes } = existingInstallationRecordBytes();
    const previousBytes = systemdRead("/etc/openmausbot/fleet-parent.json", false);
    const previous = parseFleetParentAdmission(previousBytes), boot = systemdBoot();
    validateFleetReopenSelection(request, previous, boot);
    if (install.installationId !== previous.installationId || previous.pinsSha256 !== systemdHash(JSON.stringify(install.pins))
      || previous.manager.invocation === manager.invocation) systemdFail();
    let priorRebind: Buffer = Buffer.alloc(0);
    try {
      priorRebind = systemdRead("/var/lib/.momo-fleet-parent-rebind.json", false);
      const prior = parseFleetParentRebind(priorRebind);
      validateFleetParentRebindHistory(previous, prior);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!priorRebind.length) validateFleetParentRebindHistory(previous, null);
    existingPredecessorGone(previous, helperPid);
    owner = loadFleetStoreOwnerNative().open(); owner.synchronize();
    const { hostId, generation, registrySha256, bootstrapSha256 } = install;
    const measurement = measureFleetExistingSnapshot(owner.snapshot(), { hostId, generation, registrySha256, bootstrapSha256 });
    const nextBytes = Buffer.from(JSON.stringify({ format: "momo.fleet.systemd-parent", version: 3, installationId: install.installationId, boot,
      pid: parent.pid, start: parent.start, pinsSha256: systemdHash(JSON.stringify(install.pins)), manager, helperPid, helperStart: monitor.start,
      previousParentSha256: systemdHash(previousBytes), selectorSha256: fleetReopenSelectorDigest(request) }) + "\n");
    const next = parseFleetParentAdmission(nextBytes);
    const record = { format: "momo.fleet.systemd-rebind", version: 1, phase: "prepared", installationId: install.installationId, boot,
      previousParent: previous, previousParentSha256: systemdHash(previousBytes), nextParent: next, nextParentSha256: systemdHash(nextBytes), measurement };
    const prepared = Buffer.from(JSON.stringify(record) + "\n"), committed = Buffer.from(JSON.stringify({ ...record, phase: "committed" }) + "\n");
    parseFleetParentRebind(prepared); parseFleetParentRebind(committed);
    if (!isDeepStrictEqual(existingInstalledRecords(), install) || !isDeepStrictEqual(systemdObservation("existing-parent"), manager)) systemdFail();
    existingPredecessorGone(previous, helperPid);
    const chunks = [installedBytes, previousBytes, installJournalBytes, prepared, committed, nextBytes, priorRebind];
    const header = Buffer.alloc(28); chunks.forEach((bytes, index) => header.writeUInt32BE(bytes.length, index * 4));
    const ready = wait("reopened"); helper.stdin!.end(Buffer.concat([header, ...chunks])); await ready;
    if (failed || !systemdRead("/etc/openmausbot/fleet-parent.json", false).equals(nextBytes)
      || !systemdRead("/var/lib/.momo-fleet-parent-rebind.json", false).equals(committed)
      || !isDeepStrictEqual(measureFleetExistingSnapshot(owner.snapshot(), { hostId, generation, registrySha256, bootstrapSha256 }), measurement)
      || !isDeepStrictEqual(existingInstalledRecords(), install) || !isDeepStrictEqual(systemdObservation("existing-parent"), manager)) systemdFail();
    owner.close(); owner = undefined;
    return Object.freeze({ sealed, close, inspect: () => Object.freeze({ manager: Object.freeze({ ...manager }), helperPid,
      sealed: failed, joined, exitCode, exitSignal, reason: errorText.trim() || null, mode: "existing", measurement, activationAllowed: false }) });
  } catch (error) {
    try { owner?.close(); } finally { failed = true; helper.kill("SIGKILL"); await closed; }
    throw error;
  }
}
