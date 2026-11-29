import { createHash } from "node:crypto";
import { types } from "node:util";
import { z } from "zod";
import { canonicalFleetJSON } from "./fleet-command-fingerprint.ts";
import { fleetJobUuid } from "./fleet-registration.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const credentialRevision = z.number().int().min(1).max(2_147_483_647);
const timestamp = z.iso.datetime({ precision: 3 }).refine(value => new Date(value).toISOString() === value);
const origin = z.string().max(300).refine(value => {
  try { const url = new URL(value); return url.protocol === "https:" && url.origin === value; } catch { return false; }
});
const publicIdentity = { workspaceSlug: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/u), publicOrigin: origin, createdAt: timestamp };
const sourceIdentity = { sourceOperationId: fleetJobUuid, sourceObservationSha256: digest, sourceClaimId: fleetJobUuid,
  sourceInputDigest: digest, sourceCommandDigest: digest, sourcePublicationSha256: digest };

export const fleetRecoverySeedInputSchema = z.strictObject({ kind: z.literal("recover_deliver"), claimId: fleetJobUuid,
  inputDigest: digest, workspaceId: fleetJobUuid, sourceOperationId: fleetJobUuid, sourceObservationSha256: digest });

/** New pending material is bound to its recover claim and frozen provision source. createdAt is the original provision time; no field attests installation. */
export const fleetRecoverySeedMetadataSchema = z.strictObject({ schemaVersion: z.literal(1), hostId: fleetJobUuid, generation: fleetJobUuid,
  credentialRevision, jobId: fleetJobUuid, claimId: fleetJobUuid, inputDigest: digest, expectedRevision: z.literal(2), ...sourceIdentity,
  provision: z.strictObject({ bindingId: fleetJobUuid, workspaceId: fleetJobUuid, credentialRef: fleetJobUuid,
    revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), ...publicIdentity }),
});
export type FleetRecoverySeedMetadata = z.infer<typeof fleetRecoverySeedMetadataSchema>;
export const fleetRecoverySeedExpectationSchema = z.strictObject({ hostId: fleetJobUuid, generation: fleetJobUuid, credentialRevision,
  leaseExpiresAt: timestamp, sourceClaimId: fleetJobUuid, sourceInputDigest: digest, sourceCommandDigest: digest, sourcePublicationSha256: digest, ...publicIdentity });
export type FleetRecoverySeedExpectation = z.infer<typeof fleetRecoverySeedExpectationSchema>;

export const fleetRecoverySeedDeliverySchema = z.strictObject({ status: z.literal("recovery_delivered"), metadata: fleetRecoverySeedMetadataSchema,
  materialSha256: digest, token: z.string().regex(/^momo_runtime_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u), expiresAt: timestamp });
export type FleetRecoverySeedDelivery = z.infer<typeof fleetRecoverySeedDeliverySchema>;

export function copyFleetRecoverySeedData(value: unknown, depth = 0): unknown {
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
  if (!value || typeof value !== "object" || depth > 3 || types.isProxy(value)) throw new Error("Invalid recovery seed data");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Invalid recovery seed data");
  const result: Record<string, unknown> = Object.create(null), keys = Reflect.ownKeys(value);
  if (keys.length > 24) throw new Error("Invalid recovery seed data");
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !field?.enumerable || !("value" in field)) throw new Error("Invalid recovery seed data");
    result[key] = copyFleetRecoverySeedData(field.value, depth + 1);
  }
  return result;
}

export function encodeFleetRecoverySeedMetadata(raw: unknown): { metadata: FleetRecoverySeedMetadata; payload: string; digest: string } | null {
  try {
    const parsed = fleetRecoverySeedMetadataSchema.safeParse(copyFleetRecoverySeedData(raw));
    if (!parsed.success) return null;
    const payload = canonicalFleetJSON(parsed.data);
    return { metadata: parsed.data, payload, digest: createHash("sha256").update("momo.fleet.recovery-seed.v1\n").update(payload).digest("hex") };
  } catch { return null; }
}
