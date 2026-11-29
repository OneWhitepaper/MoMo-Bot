import { z } from "zod";
import { rechargeReadId, rechargeProtocol } from "./recharge-read-gateway.ts";

export const rechargeOperatorId = z.string().min(1).max(128).refine(value => value === value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value) && Buffer.byteLength(value) <= 128);
const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/u);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const amount = z.string().regex(/^(?:0|[1-9][0-9]{0,8})$/u).refine(value => BigInt(value) <= 100_000_000n);
const outcome = z.enum(["full_return", "partial_return", "dispute_loss", "no_return"]);
const reason = z.enum(["policy", "insufficient_quota_irrecoverable"]);
const observedAt = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
  .refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value && Number(value.slice(0, 4)) >= 1970);
const safeText = (max: number) => z.string().min(1).max(max).refine(value => value === value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value) && Buffer.byteLength(value) <= max);
const attestation = z.strictObject({
  sourceKind: z.literal("provider_final_record"), artifactRef: opaque, settlementDomain: safeText(64),
  originalTradeNo: z.string().regex(/^[0-9]{1,32}$/u), providerTradeId: safeText(128), merchantId: safeText(64),
  currency: z.literal("CNY"), originalAmountMinor: rechargeProtocol.amountMinor,
  finalStatus: z.enum(["return_final", "dispute_loss_final", "no_return_final"]),
});
export const rechargeCaseState = z.enum(["open", "evidence_review", "return_recorded", "loss_recorded", "closed_no_return"]);
export const rechargeCaseSchema = z.strictObject({
  caseId: rechargeReadId, receiptId: rechargeReadId, kind: z.enum(["refund", "dispute"]), revision,
  updatedAt: rechargeProtocol.utc, state: rechargeCaseState, recovery: z.enum(["not_required", "review_required", "due", "recovered", "written_off"]),
  evidence: z.strictObject({ outcome, evidenceId: opaque, digest, amountMinor: amount, submittedBy: rechargeOperatorId, approvedBy: rechargeOperatorId.nullable(), observedAt, attestation }).nullable(),
  writeOff: z.strictObject({ proposedBy: rechargeOperatorId, approvedBy: rechargeOperatorId.nullable(), reason }).nullable(),
}).refine(item => (!item.evidence?.approvedBy || item.evidence.approvedBy !== item.evidence.submittedBy) && (!item.writeOff?.approvedBy || item.writeOff.approvedBy !== item.writeOff.proposedBy));
export const rechargeCaseAction = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("submit_evidence"), outcome, evidenceId: opaque, digest, amountMinor: amount, observedAt, attestation }),
  z.strictObject({ type: z.literal("approve_evidence"), expectedRevision: revision, evidenceId: opaque,
    attestation: z.strictObject({ sourceKind: z.literal("provider_final_record"), artifactRef: opaque, digest }) }),
  z.strictObject({ type: z.literal("propose_write_off"), expectedRevision: revision, reason }),
  z.strictObject({ type: z.literal("retry_recovery"), expectedRevision: revision }),
  z.strictObject({ type: z.literal("approve_write_off"), expectedRevision: revision }),
  z.strictObject({ type: z.literal("requery"), expectedRevision: revision }),
]);
export const rechargeOpenCaseInput = z.strictObject({ operationId: rechargeReadId, kind: z.enum(["refund", "dispute"]) });
export const rechargeCaseActionInput = z.strictObject({ operationId: rechargeReadId, action: rechargeCaseAction });
export const rechargeAttentionReason = z.enum(["evidence_conflict", "profile_missing", "paid_credit_overdue", "checking_overdue"]);
