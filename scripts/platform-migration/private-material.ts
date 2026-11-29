import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { canonicalAbsolute, contains, privateDirectory, readBoundFile, sha256, writeNewReport } from "./files.ts";

const magic = Buffer.from("MOMOPRIV\x01");
const keyBytes = 32, nonceBytes = 12, tagBytes = 16;
const headerBytes = magic.length + nonceBytes + tagBytes;
const maxItemBytes = 32 * 1024, maxItemCount = 64, maxPlaintextBytes = 512 * 1024;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const itemPattern = /^[a-z][a-z0-9_.-]{0,63}$/u;
const digestPattern = /^[a-f0-9]{64}$/u;
const watermarkPattern = /^(?:0|[1-9][0-9]{0,39})$/u;

type Binding = { sourceSha256: string; artifactSha256: string; schemaSha256: string };
type Archive = { sha256: string; bytes: number };
export type PrivateMaterialScope = {
  backupSetId: string;
  quiescenceOperationId: string;
  cutoverWatermark: string;
  writerState: "stopped" | "drained";
  binding: Binding;
  keyReference: string;
  requiredItems: readonly string[];
};
type Paths = { archivePath: string; keyPath: string };
type ErrorCode = "invalid_scope" | "invalid_inventory" | "unsafe_path" | "key_unavailable" | "archive_unavailable"
  | "archive_write_failed" | "archive_mismatch" | "archive_authentication_failed";

class PrivateMaterialError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

function checkPaths({ archivePath, keyPath }: Paths) {
  try {
    canonicalAbsolute(archivePath); canonicalAbsolute(keyPath);
    const archiveDir = dirname(archivePath), keyDir = dirname(keyPath);
    if (contains(archiveDir, keyDir) || contains(keyDir, archiveDir)) throw new Error();
    privateDirectory(archiveDir); privateDirectory(keyDir);
  } catch { throw new PrivateMaterialError("unsafe_path"); }
}

function prepareScope(scope: PrivateMaterialScope) {
  const { backupSetId, quiescenceOperationId, cutoverWatermark, writerState, keyReference, binding } = scope ?? {};
  const { sourceSha256, artifactSha256, schemaSha256 } = binding ?? {};
  if (![backupSetId, quiescenceOperationId, keyReference].every(value => typeof value === "string" && idPattern.test(value))
    || typeof cutoverWatermark !== "string" || !watermarkPattern.test(cutoverWatermark) || (writerState !== "stopped" && writerState !== "drained")
    || ![sourceSha256, artifactSha256, schemaSha256].every(value => typeof value === "string" && digestPattern.test(value))) {
    throw new PrivateMaterialError("invalid_scope");
  }
  if (!Array.isArray(scope.requiredItems) || scope.requiredItems.length === 0 || scope.requiredItems.length > maxItemCount) throw new PrivateMaterialError("invalid_inventory");
  const requiredItems = [...scope.requiredItems];
  if (new Set(requiredItems).size !== requiredItems.length || !requiredItems.every(name => typeof name === "string" && itemPattern.test(name))) throw new PrivateMaterialError("invalid_inventory");
  requiredItems.sort();
  const component = {
    name: "private_material" as const, backupSetId, quiescenceOperationId, cutoverWatermark, writerState,
    binding: { sourceSha256, artifactSha256, schemaSha256 },
  };
  const state = { encrypted: true as const, restricted: true as const, itemCount: requiredItems.length, keyReferenceSha256: sha256(keyReference) };
  return { component, state, requiredItems, aad: Buffer.from(JSON.stringify({ version: 1, ...component, state, requiredItems })) };
}

function readKey(path: string) {
  try {
    const { data } = readBoundFile(path, keyBytes, true);
    if (data.length === keyBytes) return data;
    data.fill(0);
    throw new Error();
  } catch { throw new PrivateMaterialError("key_unavailable"); }
}

function encodeItems(names: string[], items: ReadonlyMap<string, Buffer>) {
  if (names.length !== items.size) throw new PrivateMaterialError("invalid_inventory");
  const fields = names.map(name => {
    const value = items.get(name);
    if (!Buffer.isBuffer(value) || !value.length || value.length > maxItemBytes) throw new PrivateMaterialError("invalid_inventory");
    return value;
  });
  const size = fields.reduce((total, field) => total + 4 + field.length, 0);
  if (size > maxPlaintextBytes) throw new PrivateMaterialError("invalid_inventory");
  const payload = Buffer.alloc(size);
  let offset = 0;
  for (const field of fields) {
    offset = payload.writeUInt32BE(field.length, offset);
    offset += field.copy(payload, offset);
  }
  return payload;
}

function decodeItems(names: string[], payload: Buffer) {
  let offset = 0;
  const fields = names.map(name => {
    if (offset + 4 > payload.length) throw new PrivateMaterialError("invalid_inventory");
    const length = payload.readUInt32BE(offset);
    offset += 4;
    if (!length || length > maxItemBytes || offset + length > payload.length) throw new PrivateMaterialError("invalid_inventory");
    const bytes = payload.subarray(offset, offset + length);
    offset += length;
    return [name, bytes] as const;
  });
  if (offset !== payload.length) throw new PrivateMaterialError("invalid_inventory");
  return new Map(fields.map(([name, bytes]) => [name, Buffer.from(bytes)]));
}

export function sealPrivateMaterial(input: Paths & { scope: PrivateMaterialScope; items: ReadonlyMap<string, Buffer> }) {
  checkPaths(input);
  const { component, state, requiredItems, aad } = prepareScope(input.scope);
  const payload = encodeItems(requiredItems, input.items);
  let key: Buffer | undefined;
  try {
    key = readKey(input.keyPath);
    const nonce = randomBytes(nonceBytes);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: tagBytes });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    const bytes = Buffer.concat([magic, nonce, cipher.getAuthTag(), ciphertext]);
    try { writeNewReport(input.archivePath, bytes); }
    catch { throw new PrivateMaterialError("archive_write_failed"); }
    return { ...component, archive: { bytes: bytes.length, sha256: sha256(bytes) }, state };
  } finally {
    key?.fill(0);
    payload.fill(0);
  }
}

export function restorePrivateMaterial(input: Paths & { scope: PrivateMaterialScope; expectedArchive: Archive }) {
  checkPaths(input);
  const { component, state, requiredItems, aad } = prepareScope(input.scope);
  let encrypted: ReturnType<typeof readBoundFile>;
  try { encrypted = readBoundFile(input.archivePath, headerBytes + maxPlaintextBytes, true); }
  catch { throw new PrivateMaterialError("archive_unavailable"); }
  const { data, digest } = encrypted;
  if (data.length <= headerBytes || !data.subarray(0, magic.length).equals(magic)
    || data.length !== input.expectedArchive?.bytes || digest !== input.expectedArchive?.sha256) throw new PrivateMaterialError("archive_mismatch");
  const key = readKey(input.keyPath);
  let plaintext: Buffer | undefined;
  try {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(magic.length, magic.length + nonceBytes), { authTagLength: tagBytes });
      decipher.setAAD(aad);
      decipher.setAuthTag(data.subarray(magic.length + nonceBytes, headerBytes));
      plaintext = decipher.update(data.subarray(headerBytes));
      // Do not decode or expose any material until the authentication tag is verified.
      decipher.final();
    } catch { throw new PrivateMaterialError("archive_authentication_failed"); }
    const items = decodeItems(requiredItems, plaintext);
    return { component: { ...component, archive: { bytes: data.length, sha256: digest }, state }, items };
  } finally {
    key.fill(0);
    plaintext?.fill(0);
  }
}
