import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { freshFail, freshHash, freshProcess, freshRead } from "../fleet-fresh-authority.ts";

export { freshFail as systemdFail, freshHash as systemdHash, freshProcess as systemdProcess, freshRead as systemdRead };
export const systemdRoot = "/opt/openmausbot/fleet";
export const systemdParent = `${systemdRoot}/server/fleet-systemd/parent.ts`;
export const systemdWorker = `${systemdRoot}/server/fleet-systemd/fleet-owned-worker.ts`;
export const systemdInstaller = `${systemdRoot}/server/native/fleet-systemd/linux-arm64-gnu/fleet-systemd-install`;
export const systemdLauncher = `${systemdRoot}/server/native/fleet-systemd/linux-arm64-gnu/fleet-systemd-launch`;
export const systemdGraph = ["package.json", "native/fleet-systemd/install.cc", "native/fleet-systemd/manager.hh", "native/fleet-systemd/launcher.cc", ...["diagnostic-wire.hh","diagnostic-gate.cc","diagnostic-manager.hh","diagnostic-channel.hh","diagnostic-gate-owner.hh"].map(name=>`native/fleet-systemd/${name}`),
  "deploy/fleet/momo-fleet-parent.service", "scripts/platform-release/linux-offline-core.mjs", ...[
    "fleet-command-fingerprint", "fleet-registration", "fleet", "fleet-seeds", "fleet-pending-observation", "fleet-recovery-seed",
  ].map(name => `packages/platform-contracts/src/${name}.ts`), ...[
    "fleet", "fleet-bootstrap", "fleet-empty-bootstrap", "fleet-publication", "fleet-publication-history", "fleet-registry", "fleet-registry-claim",
    "fleet-journal-record", "fleet-journal", "fleet-lifecycle", "fleet-store-owner-native", "fleet-store-session", "fleet-store-retention", "fleet-fresh-authority",
    "fleet-contained-startup", ...["evidence","fragment","gate-identity","held-probe","independent","lease","loader","join","manager-protocol","netns","network","package","peer","prefix","probe","worker","proc","publication","route","runtime","transition"].map(n=>"fleet-diagnostic-"+n),
    "fleet-platform-client", "fleet-source-context", "fleet-pending-session", "fleet-recovery-command", "fleet-recovery-request", "fleet-recovery-executor", "fleet-recovery-assets", "fleet-recovery-private-assets", "fleet-startup-fence", "fleet-fence", "fleet-provision-assets", "fleet-provision-command", "fleet-provision-executor", "fleet-provision-platform", "fleet-provision-request", "fleet-release",
  ].map(name => `server/${name}.ts`), ...["diagnostic-check", "authority", "installation", "parent", "worker-session", "fleet-owned-worker", "fleet-owned-supervisor", "fleet-owned-worker-protocol",
    "reopen-records", "existing-authority", "existing-installation", "existing-measurement", "existing-worker-session"]
    .map(name => `server/fleet-systemd/${name}.ts`), "server/native/fleet-store-owner/linux-arm64-gnu/manifest.json",
  "server/native/fleet-store-owner/linux-arm64-gnu/fleet-store-owner.node", "server/native/fleet-systemd/linux-arm64-gnu/manifest.json",
  "server/native/fleet-systemd/linux-arm64-gnu/fleet-systemd-install", "server/native/fleet-systemd/linux-arm64-gnu/fleet-systemd-launch", "server/native/fleet-systemd/linux-arm64-gnu/fleet-diagnostic-gate"];

