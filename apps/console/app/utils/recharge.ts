import type { RechargeAttentionItem, RechargeCase, RechargeCaseAction, RechargeCaseAttestation, RechargeCaseCommand, RechargeCaseQueueItem, RechargeMethod, RechargeOffer, RechargeOperation, RechargePage, RechargeQuote, RechargeReceipt } from '@momo/platform-contracts'
import { isRechargeId, isRecord, isUtcTime, parseRechargeReceipt, rechargeMethodLabels, rechargeRecoveryLabels } from './recharge-receipts.ts'

export const rechargeOperationsPath = '/api/platform/v1/operations/recharge'
export const rechargePathFor = (accountId: string) => `/api/platform/v1/billing-accounts/${accountId}/recharge`
export const rechargeReceiptPage = (accountId: string, receiptId: string) => isRechargeId(accountId) && isRechargeId(receiptId) ? `/billing/recharge/${receiptId}?account=${accountId}` : '/billing/recharge'
export const checkoutPathFor = (accountId: string, receiptId: string) => isRechargeId(accountId) && isRechargeId(receiptId) ? `${rechargePathFor(accountId)}/orders/${receiptId}/checkout` : null
export const isRechargeMethod = (value: unknown): value is RechargeMethod => typeof value === 'string' && Object.hasOwn(rechargeMethodLabels, value)
export const rechargeOperationErrors = {
  invalid_request: '充值请求无效，请重新获取报价。', operation_conflict: '此请求编号已使用，请查询原请求。',
  quote_expired: '报价已过期，请获取新报价。', open_order_exists: '此计费账户已有未完成订单，请查看原订单。',
  permission_denied: '当前账号无法继续这笔充值。', billing_account_not_ready: '此计费账户尚未就绪。',
  not_found: '未找到此充值订单或工单。', case_not_found: '未找到此充值工单。',
  independent_review_required: '请由另一位已授权的充值运营人员复核。', state_conflict: '工单状态已变化，请刷新后核对。',
} as const
const isOfferId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/u.test(value)
const isMoney = (value: unknown): value is string => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,8})$/u.test(value) && BigInt(value) <= 100_000_000n
const isQuota = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,15}$/u.test(value) && BigInt(value) <= 9_007_199_254_740_991n
const isCursor = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/u.test(value)
const isVersion = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const select = <T extends string>(value: unknown, values: readonly T[]): value is T => typeof value === 'string' && (values as readonly string[]).includes(value)
const exact = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => isRecord(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k))
const name = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value === value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value) && new TextEncoder().encode(value).length <= max
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,96}$/u.test(value)
const sha256 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const observed = (value: unknown): value is string => isUtcTime(value) && /\.\d{3}Z$/u.test(value) && Number(value.slice(0, 4)) >= 1970

export function parseRechargeOffers(value: unknown): { items: RechargeOffer[] } | null {
  if (!exact(value, ['items']) || !Array.isArray(value.items) || value.items.length > 50) return null
  const seen = new Set<string>(), items: RechargeOffer[] = []
  for (const item of value.items) {
    if (!exact(item, ['offerId', 'methods', 'currency', 'amountMinor', 'quotaUnits']) || !isOfferId(item.offerId) || seen.has(item.offerId) || item.currency !== 'CNY' ||
      !isMoney(item.amountMinor) || item.amountMinor === '0' || !isQuota(item.quotaUnits) || !Array.isArray(item.methods) || !item.methods.length || item.methods.length > 2 ||
      !item.methods.every(isRechargeMethod) || new Set(item.methods).size !== item.methods.length) return null
    seen.add(item.offerId)
    items.push({ offerId: item.offerId, methods: item.methods, currency: item.currency, amountMinor: item.amountMinor, quotaUnits: item.quotaUnits })
  }
  return { items }
}

