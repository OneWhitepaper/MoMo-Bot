import { createHash } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import { inspectFleetRegistryImport, parseFleetRegistryV2, type FleetRegistryAccount } from "./fleet-registry.ts";

export interface FleetBootstrap {
  readonly format: "openmausbot.fleet.bootstrap";
  readonly version: 1;
  readonly bootstrapId: string;
  readonly phase: "prepared" | "committed";
  readonly origin: { readonly kind: "empty" } | { readonly kind: "legacy-v1"; readonly original: Uint8Array };
  readonly genesis: Uint8Array;
}

const format = "openmausbot.fleet.bootstrap";
const maximumOuterBytes = 24 * 1024 * 1024;
const maximumPayloadBytes = 8 * 1024 * 1024;
const maximumJsonDepth = 12;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const bytePrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (base: object, key: string) => Object.getOwnPropertyDescriptor(base, key)!.get!;
const bufferOf = getter(bytePrototype, "buffer");
const offsetOf = getter(bytePrototype, "byteOffset");
const sizeOf = getter(bytePrototype, "byteLength");
const resizable = getter(ArrayBuffer.prototype, "resizable");
const detached = getter(ArrayBuffer.prototype, "detached");

type Fields = Record<string, unknown>;
type WireShape = { readonly [key: string]: "string" | "integer" | WireShape };
const blobShape = { encoding: "string", byteLength: "integer", sha256: "string", data: "string" } as const;
const wireShape = {
  format: "string", version: "integer", bootstrapId: "string", phase: "string",
  origin: { kind: "string", original: blobShape }, genesis: blobShape,
} as const;

function invalid(): never { throw new Error("Invalid fleet bootstrap input"); }

function copyBytes(value: unknown, maximum: number): Uint8Array {
  if (types.isProxy(value) || !types.isUint8Array(value)) invalid();
  const size = sizeOf.call(value) as number;
  if (size > maximum) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Uint8Array.prototype && prototype !== Buffer.prototype) invalid();
  const backing = bufferOf.call(value) as ArrayBuffer;
  if (!types.isArrayBuffer(backing) || resizable.call(backing) || detached.call(backing)
    || Object.getPrototypeOf(backing) !== ArrayBuffer.prototype || Reflect.ownKeys(backing).length !== 0) invalid();
  if (Reflect.ownKeys(value).length !== size) invalid();
  return new Uint8Array(new Uint8Array(backing, offsetOf.call(value) as number, size));
}

function dataFields(value: unknown, shape: WireShape): Fields {
  if (!value || typeof value !== "object" || types.isProxy(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const fields: Fields = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !Object.hasOwn(shape, key)) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!descriptor.enumerable || !("value" in descriptor)) invalid();
    fields[key] = descriptor.value;
  }
  return fields;
}

function utf8(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) invalid();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function exactInteger(token: string, whole: string, fraction: string, exponent: string): number {
  const value = Number(token);
  if (!Number.isSafeInteger(value)) invalid();
  const coefficient = (whole + fraction).replace(/^0+/, "");
  if (!coefficient) return 0;
  const digits = String(value);
  const end = coefficient.length + Number(exponent) - fraction.length;
  if (end !== digits.length || !digits.startsWith(coefficient.slice(0, end))
    || /[^0]/.test(coefficient.slice(end)) || /[^0]/.test(digits.slice(coefficient.length))) invalid();
  return value;
}

