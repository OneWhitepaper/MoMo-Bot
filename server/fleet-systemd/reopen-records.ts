import { createHash } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import { z } from "zod";
import { readFleetProvisionRootFile } from "../fleet-provision-assets.ts";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const pid = z.number().int().min(2).max(2147483647);
const start = z.string().regex(/^[1-9][0-9]{0,19}$/u);
const requestSchema = z.strictObject({ schemaVersion: z.literal(1), installationId: uuid, previousParentSha256: digest, purpose: z.enum(["recover", "diagnostic"]).optional() });
const installationSchema = z.strictObject({
  format: z.literal("momo.fleet.systemd-install"), version: z.literal(1), installationId: uuid,
  pins: z.record(z.string().min(1).max(256), digest).refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 256),
  hostId: uuid, generation: uuid, registrySha256: digest, bootstrapSha256: digest,
  ancestry: z.array(z.string().regex(/^[0-9]+:[1-9][0-9]*:[1-9][0-9]*:0:0$/u)).length(10),
});
const originalAdmissionSchema = z.strictObject({
  format: z.literal("momo.fleet.systemd-parent"), version: z.literal(1), installationId: uuid, boot: uuid,
  pid, start, pinsSha256: digest,
  manager: z.strictObject({ unit: z.literal("momo-fleet-parent.service"), mainPid: pid,
    invocation: z.string().regex(/^[0-9a-f]{32}$/u).refine(value => value !== "0".repeat(32)),
    cgroup: z.literal("/system.slice/momo-fleet-parent.service"), peerPid: z.literal(1) }),
  helperPid: pid, helperStart: start,
});
const admissionSchema = z.discriminatedUnion("version", [originalAdmissionSchema,
  originalAdmissionSchema.extend({ version: z.literal(2), previousParentSha256: digest }),
  originalAdmissionSchema.extend({ version: z.literal(3), previousParentSha256: digest, selectorSha256: digest })])
  .refine(value => value.manager.mainPid === value.pid && value.helperPid !== value.pid);
const measurementSchema = z.strictObject({
  schemaVersion: z.literal(1), hostId: uuid, generation: uuid, classification: z.enum(["empty", "pending-provision", "pending-recovery"]),
  revision: z.union([z.literal(1), z.literal(2), z.literal(3)]), registrySha256: digest, bootstrapSha256: digest,
  jobs: z.array(z.strictObject({ operationId: uuid, sha256: digest })).max(2), sourceOperationId: uuid.nullable(),
}).refine(value => value.classification === "empty"
  ? value.revision === 1 && value.jobs.length === 0 && value.sourceOperationId === null
  : value.classification === "pending-provision" ? value.revision === 2 && value.jobs.length === 1 && value.jobs[0]!.operationId === value.sourceOperationId
  : value.revision !== 1 && value.jobs.length === 2 && value.jobs[0]!.operationId === value.sourceOperationId && value.jobs[1]!.operationId !== value.sourceOperationId);
const rebindSchema = z.strictObject({
  format: z.literal("momo.fleet.systemd-rebind"), version: z.literal(1), phase: z.enum(["prepared", "committed"]), installationId: uuid, boot: uuid,
  previousParent: admissionSchema, previousParentSha256: digest, nextParent: admissionSchema, nextParentSha256: digest,
  measurement: measurementSchema,
}).refine(value => {
  const previous = value.previousParent, next = value.nextParent;
  return previous.installationId === value.installationId && next.installationId === value.installationId
    && previous.boot === value.boot && next.boot === value.boot && previous.pinsSha256 === next.pinsSha256
    && next.version !== 1 && next.previousParentSha256 === value.previousParentSha256
    && previous.manager.invocation !== next.manager.invocation && (previous.pid !== next.pid || previous.start !== next.start)
    && (previous.helperPid !== next.helperPid || previous.helperStart !== next.helperStart)
    && admissionDigest(previous) === value.previousParentSha256 && admissionDigest(next) === value.nextParentSha256;
});

export type FleetReopenRequest = z.infer<typeof requestSchema>;
export type FleetParentAdmission = z.infer<typeof admissionSchema>;
export type FleetExistingMeasurement = z.infer<typeof measurementSchema>;
export type FleetParentRebind = z.infer<typeof rebindSchema>;
export type FleetExistingInstallation = z.infer<typeof installationSchema>;
const invalid = () => Object.assign(new Error("Fleet existing installation record unavailable"), { code: "invalid_reopen_record" });
const admissionDigest = (value: FleetParentAdmission) => createHash("sha256").update(JSON.stringify(value) + "\n").digest("hex");
const bytePrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (key: string) => Object.getOwnPropertyDescriptor(bytePrototype, key)!.get!;
const backing = getter("buffer"), offset = getter("byteOffset"), length = getter("byteLength");
const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")!.get!;
const detached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")!.get!;

function frozen<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

function parse<T>(input: Buffer, maximum: number, schema: z.ZodType<T>): T {
  try {
    if (types.isProxy(input) || !Buffer.isBuffer(input)) throw invalid();
    const buffer = backing.call(input) as ArrayBuffer, size = length.call(input) as number;
    if (!types.isArrayBuffer(buffer) || resizable.call(buffer) || detached.call(buffer) || size === 0 || size > maximum) throw invalid();
    const bytes = Buffer.from(new Uint8Array(buffer, offset.call(input) as number, size));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value = schema.parse(JSON.parse(text));
    if (!bytes.equals(Buffer.from(JSON.stringify(value) + "\n"))) throw invalid();
    return frozen(value);
  } catch { throw invalid(); }
}

export const parseFleetReopenRequest = (bytes: Buffer): FleetReopenRequest => parse(bytes, 512, requestSchema);
export const parseFleetParentAdmission = (bytes: Buffer): FleetParentAdmission => parse(bytes, 4096, admissionSchema);
export const parseFleetParentRebind = (bytes: Buffer): FleetParentRebind => parse(bytes, 16384, rebindSchema);
export const parseFleetExistingInstallation = (bytes: Buffer): FleetExistingInstallation => parse(bytes, 65536, installationSchema);

export const fleetReopenSelectorDigest = (request: FleetReopenRequest) => createHash("sha256").update(JSON.stringify(request) + "\n").digest("hex");

export function validateFleetWorkerSelector(active: FleetParentAdmission, request: FleetReopenRequest): void {
  if (active.version === 1 || request.installationId !== active.installationId || request.previousParentSha256 !== active.previousParentSha256
    || (active.version === 2 ? request.purpose !== undefined : fleetReopenSelectorDigest(request) !== active.selectorSha256)) throw invalid();
}

export function validateFleetReopenSelection(request: FleetReopenRequest, previous: FleetParentAdmission, currentBoot: string): void {
  if (request.installationId !== previous.installationId || request.previousParentSha256 !== admissionDigest(previous) || previous.boot !== currentBoot) throw invalid();
}

export function validateFleetParentRebindHistory(previous: FleetParentAdmission, prior: FleetParentRebind | null): void {
  if (prior === null ? previous.version !== 1 : prior.phase !== "committed" || !isDeepStrictEqual(prior.nextParent, previous)) throw invalid();
}

export async function readFleetReopenRequest(): Promise<FleetReopenRequest | null> {
  if (arguments.length) throw invalid();
  try { return parseFleetReopenRequest(await readFleetProvisionRootFile("/etc/momo-fleet-bootstrap/reopen.json", 512, [0o400n])); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw invalid(); }
}
