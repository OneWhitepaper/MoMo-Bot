import { createHash } from "node:crypto";
import { types } from "node:util";
import type { FleetRegistryRelease } from "./fleet-registry.ts";

const repository = "https://github.com/OneWhitepaper/MoMo-Bot/releases/download";
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const fields = ["version", "sourceCommit", "buildId", "architecture", "url", "sha256", "bytes", "dataSchema", "readableSchemas"] as const;
const pinned = new WeakSet<PinnedFleetRelease>();
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const bufferOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")!.get!;
const byteLengthOf = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
const isResizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")!.get!;

declare const pin: unique symbol;
export type PinnedFleetRelease = Readonly<Omit<FleetRegistryRelease, "readableSchemas"> & {
  readonly [pin]: true;
  readableSchemas: readonly number[];
}>;

function invalid(): never {
  throw new Error("Invalid fleet release metadata");
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function descriptorValue(object: object, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, name);
  if (!descriptor?.enumerable || !("value" in descriptor)) invalid();
  return descriptor.value;
}

function schemaList(value: unknown): readonly number[] {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid();
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value as number;
  if (length < 1 || length > 64 || Reflect.ownKeys(value).length !== length + 1) invalid();
  const schemas: number[] = [];
  for (let index = 0; index < length; index++) {
    const schema = descriptorValue(value, String(index));
    if (!positiveInteger(schema) || schemas.includes(schema)) invalid();
    schemas.push(schema);
  }
  return Object.freeze(schemas);
}

export function pinFleetRelease(input: unknown, architecture: FleetRegistryRelease["architecture"]): PinnedFleetRelease {
  if (!input || typeof input !== "object" || types.isProxy(input) || Array.isArray(input)) invalid();
  const prototype = Object.getPrototypeOf(input);
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(input).length !== fields.length) invalid();
  const [version, sourceCommit, buildId, target, url, sha256, bytes, dataSchema, rawSchemas] = fields.map((field) => descriptorValue(input, field));
  if (typeof version !== "string" || version.length > 128 || !versionPattern.test(version)
    || typeof sourceCommit !== "string" || !/^[0-9a-f]{40}$/.test(sourceCommit)
    || typeof buildId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(buildId)
    || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)
    || !positiveInteger(bytes) || !positiveInteger(dataSchema) || (target !== "arm64" && target !== "x64")) invalid();
  const readableSchemas = schemaList(rawSchemas);
  if (!readableSchemas.includes(dataSchema)) invalid();
  if (target !== architecture) throw new Error("Fleet release architecture does not match the host");
  if (url !== `${repository}/momo-v${version}/momobot-${version}-linux-${target}.tar.gz`) {
    throw new Error("Fleet release URL is not the fixed MoMo release address");
  }
  const release = Object.freeze({ version, sourceCommit, buildId, architecture: target, url, sha256, bytes, dataSchema, readableSchemas }) as PinnedFleetRelease;
  pinned.add(release);
  return release;
}

export function verifyFleetReleaseBytes(release: PinnedFleetRelease, bytes: Uint8Array): void {
  if (!pinned.has(release)) invalid();
  if (types.isUint8Array(bytes)) {
    const buffer = bufferOf.call(bytes) as ArrayBufferLike;
    if (!types.isSharedArrayBuffer(buffer) && !isResizable.call(buffer) && byteLengthOf.call(bytes) === release.bytes
      && createHash("sha256").update(bytes).digest("hex") === release.sha256) return;
  }
  throw new Error("Fleet release artifact does not match its manifest");
}
