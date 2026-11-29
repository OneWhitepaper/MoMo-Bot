import { lstatSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { fleetFreshParent, fleetFreshWorker, freshFail, freshHash, freshPins, freshProcess, freshRead } from "./fleet-fresh-authority.ts";
import { parseFleetRegistryV2 } from "./fleet-registry.ts";
import { parseFleetBootstrap } from "./fleet-bootstrap.ts";
import { loadFleetStoreOwnerNative } from "./fleet-store-owner-native.ts";
import { adoptFleetStoreSession } from "./fleet-store-session.ts";

function record(path: string) {
  const bytes = freshRead(path, false, 64 * 1024), parsed = JSON.parse(bytes.toString());
  if (JSON.stringify(parsed) + "\n" !== bytes.toString()) freshFail();
  return parsed as Record<string, unknown>;
}

export function openFleetFreshWorkerSession() {
  if (arguments.length !== 0) freshFail("arguments_not_supported");
  let session: ReturnType<typeof adoptFleetStoreSession> | undefined;
  try {
    const pins = freshPins();
    const worker = freshProcess(process.pid);
    if (worker.executable !== process.execPath || worker.cmdline.length !== 3 || worker.cmdline[0] !== process.execPath
      || worker.cmdline[1] !== fleetFreshWorker || worker.cmdline[2] !== "" || process.argv.length !== 2
      || !process.send || !process.connected || worker.parentPid !== process.ppid) freshFail();
    const parent = freshProcess(worker.parentPid);
    if (parent.executable !== process.execPath || parent.cmdline.length !== 3 || parent.cmdline[0] !== process.execPath
      || parent.cmdline[1] !== fleetFreshParent || parent.cmdline[2] !== "") freshFail();
    const install = record("/etc/openmausbot/fleet-install.json"), active = record("/etc/openmausbot/fleet-parent.json");
    const journal = record("/var/lib/.momo-fleet-install.json");
    if (Object.keys(install).length !== 9 || install.format !== "momo.fleet.fresh-install" || install.version !== 1
      || !isDeepStrictEqual(install.pins, pins) || Object.keys(active).length !== 7 || active.format !== "momo.fleet.fresh-parent"
      || active.version !== 1 || active.installationId !== install.installationId || active.pid !== parent.pid || active.start !== parent.start
      || active.boot !== readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
      || active.pinsSha256 !== freshHash(JSON.stringify(pins)) || Object.keys(journal).length !== 2 || journal.phase !== "committed"
      || !isDeepStrictEqual(journal.installation, install)) freshFail();
    const paths = ["/", "/etc", "/var", "/var/lib", "/etc/openmausbot", "/var/lib/openmausbot", "/var/lib/openmausbot/.fleet",
      "/var/lib/openmausbot/.fleet/jobs", "/var/lib/.momo-fleet-install.lock", "/var/lib/openmausbot/.fleet/host.lock"];
    const ancestry = paths.map(path => {
      const state = lstatSync(path, { bigint: true });
      if (state.uid !== 0n || state.gid !== 0n || state.isSymbolicLink() || (state.mode & 0o7022n) !== 0n) freshFail();
      return [state.dev, state.ino, state.mode, state.uid, state.gid].join(":");
    });
    if (!isDeepStrictEqual(install.ancestry, ancestry)
      || install.registrySha256 !== freshHash(freshRead("/etc/openmausbot/fleet.json", false))
      || install.bootstrapSha256 !== freshHash(freshRead("/var/lib/openmausbot/.fleet/bootstrap.json", false))) freshFail();
    const registry = parseFleetRegistryV2(freshRead("/etc/openmausbot/fleet.json", false).toString());
    const bootstrap = parseFleetBootstrap(freshRead("/var/lib/openmausbot/.fleet/bootstrap.json", false));
    if (registry.hostId !== install.hostId || registry.generation !== install.generation || registry.revision !== 1
      || registry.recoveryRequiredJobId !== null || Object.keys(registry.workspaces).length !== 0 || registry.tombstones.length !== 0
      || bootstrap.origin.kind !== "empty" || bootstrap.phase !== "committed"
      || !Buffer.from(bootstrap.genesis).equals(freshRead("/etc/openmausbot/fleet.json", false))) freshFail();
    session = adoptFleetStoreSession(loadFleetStoreOwnerNative().open());
    if (session.read("00000000-0000-4000-8000-000000000000") !== null || !process.connected
      || freshProcess(process.pid).parentPid !== parent.pid || freshProcess(parent.pid).start !== parent.start
      || !isDeepStrictEqual(freshPins(), pins) || !isDeepStrictEqual(record("/etc/openmausbot/fleet-install.json"), install)
      || !isDeepStrictEqual(record("/etc/openmausbot/fleet-parent.json"), active)) freshFail();
    return session;
  } catch {
    session?.close();
    return freshFail("retirement_required");
  }
}
