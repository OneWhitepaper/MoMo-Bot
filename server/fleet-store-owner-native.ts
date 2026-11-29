import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import type { FleetStoreOwnerNative } from "./fleet-store-session.ts";

const fields = ["schemaVersion", "kind", "platform", "architecture", "libc", "napiVersion", "sourceSha256", "headerTreeSha256",
  "compilerSha256", "binarySha256", "binaryBytes"];
const digest = /^[0-9a-f]{64}$/u;
const fail = () => { throw new Error("Fleet store owner artifact unavailable"); };
const requireLocal = createRequire(import.meta.url);
let loaded: { path: string; identity: string; open: () => FleetStoreOwnerNative } | undefined;

function artifact(path: string, maximum: number) {
  if (realpathSync(path) !== path) fail();
  for (let directory = dirname(path);; directory = dirname(directory)) {
    const state = lstatSync(directory, { bigint: true });
    if (!state.isDirectory() || state.uid !== 0n || state.gid !== 0n || ((state.mode & 0o022n) !== 0n && (state.mode & 0o1000n) === 0n)) fail();
    if (dirname(directory) === directory) break;
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.uid !== 0n || before.gid !== 0n || before.nlink !== 1n || (before.mode & 0o222n) !== 0n || before.size < 1n || before.size > BigInt(maximum)) fail();
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    for (;;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
      if (offset === bytes.length) fail();
    }
    const identity = (state: typeof before) => [state.dev, state.ino, state.uid, state.gid, state.mode, state.nlink, state.size, state.mtimeNs, state.ctimeNs].join(":");
    const after = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true });
    if (offset !== Number(before.size) || identity(before) !== identity(after) || identity(after) !== identity(named)) fail();
    return { bytes: bytes.subarray(0, offset), identity: identity(after) };
  } finally { closeSync(fd); }
}

function manifest(bytes: Buffer, architecture: "arm64" | "x64") {
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const result: Record<string, string | number> = Object.create(null);
  const opening = /^[\t\n\r ]*\{/y;
  const field = /[\t\n\r ]*"([^"\\]*)"[\t\n\r ]*:[\t\n\r ]*("([^"\\]*)"|0|[1-9][0-9]*)[\t\n\r ]*([,}])/y;
  if (!opening.test(source)) fail();
  let cursor = opening.lastIndex;
  for (;;) {
    field.lastIndex = cursor;
    const match = field.exec(source);
    if (!match || !fields.includes(match[1]) || Object.hasOwn(result, match[1])) fail();
    result[match![1]] = match![2].startsWith('"') ? match![3] : Number(match![2]);
    cursor = field.lastIndex;
    if (match![4] === "}") break;
  }
  if (!/^[\t\n\r ]*$/.test(source.slice(cursor)) || Object.keys(result).length !== fields.length || result.schemaVersion !== 1
    || result.kind !== "momo.fleet-store.owner" || result.platform !== "linux" || result.architecture !== architecture || result.libc !== "glibc" || result.napiVersion !== 8
    || !Number.isSafeInteger(result.binaryBytes) || Number(result.binaryBytes) < 1 || Number(result.binaryBytes) > 64 * 1024 * 1024
    || ["sourceSha256", "headerTreeSha256", "compilerSha256", "binarySha256"].some(name => typeof result[name] !== "string" || !digest.test(result[name]))) fail();
  return result;
}

export function loadFleetStoreOwnerNative(): { open(): FleetStoreOwnerNative } {
  if (arguments.length !== 0 || process.platform !== "linux" || !["arm64", "x64"].includes(process.arch)
    || process.geteuid?.() !== 0 || process.getegid?.() !== 0) fail();
  const architecture = process.arch as "arm64" | "x64";
  const path = fileURLToPath(new URL(`./native/fleet-store-owner/linux-${architecture}-gnu/fleet-store-owner.node`, import.meta.url));
  const manifestPath = fileURLToPath(new URL(`./native/fleet-store-owner/linux-${architecture}-gnu/manifest.json`, import.meta.url));
  const current = () => {
    const metadata = artifact(manifestPath, 8192), binary = artifact(path, 64 * 1024 * 1024);
    const expected = manifest(metadata.bytes, architecture);
    if (binary.bytes.length !== expected.binaryBytes || createHash("sha256").update(binary.bytes).digest("hex") !== expected.binarySha256) fail();
    return `${metadata.identity}:${createHash("sha256").update(metadata.bytes).digest("hex")}:${binary.identity}:${expected.binarySha256}`;
  };
  const identity = current();
  if (loaded) {
    if (loaded.path !== path || loaded.identity !== identity) fail();
  } else {
    if (Object.hasOwn(requireLocal.cache, path)) fail();
    const binding: unknown = requireLocal(path);
    if (!binding || typeof binding !== "object" || types.isProxy(binding) || Reflect.ownKeys(binding).length !== 1) fail();
    const open = Object.getOwnPropertyDescriptor(binding, "open");
    if (!open || !("value" in open) || typeof open.value !== "function" || current() !== identity) fail();
    loaded = { path, identity, open: open!.value as () => FleetStoreOwnerNative };
  }
  const selected = loaded!;
  return Object.freeze({ open() { if (current() !== selected.identity) fail(); return selected.open(); } });
}