export function parseRechargeQuote(value: unknown): RechargeQuote | null {
  if (!exact(value, ['quoteId', 'offerId', 'method', 'currency', 'amountMinor', 'quotaUnits', 'expiresAt']) || !isRechargeId(value.quoteId) ||
    !isOfferId(value.offerId) || !isRechargeMethod(value.method) || value.currency !== 'CNY' || !isMoney(value.amountMinor) || value.amountMinor === '0' ||
    !isQuota(value.quotaUnits) || !isUtcTime(value.expiresAt)) return null
  const { quoteId, offerId, method, currency, amountMinor, quotaUnits, expiresAt } = value
  return { quoteId, offerId, method, currency, amountMinor, quotaUnits, expiresAt }
}

export type RechargeIntent = { accountId: string; operationId: string; quoteId: string }
export const rechargeIntentKey = (actorId: string, accountId: string) => `momo:recharge-intent:${encodeURIComponent(actorId)}:${accountId}`
export function parseRechargeIntent(raw: string, accountId: string): RechargeIntent | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (!exact(value, ['accountId', 'operationId', 'quoteId']) || !isRechargeId(value.accountId) || value.accountId !== accountId ||
      !isRechargeId(value.operationId) || !isRechargeId(value.quoteId)) return null
    return { accountId, operationId: value.operationId, quoteId: value.quoteId }
  } catch { return null }
}

function validCode(value: unknown): value is string { return typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(value) }
export function parseRechargeOperation(value: unknown, expectedId?: string): { operation: RechargeOperation } | null {
  if (!exact(value, ['operation'])) return null
  const row = value.operation
  if (!exact(row, ['operationId', 'status', 'receiptId', 'errorCode']) || !isRechargeId(row.operationId) || (expectedId && row.operationId !== expectedId)) return null
  const { operationId, status, receiptId, errorCode } = row
  if (status === 'mapped' && isRechargeId(receiptId) && errorCode === null) return { operation: { operationId, status, receiptId, errorCode } }
  if (receiptId === null && (status === 'pending' && errorCode === null || (status === 'cancelled' || status === 'rejected') && validCode(errorCode))) return { operation: { operationId, status, receiptId, errorCode } }
  return null
}

export const openRechargeOrder = (receipt: RechargeReceipt) => ['awaiting_payment', 'checking_payment', 'paid_credit_pending'].includes(receipt.state)
export const caseStates = ['open', 'evidence_review', 'return_recorded', 'loss_recorded', 'closed_no_return'] as const
export const caseKinds = ['refund', 'dispute'] as const
export const caseOutcomes = ['full_return', 'partial_return', 'dispute_loss', 'no_return'] as const
export const writeOffReasons = ['policy', 'insufficient_quota_irrecoverable'] as const
export const caseStateLabels = { open: '待处理', evidence_review: '待独立复核', return_recorded: '已记录外部退款', loss_recorded: '已记录拒付损失', closed_no_return: '已记录无退款结果' } as const
export const caseOutcomeLabels = { full_return: '全额退款', partial_return: '部分退款', dispute_loss: '拒付损失', no_return: '未发生退款' } as const
export const attentionReasonLabels = { evidence_conflict: '支付凭证冲突', profile_missing: '支付配置不可用', paid_credit_overdue: '收款后尚未到账', checking_overdue: '付款核对超时' } as const
export const caseActionLabels = { submit_evidence: '提交外部凭证', approve_evidence: '独立复核凭证', propose_write_off: '提请核销', approve_write_off: '独立复核核销', retry_recovery: '重试额度追回', requery: '安排重新查单' } as const

function parseAttestation(value: unknown): RechargeCaseAttestation | null {
  if (!exact(value, ['sourceKind', 'artifactRef', 'settlementDomain', 'originalTradeNo', 'providerTradeId', 'merchantId', 'currency', 'originalAmountMinor', 'finalStatus'])) return null
  const { sourceKind, artifactRef, settlementDomain, originalTradeNo, providerTradeId, merchantId, currency, originalAmountMinor, finalStatus } = value
  if (sourceKind !== 'provider_final_record' || !opaque(artifactRef) || !name(settlementDomain, 64) || typeof originalTradeNo !== 'string' || !/^[0-9]{1,32}$/u.test(originalTradeNo) ||
    !name(providerTradeId, 128) || !name(merchantId, 64) || currency !== 'CNY' || !isMoney(originalAmountMinor) || originalAmountMinor === '0' ||
    !select(finalStatus, ['return_final', 'dispute_loss_final', 'no_return_final'] as const)) return null
  return { sourceKind, artifactRef, settlementDomain, originalTradeNo, providerTradeId, merchantId, currency, originalAmountMinor, finalStatus }
}

