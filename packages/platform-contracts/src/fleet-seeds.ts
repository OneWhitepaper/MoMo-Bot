import { z } from "zod";
import { fleetJobUuid } from "./fleet-registration.ts";
import { fleetRecoverySeedInputSchema, type FleetRecoverySeedDelivery } from "./fleet-recovery-seed.ts";

const fields = { claimId: fleetJobUuid, inputDigest: z.string().regex(/^[0-9a-f]{64}$/u), workspaceId: fleetJobUuid };
export const fleetSeedInput = z.discriminatedUnion("kind", [
  z.strictObject({ ...fields, kind: z.literal("deliver") }),
  z.strictObject({ ...fields, kind: z.literal("ack"), credentialRef: fleetJobUuid, bindingId: fleetJobUuid }),
  fleetRecoverySeedInputSchema,
]);
export type FleetSeedInput = z.infer<typeof fleetSeedInput>;

/** Stable workspace UUID and separately verified slug are installed as distinct runtime identities. */
export interface FleetRuntimeProvisioning {
  bindingId: string;
  workspaceId: string;
  workspaceSlug: string;
  publicOrigin: string;
  credentialRef: string;
  revision: number;
  createdAt: string;
}

/** Delivery is replayable by the same leased host until expiry or ack. Ack destroys delivery ciphertext and never activates the workspace. */
export type FleetSeedResult = { status: "delivered"; provision: FleetRuntimeProvisioning; token: string; expiresAt: string }
  | { status: "acknowledged"; credentialRef: string } | FleetRecoverySeedDelivery;

export function fleetSeedJobId(path: string): string | undefined {
  const match = /^\/api\/platform\/v1\/internal\/fleet\/jobs\/([^/]+)\/seed$/u.exec(path);
  return match && fleetJobUuid.safeParse(match[1]).success ? match[1] : undefined;
}