function readWire(raw: string): Fields {
  const ws = /[\t\n\r ]*/y;
  const integer = /(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?/y;
  let cursor = 0;
  const whitespace = () => { ws.lastIndex = cursor; ws.test(raw); cursor = ws.lastIndex; };
  const text = (): string => {
    if (raw[cursor] !== '"') invalid();
    const start = cursor++;
    while (cursor < raw.length) {
      const char = raw[cursor++];
      if (char === '"') return JSON.parse(raw.slice(start, cursor)) as string;
      if (char === "\\") cursor++;
    }
    invalid();
  };
  const object = (shape: WireShape, depth: number): Fields => {
    if (depth > maximumJsonDepth || raw[cursor++] !== "{") invalid();
    const result: Fields = Object.create(null);
    whitespace();
    if (raw[cursor] === "}") { cursor++; return result; }
    for (;;) {
      const key = text();
      if (!Object.hasOwn(shape, key) || Object.hasOwn(result, key)) invalid();
      whitespace();
      if (raw[cursor++] !== ":") invalid();
      whitespace();
      const rule = shape[key];
      if (rule === "string") result[key] = text();
      else if (rule === "integer") {
        integer.lastIndex = cursor;
        const token = integer.exec(raw);
        if (!token) invalid();
        cursor = integer.lastIndex;
        result[key] = exactInteger(token[0], token[1]!, token[2] ?? "", token[3] ?? "0");
      } else result[key] = object(rule, depth + 1);
      whitespace();
      const delimiter = raw[cursor++];
      if (delimiter === "}") return result;
      if (delimiter !== ",") invalid();
      whitespace();
    }
  };
  whitespace();
  const result = object(wireShape, 1);
  whitespace();
  if (cursor !== raw.length) invalid();
  return result;
}

function sha256(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

function decodeBlob(value: unknown): Uint8Array {
  const blob = dataFields(value, blobShape);
  const { encoding, byteLength, sha256: claimedDigest, data } = blob;
  if (encoding !== "base64" || typeof byteLength !== "number" || !Number.isSafeInteger(byteLength)
    || byteLength < 1 || byteLength > maximumPayloadBytes || typeof claimedDigest !== "string"
    || claimedDigest.length !== 64 || !digest.test(claimedDigest) || typeof data !== "string"
    || data.length !== 4 * Math.ceil(byteLength / 3)) invalid();
  const padding = (3 - byteLength % 3) % 3;
  const body = data.length - padding;
  if (data.slice(body) !== "=".repeat(padding) || /[^A-Za-z0-9+/]/.test(data.slice(0, body))) invalid();
  const decoded = Buffer.from(data, "base64");
  if (decoded.length !== byteLength || decoded.toString("base64") !== data || sha256(decoded) !== claimedDigest) invalid();
  return new Uint8Array(decoded);
}

function encodeBlob(bytes: Uint8Array) {
  return {
    encoding: "base64", byteLength: bytes.byteLength, sha256: sha256(bytes),
    data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
  };
}

function validateGenesis({ genesis, origin }: FleetBootstrap): void {
  const registry = parseFleetRegistryV2(utf8(genesis));
  const workspaces = Object.values(registry.workspaces);
  if (registry.revision !== 1 || registry.recoveryRequiredJobId !== null || workspaces.some((row) => row.activeJobId !== null)) invalid();
  if (origin.kind === "empty") {
    if (workspaces.length || registry.tombstones.length) invalid();
    return;
  }
  const workspaceIds: Record<string, string> = Object.create(null);
  const accounts: FleetRegistryAccount[] = [];
  for (const { reservation: { slug, workspaceId, unixUser, uid, gid, home } } of workspaces) {
    workspaceIds[slug] = workspaceId;
    accounts.push({ name: unixUser, uid, gid, home });
  }
  const { hostId, generation, nextUid } = registry;
  const result = inspectFleetRegistryImport({ raw: utf8(origin.original), hostId, generation, workspaceIds, accounts, nextUid });
  if (result.status !== "ready" || !isDeepStrictEqual(result.registry, registry)) invalid();
}

function bootstrap(fields: Fields, readBytes: (value: unknown) => Uint8Array): FleetBootstrap {
  const { bootstrapId, phase } = fields;
  if (fields.format !== format || fields.version !== 1 || typeof bootstrapId !== "string"
    || bootstrapId.length !== 36 || !uuid.test(bootstrapId) || (phase !== "prepared" && phase !== "committed")) invalid();
  const origin = dataFields(fields.origin, wireShape.origin);
  let ownedOrigin: FleetBootstrap["origin"];
  if (origin.kind === "empty" && !Object.hasOwn(origin, "original")) ownedOrigin = { kind: "empty" };
  else if (origin.kind === "legacy-v1") ownedOrigin = { kind: "legacy-v1", original: readBytes(origin.original) };
  else invalid();
  const result = { format, version: 1, bootstrapId, phase, origin: ownedOrigin, genesis: readBytes(fields.genesis) } as const;
  validateGenesis(result);
  return result;
}

export function parseFleetBootstrap(bytes: Uint8Array): FleetBootstrap {
  try {
    return bootstrap(readWire(utf8(copyBytes(bytes, maximumOuterBytes))), decodeBlob);
  } catch { invalid(); }
}

export function serializeFleetBootstrap(input: FleetBootstrap): string {
  try {
    const { bootstrapId, phase, origin, genesis } = bootstrap(dataFields(input, wireShape), (bytes) => copyBytes(bytes, maximumPayloadBytes));
    return JSON.stringify({
      format, version: 1, bootstrapId, phase,
      origin: origin.kind === "empty" ? { kind: "empty" } : { kind: "legacy-v1", original: encodeBlob(origin.original) },
      genesis: encodeBlob(genesis),
    });
  } catch { invalid(); }
}
