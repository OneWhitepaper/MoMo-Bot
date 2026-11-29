import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseFleetRegistryV2 } from "../fleet-registry.ts";
import { parseFleetBootstrap } from "../fleet-bootstrap.ts";
import { loadFleetStoreOwnerNative } from "../fleet-store-owner-native.ts";
import { adoptFleetStoreSession, retainFleetStoreOwner } from "../fleet-store-session.ts";
import { systemdAncestry, systemdBoot, systemdFail, systemdHash, systemdInstaller, systemdObservation,
  systemdParent, systemdPins, systemdProcess, systemdRead, systemdRecord, systemdWorker } from "./authority.ts";

export function openFleetSystemdWorkerSession() {
  if (arguments.length !== 0) systemdFail("arguments_not_supported");
  let owner: ReturnType<typeof retainFleetStoreOwner> | undefined;
  let session: ReturnType<typeof adoptFleetStoreSession> | undefined;
  try {
    const pins = systemdPins(), worker = systemdProcess(process.pid);
    if (worker.executable !== process.execPath || worker.cmdline.length !== 3 || worker.cmdline[0] !== process.execPath
      || worker.cmdline[1] !== systemdWorker || worker.cmdline[2] !== "" || process.argv.length !== 2
      || !process.send || !process.connected || worker.parentPid !== process.ppid) systemdFail();
    const parent = systemdProcess(worker.parentPid);
    if (parent.parentPid !== 1 || parent.executable !== process.execPath || parent.cmdline.length !== 3
      || parent.cmdline[0] !== process.execPath || parent.cmdline[1] !== systemdParent || parent.cmdline[2] !== "") systemdFail();
    const install = systemdRecord("/etc/openmausbot/fleet-install.json"), active = systemdRecord("/etc/openmausbot/fleet-parent.json");
    const journal = systemdRecord("/var/lib/.momo-fleet-install.json"), manager = systemdObservation("worker");
    const monitor = systemdProcess(Number(active.helperPid));
    if (Object.keys(install).length !== 9 || install.format !== "momo.fleet.systemd-install" || install.version !== 1
      || !isDeepStrictEqual(install.pins, pins) || Object.keys(active).length !== 10 || active.format !== "momo.fleet.systemd-parent"
      || active.version !== 1 || active.installationId !== install.installationId || active.pid !== parent.pid || active.start !== parent.start
      || active.boot !== systemdBoot() || active.pinsSha256 !== systemdHash(JSON.stringify(pins)) || manager.mainPid !== parent.pid
      || !isDeepStrictEqual(active.manager, manager) || monitor.parentPid !== parent.pid || monitor.start !== active.helperStart
      || monitor.executable !== systemdInstaller || monitor.cmdline.length !== 2 || monitor.cmdline[0] !== systemdInstaller || monitor.cmdline[1] !== ""
      || readFileSync(`/proc/${worker.pid}/cgroup`, "utf8") !== `0::${String(manager.cgroup)}\n`
      || !isDeepStrictEqual(journal, { phase: "committed", installation: install }) || !isDeepStrictEqual(install.ancestry, systemdAncestry())
      || install.registrySha256 !== systemdHash(systemdRead("/etc/openmausbot/fleet.json", false))
      || install.bootstrapSha256 !== systemdHash(systemdRead("/var/lib/openmausbot/.fleet/bootstrap.json", false))) systemdFail();
    const registry = parseFleetRegistryV2(systemdRead("/etc/openmausbot/fleet.json", false).toString());
    const bootstrap = parseFleetBootstrap(systemdRead("/var/lib/openmausbot/.fleet/bootstrap.json", false));
    if (registry.hostId !== install.hostId || registry.generation !== install.generation || registry.revision !== 1
      || registry.recoveryRequiredJobId !== null || Object.keys(registry.workspaces).length !== 0 || registry.tombstones.length !== 0
      || bootstrap.origin.kind !== "empty" || bootstrap.phase !== "committed"
      || !Buffer.from(bootstrap.genesis).equals(systemdRead("/etc/openmausbot/fleet.json", false))) systemdFail();
    owner = retainFleetStoreOwner(loadFleetStoreOwnerNative().open());
    session = adoptFleetStoreSession(owner.borrowed);
    if (session.read("00000000-0000-4000-8000-000000000000") !== null || !process.connected
      || systemdProcess(process.pid).parentPid !== parent.pid || systemdProcess(parent.pid).start !== parent.start
      || systemdProcess(monitor.pid).start !== monitor.start || !isDeepStrictEqual(systemdObservation("worker"), manager)
      || !isDeepStrictEqual(systemdPins(), pins) || !isDeepStrictEqual(systemdRecord("/etc/openmausbot/fleet-install.json"), install)
      || !isDeepStrictEqual(systemdRecord("/etc/openmausbot/fleet-parent.json"), active)) systemdFail();
    const held = owner, activeSession = session;
    return Object.freeze({ ...activeSession, close() { activeSession.close(); held.close(); } });
  } catch {
    session?.close(); owner?.close();
    return systemdFail("retirement_required");
  }
}
