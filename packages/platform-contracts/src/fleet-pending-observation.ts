import { createHash } from "node:crypto";
import { types } from "node:util";
import { z } from "zod";
import { canonicalFleetJSON } from "./fleet-command-fingerprint.ts";
import { fleetJobUuid } from "./fleet-registration.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const credentialRevisionSchema = z.number().int().min(1).max(2_147_483_647);

/** An authenticated host reports the exact first claimed provision while retaining its native store lock. This observation grants no OS or runtime authority. */
export const fleetPendingObservationInputSchema = z.strictObject({
  schemaVersion: z.literal(1),
  hostId: fleetJobUuid,
  generation: fleetJobUuid,
  sourceOperationId: fleetJobUuid,
  claimId: fleetJobUuid,
  inputDigest: digest,
  commandDigest: digest,
  workspaceId: fleetJobUuid,
  base: z.strictObject({ revision: z.literal(1), sha256: digest }),
  claim: z.strictObject({ revision: z.literal(2), sha256: digest }),
  sourcePublicationSha256: digest,
});
export type FleetPendingObservationInput = z.infer<typeof fleetPendingObservationInputSchema>;

export const fleetPendingObservationResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("observed"), observationSha256: digest,
    claim: z.strictObject({ revision: z.literal(2), sha256: digest }), replay: z.boolean() }),
  z.strictObject({ status: z.literal("blocked"), reason: z.enum(["invalid_pending_observation", "identity_conflict", "operator_required",
    "fleet_source_conflict", "fleet_observation_conflict", "fleet_revision_conflict"]) }),
]);
export type FleetPendingObservationResult = z.infer<typeof fleetPendingObservationResultSchema>;

export function fleetPendingObservationJobId(path: string): string | undefined {
  const match = /^\/api\/platform\/v1\/internal\/fleet\/jobs\/([^/]+)\/pending-observation$/u.exec(path);
  return match && fleetJobUuid.safeParse(match[1]).success ? match[1] : undefined;
}

function owned(input: unknown, depth = 0): unknown {
  if (input === null || typeof input === "string" || typeof input === "number" || typeof input === "boolean") return input;
  if (!input || typeof input !== "object" || depth > 2 || types.isProxy(input)) throw new Error("Invalid observation data");
  const prototype = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) throw new Error("Invalid observation data");
  const result: Record<string, unknown> = Object.create(null);
  const keys = Reflect.ownKeys(input);
  if (keys.length > 16) throw new Error("Invalid observation data");
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== "string" || !descriptor?.enumerable || !("value" in descriptor)) throw new Error("Invalid observation data");
    result[key] = owned(descriptor.value, depth + 1);
  }
  return result;
}

export function encodeFleetPendingObservation(raw: unknown, credentialRevision: unknown):
  { input: FleetPendingObservationInput; payload: string; digest: string } | null {
  try {
    const input = fleetPendingObservationInputSchema.safeParse(owned(raw));
    const revision = credentialRevisionSchema.safeParse(credentialRevision);
    if (!input.success || !revision.success) return null;
    const payload = canonicalFleetJSON({ credentialRevision: revision.data, input: input.data });
    return { input: input.data, payload,
      digest: createHash("sha256").update("momo.fleet.pending-observation.v1\n").update(payload).digest("hex") };
  } catch { return null; }
}
