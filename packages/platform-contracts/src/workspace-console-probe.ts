import { z } from "zod";

export const consoleProbePath = "/api/internal/momo/workspace-console";
export const consoleProbeRedeemPath = "/api/platform/v1/runtime/self/console-probes/redeem";
export const consoleProbeBodyLimit = 4_096;
export const consoleProbeJsonLimit = 64 * 1024;
export const consoleProbeCsvLimit = 2 * 1024 * 1024;
export const consoleProbeToken = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u);
const uuid = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u);
const slack = { botId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u), grantDigest: z.string().regex(/^[0-9a-f]{64}$/u) };

export const consoleProbePurpose = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("usage-open"), month }),
  z.strictObject({ kind: z.literal("usage-page"), month, snapshotId: consoleProbeToken, after: z.number().int().positive().max(5_000) }),
  z.strictObject({ kind: z.literal("usage-export"), month, snapshotId: consoleProbeToken }),
  z.strictObject({ kind: z.literal("slack-view"), ...slack }),
  z.strictObject({ kind: z.literal("slack-edit"), ...slack }),
]);
export const slackProbeResult = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("allowed"), botId: slack.botId, level: z.enum(["view", "chat", "edit"]) }),
  z.strictObject({ decision: z.literal("denied") }),
  z.strictObject({ decision: z.literal("sign_in_required") }),
]);
export const consoleProbeInput = z.strictObject({ version: z.literal(1), ticket: consoleProbeToken, nonce: consoleProbeToken });
export const consoleProbeWork = z.strictObject({
  version: z.literal(1), bindingId: uuid, workspaceId: uuid, actorId: z.string().min(1).max(256),
  deadline: z.number().int().positive(), purpose: consoleProbePurpose,
});
export type ProbeInput = z.output<typeof consoleProbeInput>;
export type ProbePurpose = z.output<typeof consoleProbePurpose>;
export type ProbeWork = z.output<typeof consoleProbeWork>;
export interface ProbeEnvelope { version: 1; bindingId: string; workspaceId: string; nonce: string; result: unknown }
export type SlackProbePurpose = Extract<ProbePurpose, { kind: "slack-view" | "slack-edit" }>;
export type SlackProbeResult = z.output<typeof slackProbeResult>;