function parseEvidence(value: unknown): NonNullable<RechargeCase['evidence']> | null {
  if (!exact(value, ['outcome', 'evidenceId', 'digest', 'amountMinor', 'submittedBy', 'approvedBy', 'observedAt', 'attestation'])) return null
  const { outcome, evidenceId, digest, amountMinor, submittedBy, approvedBy, observedAt } = value
  const attestation = parseAttestation(value.attestation)
  if (!attestation || !select(outcome, caseOutcomes) || !opaque(evidenceId) || !sha256(digest) || !isMoney(amountMinor) ||
    !name(submittedBy, 128) || (approvedBy !== null && (!name(approvedBy, 128) || approvedBy === submittedBy)) || !observed(observedAt)) return null
  return { outcome, evidenceId, digest, amountMinor, submittedBy, approvedBy, observedAt, attestation }
}

function parseWriteOff(value: unknown): NonNullable<RechargeCase['writeOff']> | null {
  if (!exact(value, ['proposedBy', 'approvedBy', 'reason'])) return null
  const { proposedBy, approvedBy, reason } = value
  if (!name(proposedBy, 128) || (approvedBy !== null && (!name(approvedBy, 128) || approvedBy === proposedBy)) || !select(reason, writeOffReasons)) return null
  return { proposedBy, approvedBy, reason }
}

export function parseRechargeCase(value: unknown): RechargeCase | null {
  if (!exact(value, ['caseId', 'receiptId', 'kind', 'revision', 'updatedAt', 'state', 'recovery', 'evidence', 'writeOff'])) return null
  const { caseId, receiptId, kind, revision, updatedAt, state, recovery } = value
  const evidence = parseEvidence(value.evidence), writeOff = parseWriteOff(value.writeOff)
  if (!isRechargeId(caseId) || !isRechargeId(receiptId) || !select(kind, caseKinds) || !isVersion(revision) || !isUtcTime(updatedAt) ||
    !select(state, caseStates) || !select(recovery, Object.keys(rechargeRecoveryLabels) as RechargeCase['recovery'][]) ||
    (value.evidence !== null && !evidence) || (value.writeOff !== null && !writeOff)) return null
  return { caseId, receiptId, kind, revision, updatedAt, state, recovery, evidence, writeOff }
}

export function parseRechargeCases(value: unknown, receiptId: string): { items: RechargeCase[] } | null {
  if (!exact(value, ['items']) || !Array.isArray(value.items) || value.items.length > 2) return null
  const items = value.items.map(parseRechargeCase)
  if (!items.every((item): item is RechargeCase => item !== null && item.receiptId === receiptId) || new Set(items.map(x => x.kind)).size !== items.length || new Set(items.map(x => x.caseId)).size !== items.length) return null
  return { items }
}

function page<T>(value: unknown, item: (value: unknown) => T | null): RechargePage<T> | null {
  if (!exact(value, ['items', 'nextCursor']) || !Array.isArray(value.items) || value.items.length > 20 || value.nextCursor !== null && (!isCursor(value.nextCursor) || !value.items.length)) return null
  const items = value.items.map(item)
  return items.every((row): row is T => row !== null) ? { items, nextCursor: value.nextCursor } : null
}

