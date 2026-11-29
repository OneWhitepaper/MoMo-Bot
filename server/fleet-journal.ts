import { canonicalFleetJSON, fleetCommandDigest } from "../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import type { FleetRegistryRelease } from "./fleet-registry.ts";

interface FleetCommandBase {
  version: 1;
  operationId: string;
  hostId: string;
  generation: string;
  expectedRevision: number;
}

interface FleetRemoteCommandBase extends FleetCommandBase {
  kind: "remote";
  workspaceIds: string[];
}

interface FleetMaintenanceCommandBase extends FleetCommandBase {
  kind: "maintenance";
  localInputFile: string;
  localInputSha256: string;
}

type FleetRecoveryMaterial =
  | { sourceObservationSha256?: string; recoverySeedRef?: never; recoverySeedSha256?: never }
  | { sourceObservationSha256: string; recoverySeedRef: string; recoverySeedSha256: string };

export type FleetHostCommand =
  | (FleetRemoteCommandBase & { action: "provision"; release: FleetRegistryRelease; seedRef: string; seedSha256: string; workspaceSlug: string; createdAt: string })
  | (FleetRemoteCommandBase & { action: "resume"; seedRef: string; seedSha256: string })
  | (FleetRemoteCommandBase & { action: "suspend" | "retain" | "purge" })
  | (FleetRemoteCommandBase & { action: "upgrade"; release: FleetRegistryRelease })
  | (FleetRemoteCommandBase & { action: "recover"; sourceOperationId: string } & FleetRecoveryMaterial)
  | (FleetRemoteCommandBase & { action: "rollback"; sourceOperationId: string })
  | (FleetMaintenanceCommandBase & { action: "init" | "migrate-registry" })
  | (FleetMaintenanceCommandBase & { action: "users" | "providers"; workspaceId: string });

export interface FleetCommandIdentity {
  command: FleetHostCommand;
  inputSha256: string;
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const semverPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const commonFields = ["version", "kind", "operationId", "hostId", "generation", "action", "expectedRevision"];

function invalid(): never { throw new Error("Invalid fleet command input"); }

const replayConflict = new Error("Fleet command identity conflict");

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const owned: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
    owned[key] = descriptor.value;
  }
  return owned;
}

function shape(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const record = object(value);
  const keys = Object.keys(record);
  if (keys.length !== fields.length || fields.some((key) => !Object.hasOwn(record, key))) invalid();
  return record;
}

function integer(value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) invalid();
  return value;
}

function array(value: unknown, minimum: number, maximum: number): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid();
  const length = integer(Object.getOwnPropertyDescriptor(value, "length")?.value, minimum, maximum);
  if (Reflect.ownKeys(value).length !== length + 1) invalid();
  const owned: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
    owned[index] = descriptor.value;
  }
  return owned;
}

function text(value: unknown, maximum: number): string {
  if (typeof value !== "string" || !value || value.length > maximum) invalid();
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) invalid();
  }
  return value;
}

function uuid(value: unknown): string {
  const result = text(value, 36);
  if (!uuidPattern.test(result)) invalid();
  return result;
}

function sha256(value: unknown): string {
  const result = text(value, 64);
  if (!sha256Pattern.test(result)) invalid();
  return result;
}

