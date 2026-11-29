/** This command records order creation intent and a native receipt mapping, never payment or wallet settlement. */
export interface RechargeOperation {
  operationId: string;
  status: "pending" | "mapped" | "rejected" | "cancelled";
  receiptId: string | null;
  errorCode: string | null;
}

export type RechargeMethod = "alipay" | "wxpay";
export type RechargeState = "awaiting_payment" | "checking_payment" | "paid_credit_pending" | "credited" | "closed_unpaid" | "closed_without_credit";
export type RechargeResolution = "none" | "under_review" | "funds_return_recorded" | "dispute_loss_recorded" | "resolved_no_return";
export type RechargeRecovery = "not_required" | "review_required" | "due" | "recovered" | "written_off";
export interface RechargeOffer { offerId: string; methods: RechargeMethod[]; currency: "CNY"; amountMinor: string; quotaUnits: string }
export interface RechargeQuote { quoteId: string; offerId: string; method: RechargeMethod; currency: "CNY"; amountMinor: string; quotaUnits: string; expiresAt: string }
/** Money is CNY fen; quota is native integer credit. Neither value is a floating point amount. */
export interface RechargeReceipt {
  receiptId: string; offerId: string; method: RechargeMethod; currency: "CNY"; amountMinor: string; quotaUnits: string;
  state: RechargeState; createdAt: string; paidAt: string | null; creditedAt: string | null; canResume: boolean;
  resolution: RechargeResolution; recovery: RechargeRecovery; recordedReturnMinor: string;
}
export type RechargeCaseState = "open" | "evidence_review" | "return_recorded" | "loss_recorded" | "closed_no_return";
export type RechargeCaseOutcome = "full_return" | "partial_return" | "dispute_loss" | "no_return";
/** This is an operator's external evidence record, not a provider-signed payment or refund confirmation. */
export interface RechargeCaseAttestation {
  sourceKind: "provider_final_record"; artifactRef: string; settlementDomain: string;
  originalTradeNo: string; providerTradeId: string; merchantId: string; currency: "CNY";
  originalAmountMinor: string; finalStatus: "return_final" | "dispute_loss_final" | "no_return_final";
}
export type RechargeCaseAction =
  | { type: "submit_evidence"; outcome: RechargeCaseOutcome; evidenceId: string; digest: string; amountMinor: string; observedAt: string; attestation: RechargeCaseAttestation }
  | { type: "approve_evidence"; expectedRevision: number; evidenceId: string; attestation: { sourceKind: "provider_final_record"; artifactRef: string; digest: string } }
  | { type: "propose_write_off"; expectedRevision: number; reason: "policy" | "insufficient_quota_irrecoverable" }
  | { type: "retry_recovery" | "approve_write_off" | "requery"; expectedRevision: number };
export interface RechargeCase {
  caseId: string; receiptId: string; kind: "refund" | "dispute"; revision: number; updatedAt: string;
  state: RechargeCaseState; recovery: RechargeRecovery;
  evidence: { outcome: RechargeCaseOutcome; evidenceId: string; digest: string; amountMinor: string; submittedBy: string; approvedBy: string | null; observedAt: string; attestation: RechargeCaseAttestation } | null;
  writeOff: { proposedBy: string; approvedBy: string | null; reason: "policy" | "insufficient_quota_irrecoverable" } | null;
}
export interface RechargeCaseQueueItem { accountId: string; receipt: RechargeReceipt; case: RechargeCase }
export interface RechargeAttentionItem {
  accountId: string; receipt: RechargeReceipt; reason: "evidence_conflict" | "profile_missing" | "paid_credit_overdue" | "checking_overdue";
  since: string; lastVerifiedAt: string | null;
}
export interface RechargePage<T> { items: T[]; nextCursor: string | null }
/** This receipt records a support operation; its revision is historical, never a current payment balance. */
export interface RechargeCaseCommand {
  operationId: string;
  status: "pending" | "applied" | "rejected";
  result: { caseId: string; receiptId: string; revision: number; updatedAt: string } | null;
  errorCode: string | null;
}