export function parseCaseQueue(value: unknown) {
  return page<RechargeCaseQueueItem>(value, row => {
    if (!exact(row, ['accountId', 'receipt', 'case']) || !isRechargeId(row.accountId)) return null
    const receipt = parseRechargeReceipt(row.receipt), support = parseRechargeCase(row.case)
    return receipt && support?.receiptId === receipt.receiptId ? { accountId: row.accountId, receipt, case: support } : null
  })
}
export function parseRechargeAttention(value: unknown) {
  return page<RechargeAttentionItem>(value, row => {
    if (!exact(row, ['accountId', 'receipt', 'reason', 'since', 'lastVerifiedAt']) || !isRechargeId(row.accountId) || !select(row.reason, Object.keys(attentionReasonLabels) as RechargeAttentionItem['reason'][]) ||
      !isUtcTime(row.since) || (row.lastVerifiedAt !== null && !isUtcTime(row.lastVerifiedAt))) return null
    const receipt = parseRechargeReceipt(row.receipt)
    return receipt ? { accountId: row.accountId, receipt, reason: row.reason, since: row.since, lastVerifiedAt: row.lastVerifiedAt } : null
  })
}

export function parseRechargeCommand(value: unknown, expectedId?: string, expectedReceipt?: string, expectedCase?: string): { command: RechargeCaseCommand } | null {
  if (!exact(value, ['command'])) return null
  const row = value.command
  if (!exact(row, ['operationId', 'status', 'result', 'errorCode']) || !isRechargeId(row.operationId) || (expectedId && row.operationId !== expectedId)) return null
  const { operationId, status, result, errorCode } = row
  if (status === 'applied' && errorCode === null && exact(result, ['caseId', 'receiptId', 'revision', 'updatedAt']) && isRechargeId(result.caseId) && isRechargeId(result.receiptId) &&
    (!expectedReceipt || result.receiptId === expectedReceipt) && (!expectedCase || result.caseId === expectedCase) && isVersion(result.revision) && isUtcTime(result.updatedAt)) {
    const { caseId, receiptId, revision, updatedAt } = result
    return { command: { operationId, status, result: { caseId, receiptId, revision, updatedAt }, errorCode } }
  }
  if (result === null && (status === 'pending' && errorCode === null || status === 'rejected' && validCode(errorCode))) return { command: { operationId, status, result, errorCode } }
  return null
}

export function rechargeErrorDetails(value: unknown) {
  const detail = isRecord(value) && isRecord(value.error) ? value.error : null
  return detail && validCode(detail.code) ? detail.code : null
}

export function evidenceAction(input: Omit<Extract<RechargeCaseAction, { type: 'submit_evidence' }>, 'type'>): RechargeCaseAction | null {
  const { outcome, evidenceId, digest, amountMinor, observedAt } = input
  const attestation = parseAttestation(input.attestation)
  if (!attestation || !select(outcome, caseOutcomes) || !opaque(evidenceId) || !sha256(digest) || !isMoney(amountMinor) || !observed(observedAt)) return null
  const original = attestation.originalAmountMinor
  const valid = outcome === 'no_return' ? amountMinor === '0' && attestation.finalStatus === 'no_return_final'
    : outcome === 'full_return' ? amountMinor === original && attestation.finalStatus === 'return_final'
      : outcome === 'partial_return' ? BigInt(amountMinor) > 0n && BigInt(amountMinor) < BigInt(original) && attestation.finalStatus === 'return_final'
        : BigInt(amountMinor) > 0n && BigInt(amountMinor) <= BigInt(original) && attestation.finalStatus === 'dispute_loss_final'
  return valid ? { type: 'submit_evidence', outcome, evidenceId, digest, amountMinor, observedAt, attestation } : null
}

export function approvalAction(entry: RechargeCase, actor: string, artifactRef: string, digest: string): RechargeCaseAction | null {
  const evidence = entry.evidence
  if (entry.state !== 'evidence_review' || !evidence || evidence.approvedBy || evidence.submittedBy === actor || artifactRef !== evidence.attestation.artifactRef || digest !== evidence.digest) return null
  return { type: 'approve_evidence', expectedRevision: entry.revision, evidenceId: evidence.evidenceId, attestation: { sourceKind: 'provider_final_record', artifactRef, digest } }
}
