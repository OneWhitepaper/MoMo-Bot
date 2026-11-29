import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { systemdAncestry, systemdBoot, systemdFail, systemdHash, systemdInstaller, systemdObservation,
  systemdParent, systemdPins, systemdProcess, systemdRead, systemdWorker } from "./authority.ts";
import { parseFleetExistingInstallation, parseFleetParentAdmission, parseFleetParentRebind, type FleetParentAdmission } from "./reopen-records.ts";

export function existingProcessGone(pid: number, start: string): void {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8"), fields = text.slice(text.lastIndexOf(")") + 2).trim().split(/\s+/u);
    if (fields[19] === start) systemdFail("predecessor_alive");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export function existingCgroupQuiescent(parentPid: number, helperPid: number): void {
  const path = "/sys/fs/cgroup/system.slice/momo-fleet-parent.service";
  if (lstatSync(path).isSymbolicLink() || readdirSync(path, { withFileTypes: true }).some(entry => entry.isDirectory())) systemdFail("predecessor_unknown");
  const members = readFileSync(`${path}/cgroup.procs`, "utf8").trim().split("\n").map(Number).sort((left, right) => left - right);
  if (!isDeepStrictEqual(members, [parentPid, helperPid].sort((left, right) => left - right))) systemdFail("predecessor_unknown");
}

export function existingInstallationRecordBytes() {
  const installationBytes = systemdRead("/etc/openmausbot/fleet-install.json", false);
  const install = parseFleetExistingInstallation(installationBytes);
  const installJournalBytes = systemdRead("/var/lib/.momo-fleet-install.json", false);
  const expectedJournalBytes = Buffer.concat([Buffer.from('{"phase":"committed","installation":'), installationBytes.subarray(0, -1), Buffer.from("}\n")]);
  if (!isDeepStrictEqual(install.pins, systemdPins()) || !isDeepStrictEqual(install.ancestry, systemdAncestry())
    || !installJournalBytes.equals(expectedJournalBytes)) systemdFail();
  return { install, installationBytes, installJournalBytes };
}

export const existingInstalledRecords = () => existingInstallationRecordBytes().install;

export function existingActiveAuthority() {
  const install = existingInstalledRecords(), active = parseFleetParentAdmission(systemdRead("/etc/openmausbot/fleet-parent.json", false));
  const rebind = parseFleetParentRebind(systemdRead("/var/lib/.momo-fleet-parent-rebind.json", false));
  const worker = systemdProcess(process.pid), parent = systemdProcess(worker.parentPid), monitor = systemdProcess(active.helperPid);
  const manager = systemdObservation("worker");
  if (!process.send || !process.connected || process.argv.length !== 2 || worker.executable !== process.execPath
    || !isDeepStrictEqual(worker.cmdline, [process.execPath, systemdWorker, ""]) || worker.parentPid !== process.ppid
    || parent.parentPid !== 1 || parent.executable !== process.execPath || !isDeepStrictEqual(parent.cmdline, [process.execPath, systemdParent, ""])
    || active.installationId !== install.installationId || active.boot !== systemdBoot() || active.pid !== parent.pid || active.start !== parent.start
    || active.pinsSha256 !== systemdHash(JSON.stringify(install.pins)) || !isDeepStrictEqual(active.manager, manager) || manager.mainPid !== parent.pid
    || monitor.parentPid !== parent.pid || monitor.start !== active.helperStart || monitor.executable !== systemdInstaller
    || !isDeepStrictEqual(monitor.cmdline, [systemdInstaller, "reopen", ""])
    || readFileSync(`/proc/${worker.pid}/cgroup`, "utf8") !== `0::${String(manager.cgroup)}\n`
    || rebind.phase !== "committed" || !isDeepStrictEqual(rebind.nextParent, active)) systemdFail();
  return { install, active, rebind };
}

export function existingPredecessorGone(previous: FleetParentAdmission, helperPid: number): void {
  existingProcessGone(previous.pid, previous.start);
  existingProcessGone(previous.helperPid, previous.helperStart);
  existingCgroupQuiescent(process.pid, helperPid);
  for (const entry of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/u.test(entry) || [process.pid, helperPid].includes(Number(entry))) continue;
    try {
      const command = readFileSync(`/proc/${entry}/cmdline`).toString().split("\0");
      if (command.some(argument => /(?:^|\/)(?:openmausbot|momobot|momo-fleet[a-z0-9-]*|fleet-(?:agent|cli|owned-worker|fresh-parent))(?:\.[cm]?[jt]s)?$/iu.test(argument)
        || /^\/[^\0]*openmausbot\/[^\0]*\.[cm]?[jt]s$/iu.test(argument))) systemdFail("foreign_process");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existsSync(`/proc/${entry}`)) throw error; }
  }
}
