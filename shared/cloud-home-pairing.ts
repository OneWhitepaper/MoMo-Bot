import { z } from "zod";
import type { EnrolledCloudPairing } from "../packages/platform-contracts/src/cloud-home.ts";

export const enrolledCloudPairingSchema = z.object({
  bindingId: z.string().uuid(),
  generation: z.number().int().positive().safe(),
  accessEpoch: z.number().int().positive().safe(),
  userId: z.string().min(1).max(256),
  membershipVersion: z.number().int().positive().safe().nullable(),
}).strict();

export function sameCloudPairing(a: EnrolledCloudPairing, b: EnrolledCloudPairing): boolean {
  return a.bindingId === b.bindingId && a.generation === b.generation && a.accessEpoch === b.accessEpoch && a.userId === b.userId && a.membershipVersion === b.membershipVersion;
}
