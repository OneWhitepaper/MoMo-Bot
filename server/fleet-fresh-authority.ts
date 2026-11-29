import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const fleetFreshRoot = "/opt/openmausbot/fleet";
export const fleetFreshParent = `${fleetFreshRoot}/server/fleet-fresh-parent.ts`;
export const fleetFreshWorker = `${fleetFreshRoot}/server/fleet-owned-worker.ts`;
export const fleetFreshInstaller = `${fleetFreshRoot}/server/native/fleet-install/linux-arm64-gnu/fleet-install`;
export const fleetFreshGraph = ["package.json", "native/fleet-install/fleet-install.cc", "packages/platform-contracts/src/fleet-command-fingerprint.ts", ...[
  "fleet", "fleet-bootstrap", "fleet-empty-bootstrap", "fleet-publication", "fleet-publication-history", "fleet-registry", "fleet-registry-claim",
  "fleet-journal-record", "fleet-journal", "fleet-lifecycle", "fleet-store-owner-native", "fleet-store-session", "fleet-store-retention",
  "fleet-owned-supervisor", "fleet-owned-worker", "fleet-owned-worker-protocol", "fleet-fresh-authority", "fleet-fresh-install", "fleet-fresh-parent", "fleet-fresh-worker-session",
].map(name => `server/${name}.ts`), "server/native/fleet-store-owner/linux-arm64-gnu/manifest.json",
"server/native/fleet-store-owner/linux-arm64-gnu/fleet-store-owner.node", "server/native/fleet-install/linux-arm64-gnu/manifest.json",
"server/native/fleet-install/linux-arm64-gnu/fleet-install"];
export const freshHash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const freshFail = (reason = "installation_unavailable"): never => { throw new Error(reason); };
const identity = (s: import("node:fs").BigIntStats) =>
  [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.mtimeNs, s.ctimeNs].join(":");

export function freshRead(path: string, sealed: boolean | "private" = true, maximum = 1024 * 1024 * 128): Buffer {
  if (realpathSync(path) !== path) freshFail();
  for (let at = dirname(path);; at = dirname(at)) {
    const state = lstatSync(at, { bigint: true });
    if (!state.isDirectory() || state.uid !== 0n || state.gid !== 0n || (state.mode & 0o7022n) !== 0n) freshFail();
    if (dirname(at) === at) break;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== 0n || before.gid !== 0n || before.nlink !== 1n || before.size < 1n || before.size > BigInt(maximum)
      || !(sealed === "private" ? [0o400n] : sealed ? [0o400n, 0o500n, 0o555n] : [0o600n]).includes(before.mode & 0o7777n)) freshFail();
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    for (;;) { const count = readSync(fd, bytes, length, bytes.length - length, length); if (!count) break; length += count; if (length === bytes.length) freshFail(); }
    if (length !== Number(before.size) || identity(before) !== identity(fstatSync(fd, { bigint: true }))
      || identity(before) !== identity(lstatSync(path, { bigint: true }))) freshFail();
    return bytes.subarray(0, length);
  } finally { closeSync(fd); }
}

export function freshProcess(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) freshFail();
  const at = `/proc/${pid}`;
  const first = readFileSync(`${at}/stat`, "utf8"), status = readFileSync(`${at}/status`, "utf8");
  const fields = first.slice(first.lastIndexOf(")") + 2).trim().split(/\s+/u);
  if (!/^Uid:\s+0\s+0\s+0\s+0$/mu.test(status) || !/^Gid:\s+0\s+0\s+0\s+0$/mu.test(status)) freshFail();
  const executable = readlinkSync(`${at}/exe`), cmdline = readFileSync(`${at}/cmdline`).toString().split("\0");
  if (readFileSync(`${at}/stat`, "utf8") !== first) {
    const now = readFileSync(`${at}/stat`, "utf8").slice(first.lastIndexOf(")") + 2).trim().split(/\s+/u);
    if (now[19] !== fields[19] || now[1] !== fields[1]) freshFail();
  }
  return { pid, parentPid: Number(fields[1]), start: fields[19], executable, cmdline };
}

export function freshPins() {
  if (process.platform !== "linux" || process.arch !== "arm64" || process.version !== "v24.19.0"
    || process.geteuid?.() !== 0 || process.getegid?.() !== 0 || Object.keys(process.env).some(name => name !== "LANG") || process.env.LANG !== "C" || process.execArgv.length !== 0 || process.execPath !== "/usr/local/bin/node"
    || fileURLToPath(import.meta.url) !== `${fleetFreshRoot}/server/fleet-fresh-authority.ts`) freshFail();
  const pins: Record<string, string> = {};
  for (const name of fleetFreshGraph) pins[name] = freshHash(freshRead(`${fleetFreshRoot}/${name}`));
  const executable = freshRead(process.execPath, true, 256 * 1024 * 1024), state = lstatSync(process.execPath, { bigint: true });
  if (!state.isFile() || state.uid !== 0n || state.gid !== 0n || (state.mode & 0o222n) !== 0n || state.nlink !== 1n
    || realpathSync(process.execPath) !== process.execPath) freshFail();
  pins.node = freshHash(executable);
  return pins;
}

export function freshParentProcess() {
  const parent = freshProcess(process.pid);
  if (parent.executable !== process.execPath || parent.cmdline.length !== 3 || parent.cmdline[0] !== process.execPath
    || parent.cmdline[1] !== fleetFreshParent || parent.cmdline[2] !== "" || process.send || process.argv.length !== 2) freshFail();
  return parent;
}