export function systemdPins() {
  if (process.platform !== "linux" || process.arch !== "arm64" || process.version !== "v24.19.0"
    || process.geteuid?.() !== 0 || process.getegid?.() !== 0 || process.execPath !== "/usr/local/bin/node" || process.execArgv.length !== 0
    || Object.keys(process.env).some(name => name !== "LANG") || process.env.LANG !== "C"
    || fileURLToPath(import.meta.url) !== `${systemdRoot}/server/fleet-systemd/authority.ts`) freshFail();
  const pins: Record<string, string> = {};
  for (const name of systemdGraph) pins[name] = freshHash(freshRead(`${systemdRoot}/${name}`));
  const dependencyPins: Record<string, string> = {};
  const dependencies = (directory: string) => {
    for (const entry of readdirSync(`${systemdRoot}/${directory}`, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name, "en"))) {
      if (Object.keys(dependencyPins).length > 4096 || (!entry.isFile() && !entry.isDirectory())) freshFail();
      const name = `${directory}/${entry.name}`;
      if (entry.isDirectory()) dependencies(name);
      else dependencyPins[name] = freshHash(freshRead(`${systemdRoot}/${name}`));
    }
  };
  dependencies("node_modules/zod");
  pins["node_modules/zod"] = freshHash(JSON.stringify(dependencyPins));
  pins.node = freshHash(freshRead(process.execPath, true, 256 * 1024 * 1024));
  if (!freshRead("/etc/systemd/system/momo-fleet-parent.service").equals(freshRead(`${systemdRoot}/deploy/fleet/momo-fleet-parent.service`))) freshFail();
  const manifest = JSON.parse(freshRead(systemdInstaller.replace(/fleet-systemd-install$/u, "manifest.json")).toString());
  if (Object.keys(manifest).sort().join(":") !== "architecture:binaries:kind:sources:version" || manifest.kind !== "momo.fleet-systemd-install"
    || manifest.version !== 1 || manifest.architecture !== "arm64" || Object.keys(manifest.sources).length !== 8 || Object.keys(manifest.binaries).length !== 3) freshFail();
  for (const name of ["install.cc", "manager.hh", "launcher.cc","diagnostic-wire.hh","diagnostic-gate.cc","diagnostic-manager.hh","diagnostic-channel.hh","diagnostic-gate-owner.hh"]) if (manifest.sources[name] !== pins[`native/fleet-systemd/${name}`]) freshFail();
  for (const name of ["fleet-systemd-install", "fleet-systemd-launch", "fleet-diagnostic-gate"]) {
    if (manifest.binaries[name] !== pins[`server/native/fleet-systemd/linux-arm64-gnu/${name}`]) freshFail();
  }
  return pins;
}

export function systemdObservation(role: "parent" | "worker" | "existing-parent") {
  const result = spawnSync(systemdInstaller, [`inspect-${role}`], { env: { LANG: "C" }, encoding: "utf8", timeout: 2000, maxBuffer: 4096 });
  if (result.error || result.status !== 0 || result.signal || result.stderr) freshFail(result.stderr.trim() || "manager_unavailable");
  const observation = JSON.parse(result.stdout) as Record<string, unknown>;
  if (Object.keys(observation).length !== 5 || observation.unit !== "momo-fleet-parent.service" || observation.peerPid !== 1
    || typeof observation.mainPid !== "number" || !Number.isSafeInteger(observation.mainPid) || observation.mainPid < 2
    || typeof observation.invocation !== "string" || !/^[0-9a-f]{32}$/u.test(observation.invocation)
    || observation.cgroup !== "/system.slice/momo-fleet-parent.service") freshFail();
  return observation;
}

export function systemdParentProcess() {
  const parent = freshProcess(process.pid);
  if (parent.parentPid !== 1 || parent.executable !== process.execPath || parent.cmdline.length !== 3 || parent.cmdline[0] !== process.execPath
    || parent.cmdline[1] !== systemdParent || parent.cmdline[2] !== "" || process.send || process.argv.length !== 2) freshFail();
  return parent;
}

export function systemdRecord(path: string) {
  const bytes = freshRead(path, false, 64 * 1024), parsed = JSON.parse(bytes.toString()) as Record<string, unknown>;
  if (JSON.stringify(parsed) + "\n" !== bytes.toString()) freshFail();
  return parsed;
}

export function systemdAncestry() {
  return ["/", "/etc", "/var", "/var/lib", "/etc/openmausbot", "/var/lib/openmausbot", "/var/lib/openmausbot/.fleet",
    "/var/lib/openmausbot/.fleet/jobs", "/var/lib/.momo-fleet-install.lock", "/var/lib/openmausbot/.fleet/host.lock"].map(path => {
    const state = lstatSync(path, { bigint: true });
    if (state.uid !== 0n || state.gid !== 0n || state.isSymbolicLink() || (state.mode & 0o7022n) !== 0n) freshFail();
    return [state.dev, state.ino, state.mode, state.uid, state.gid].join(":");
  });
}
export const systemdBoot = () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
