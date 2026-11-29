import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalFleetJSON } from "./fleet-command-fingerprint.ts";

export const fleetJobUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const safeInteger = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const repository = "https://github.com/OneWhitepaper/MoMo-Bot/releases/download";
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const action = z.enum(["provision", "suspend", "resume", "retain", "purge", "upgrade", "recover", "rollback"]);
const releaseSchema = z.strictObject({
  version: z.string().max(128).regex(versionPattern),
  sourceCommit: z.string().regex(/^[0-9a-f]{40}$/u),
  buildId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),
  architecture: z.enum(["arm64", "x64"]),
  url: z.string().max(512),
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  bytes: safeInteger,
  dataSchema: safeInteger,
  readableSchemas: z.array(safeInteger).min(1).max(64),
}).refine(value => value.url === `${repository}/momo-v${value.version}/momobot-${value.version}-linux-${value.architecture}.tar.gz`
  && value.readableSchemas.includes(value.dataSchema) && new Set(value.readableSchemas).size === value.readableSchemas.length);
export const fleetJobInputSchema = z.strictObject({
  requestId: fleetJobUuid,
  hostId: fleetJobUuid,
  action,
  workspaceIds: z.array(fleetJobUuid).min(1).max(1000),
  expectedRevision: safeInteger,
  release: releaseSchema.optional(),
  sourceOperationId: fleetJobUuid.optional(),
  sourceObservationSha256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
}).refine(value => {
  const needsRelease = value.action === "provision" || value.action === "upgrade";
  const needsSource = value.action === "recover" || value.action === "rollback";
  return new Set(value.workspaceIds).size === value.workspaceIds.length
    && (needsSource || value.action === "upgrade" || value.workspaceIds.length === 1)
    && (needsRelease === Object.hasOwn(value, "release")) && (needsSource === Object.hasOwn(value, "sourceOperationId"))
    && (!needsRelease || value.release !== undefined) && (!needsSource || value.sourceOperationId !== undefined)
    && (!Object.hasOwn(value, "sourceObservationSha256") || value.action === "recover" && value.sourceObservationSha256 !== undefined);
});

export type FleetJobInput = z.infer<typeof fleetJobInputSchema>;

export function encodeFleetRegistration(raw: unknown): { input: FleetJobInput; payload: string; digest: string } | null {
  const result = fleetJobInputSchema.safeParse(raw);
  if (!result.success) return null;
  const payload = canonicalFleetJSON(result.data);
  if (Buffer.byteLength(payload, "utf8") > 256 * 1024) return null;
  const digest = createHash("sha256").update("momo.fleet.registration.v1\n").update(payload).digest("hex");
  return { input: result.data, payload, digest };
}

export function fleetCommandFromRegistration(input: FleetJobInput, operationId: string, generation: string) {
  const { hostId, action, workspaceIds, expectedRevision, release, sourceOperationId, sourceObservationSha256 } = input;
  if (action === "provision" || action === "resume") return null;
  return { version: 1, kind: "remote", hostId, generation, operationId, action, workspaceIds, expectedRevision,
    ...(release ? { release } : {}), ...(sourceOperationId ? { sourceOperationId } : {}),
    ...(sourceObservationSha256 ? { sourceObservationSha256 } : {}) } as const;
}