function release(value: unknown): FleetRegistryRelease {
  const record = shape(value, ["version", "sourceCommit", "buildId", "architecture", "url", "sha256", "bytes", "dataSchema", "readableSchemas"]);
  const version = text(record.version, 128);
  const sourceCommit = text(record.sourceCommit, 40);
  const buildId = text(record.buildId, 128);
  if (!semverPattern.test(version) || !/^[0-9a-f]{40}$/.test(sourceCommit) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(buildId)) invalid();
  if (record.architecture !== "arm64" && record.architecture !== "x64") invalid();
  const address = text(record.url, 2048);
  const parsed = new URL(address);
  if (!address.startsWith("https://") || /[\s?#\\]/.test(address) || parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) invalid();
  if (decodeURIComponent(parsed.pathname).split("/").some((segment) => segment.toLowerCase() === "latest")) invalid();
  const dataSchema = integer(record.dataSchema, 1);
  const readableSchemas = array(record.readableSchemas, 1, 64).map((schema) => integer(schema, 1));
  if (new Set(readableSchemas).size !== readableSchemas.length || !readableSchemas.includes(dataSchema)) invalid();
  return { version, sourceCommit, buildId, architecture: record.architecture, url: address, sha256: sha256(record.sha256),
    bytes: integer(record.bytes, 1), dataSchema, readableSchemas };
}

function rawObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 256 * 1024) invalid();
  let cursor = 0;
  const whitespace = () => { while (cursor < raw.length && /[\t\n\r ]/.test(raw[cursor]!)) cursor++; };
  const string = (): string => {
    const start = cursor++;
    while (cursor < raw.length) {
      const char = raw[cursor++]!;
      if (char === '"') return JSON.parse(raw.slice(start, cursor)) as string;
      if (char === "\\") cursor++;
    }
    invalid();
  };
  const value = (depth: number): void => {
    whitespace();
    const char = raw[cursor];
    if (char === "{" || char === "[") {
      if (depth >= 32) invalid();
      cursor++;
      whitespace();
      const closing = char === "{" ? "}" : "]";
      if (raw[cursor] === closing) { cursor++; return; }
      const keys = new Set<string>();
      for (;;) {
        if (char === "{") {
          if (raw[cursor] !== '"') invalid();
          const key = string();
          if (keys.has(key)) invalid();
          keys.add(key);
          whitespace();
          if (raw[cursor++] !== ":") invalid();
        }
        value(depth + 1);
        whitespace();
        if (raw[cursor] === closing) { cursor++; return; }
        if (raw[cursor++] !== ",") invalid();
        whitespace();
      }
    }
    if (char === '"') { string(); return; }
    const start = cursor;
    while (cursor < raw.length && !/[\t\n\r ,}\]]/.test(raw[cursor]!)) cursor++;
    if (!/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$/.test(raw.slice(start, cursor))) invalid();
  };
  value(0);
  whitespace();
  if (cursor !== raw.length) invalid();
  return object(JSON.parse(raw));
}

