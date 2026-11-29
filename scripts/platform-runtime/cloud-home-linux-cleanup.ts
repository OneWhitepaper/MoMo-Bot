import { types } from "node:util";
import { createHash } from "node:crypto";

const ownerPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

function receipt(input: unknown, fields: readonly string[], message: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || types.isProxy(input)) throw new Error(message);
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) throw new Error(message);
  const keys = Reflect.ownKeys(input);
  if (keys.length !== fields.length) throw new Error(message);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== "string" || !fields.includes(key)) throw new Error(message);
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw new Error(message);
    result[key] = descriptor.value;
  }
  return result;
}

export function requireCloudLinuxTunnelAnchor(started: boolean, anchor: unknown): number | null {
  if (!started && anchor === undefined) return null;
  if (!started || typeof anchor !== "number" || !Number.isSafeInteger(anchor) || anchor <= 1) {
    throw new Error("Owned SSH tunnel anchor was not observed; preserve root control journal");
  }
  return anchor;
}

export function assertCloudLinuxRemoteAbsence(input: unknown, owner: string, pid: number): void {
  const message = "Owned Linux process absence receipt is invalid";
  const value = receipt(input, ["owner", "pid", "absent"], message);
  if (!ownerPattern.test(owner) || !Number.isSafeInteger(pid) || pid <= 1 || value.owner !== owner || value.pid !== pid || value.absent !== true) throw new Error(message);
}

export function assertCloudLinuxTunnelRemoval(input: unknown, owner: string, pid: number, originalJson: string): void {
  const message = "Owned Linux tunnel lifetime receipt is invalid";
  const value = receipt(input, ["owner", "pid", "readinessSha256", "absent", "sessionAbsent", "descriptorsAbsent", "listenersAbsent", "complete"], message);
  if (!ownerPattern.test(owner) || !Number.isSafeInteger(pid) || pid <= 1 || typeof originalJson !== "string" || Buffer.byteLength(originalJson) > 131072 ||
      value.owner !== owner || value.pid !== pid || value.readinessSha256 !== createHash("sha256").update(originalJson).digest("hex") ||
      ["absent", "sessionAbsent", "descriptorsAbsent", "listenersAbsent", "complete"].some(key => value[key] !== true)) throw new Error(message);
  try {
    const original = JSON.parse(originalJson);
    if (original?.owner !== owner || original.anchor?.pid !== pid || original.lifetime?.version !== 1) throw new Error(message);
  } catch { throw new Error(message); }
}

const bootstrapModes: Record<string, number> = { "network-config.json": 0o600, "ca.pem": 0o444, "cloud-home-linux-network.mjs": 0o444, "cloud-home-linux-proof.mjs": 0o444 };

export function assertCloudLinuxRootBootstrap(input: unknown, owner: string, root: string, expected: Record<string, { sha256: string }>): void {
  const message = "Owned Linux root bootstrap receipt is invalid";
  const value = receipt(input, ["owner", "root", "rootInode", "guestInode", "files"], message);
  if (!ownerPattern.test(owner) || value.owner !== owner || value.root !== root || !isInode(value.rootInode) || !isInode(value.guestInode)) throw new Error(message);
  const names = Object.keys(bootstrapModes), files = receipt(value.files, names, message);
  for (const name of names) {
    const row = receipt(files[name], ["sha256", "mode", "inode"], message);
    if (typeof expected[name]?.sha256 !== "string" || row.sha256 !== expected[name].sha256 || row.mode !== bootstrapModes[name] || !isInode(row.inode)) throw new Error(message);
  }
}

function isInode(value: unknown) { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }

export function assertCloudLinuxRootRemoval(input: unknown, owner: string): void {
  const message = "Owned Linux root removal receipt is invalid";
  const value = receipt(input, ["owner", "guestRemoved", "rootControlRemoved"], message);
  if (!ownerPattern.test(owner) || value.owner !== owner || value.guestRemoved !== true || value.rootControlRemoved !== true) throw new Error(message);
}