function validatedCommand(value: unknown): FleetHostCommand {
  const record = object(value);
  const base: FleetCommandBase = { version: 1, operationId: uuid(record.operationId), hostId: uuid(record.hostId), generation: uuid(record.generation),
    expectedRevision: integer(record.expectedRevision, record.kind === "maintenance" && record.action === "init" ? 0 : 1) };
  if (record.version !== 1) invalid();
  if (record.kind === "remote") {
    const singleTarget = ["provision", "resume", "suspend", "retain", "purge"].includes(record.action as string);
    const workspaceIds = array(record.workspaceIds, 1, singleTarget ? 1 : 1000).map(uuid);
    if (new Set(workspaceIds).size !== workspaceIds.length) invalid();
    const remote: FleetRemoteCommandBase = { ...base, kind: "remote", workspaceIds };
    if (record.action === "provision" || record.action === "resume") {
      shape(record, [...commonFields, "workspaceIds", "seedRef", "seedSha256", ...(record.action === "provision" ? ["release", "workspaceSlug", "createdAt"] : [])]);
      const seedRef = text(record.seedRef, 96);
      if (!/^[A-Za-z0-9_-]+$/.test(seedRef)) invalid();
      const seedSha256 = sha256(record.seedSha256);
      if (record.action === "resume") return { ...remote, action: "resume", seedRef, seedSha256 };
      const workspaceSlug = text(record.workspaceSlug, 31), createdAt = text(record.createdAt, 24);
      if (!/^[a-z][a-z0-9-]{1,30}$/.test(workspaceSlug) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt)
        || !Number.isFinite(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt) invalid();
      return { ...remote, action: "provision", release: release(record.release), seedRef, seedSha256, workspaceSlug, createdAt };
    }
    if (record.action === "suspend" || record.action === "retain" || record.action === "purge") {
      shape(record, [...commonFields, "workspaceIds"]);
      return { ...remote, action: record.action };
    }
    if (record.action === "upgrade") {
      shape(record, [...commonFields, "workspaceIds", "release"]);
      return { ...remote, action: "upgrade", release: release(record.release) };
    }
    if (record.action === "recover" || record.action === "rollback") {
      const observed = record.action === "recover" && Object.hasOwn(record, "sourceObservationSha256");
      const seeded = record.action === "recover" && (Object.hasOwn(record, "recoverySeedRef") || Object.hasOwn(record, "recoverySeedSha256"));
      shape(record, [...commonFields, "workspaceIds", "sourceOperationId", ...(observed ? ["sourceObservationSha256"] : []), ...(seeded ? ["recoverySeedRef", "recoverySeedSha256"] : [])]);
      const sourceOperationId = uuid(record.sourceOperationId);
      if (sourceOperationId === base.operationId) invalid();
      if (seeded && (!observed || base.expectedRevision !== 2 || workspaceIds.length !== 1)) invalid();
      if (record.action === "recover") return seeded
        ? { ...remote, action: "recover", sourceOperationId, sourceObservationSha256: sha256(record.sourceObservationSha256),
          recoverySeedRef: uuid(record.recoverySeedRef), recoverySeedSha256: sha256(record.recoverySeedSha256) }
        : { ...remote, action: "recover", sourceOperationId, ...(observed ? { sourceObservationSha256: sha256(record.sourceObservationSha256) } : {}) };
      return { ...remote, action: "rollback", sourceOperationId };
    }
    invalid();
  }
  if (record.kind !== "maintenance") invalid();
  const localInputFile = text(record.localInputFile, 4096);
  if (localInputFile !== `/run/openmausbot/inputs/${base.operationId}.json`) invalid();
  const maintenance: FleetMaintenanceCommandBase = { ...base, kind: "maintenance", localInputFile, localInputSha256: sha256(record.localInputSha256) };
  if (record.action === "init" || record.action === "migrate-registry") {
    shape(record, [...commonFields, "localInputFile", "localInputSha256"]);
    return { ...maintenance, action: record.action };
  }
  if (record.action === "users" || record.action === "providers") {
    shape(record, [...commonFields, "workspaceId", "localInputFile", "localInputSha256"]);
    return { ...maintenance, action: record.action, workspaceId: uuid(record.workspaceId) };
  }
  invalid();
}

export function parseFleetHostCommand(raw: string): FleetHostCommand {
  try { return validatedCommand(rawObject(raw)); } catch { invalid(); }
}

export function fingerprintFleetCommand(command: unknown): string {
  try { return fleetCommandDigest(validatedCommand(command)); } catch { invalid(); }
}

export function createFleetCommandIdentity(command: unknown): FleetCommandIdentity {
  try {
    const owned = validatedCommand(command);
    return { command: owned, inputSha256: fleetCommandDigest(owned) };
  } catch { invalid(); }
}

export function assertFleetCommandReplay(identity: unknown, command: unknown): FleetCommandIdentity {
  try {
    const record = shape(identity, ["command", "inputSha256"]);
    const original = validatedCommand(record.command);
    const inputSha256 = sha256(record.inputSha256);
    if (fleetCommandDigest(original) !== inputSha256) invalid();
    const incoming = validatedCommand(command);
    if (fleetCommandDigest(incoming) !== inputSha256 || canonicalFleetJSON(incoming) !== canonicalFleetJSON(original)) throw replayConflict;
    return { command: original, inputSha256 };
  } catch (error) {
    if (error === replayConflict) throw new Error("Fleet command identity conflict");
    invalid();
  }
}
