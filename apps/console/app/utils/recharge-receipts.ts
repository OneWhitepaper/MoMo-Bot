const unsignedInteger = /^(?:0|[1-9][0-9]{0,18})$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const utcTime = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z$/
const integerFormatter = new Intl.NumberFormat('zh-CN')

export const rechargeMethodLabels = { alipay: '支付宝', wxpay: '微信支付' } as const
export const rechargeStateLabels = {
  awaiting_payment: '等待付款',
  checking_payment: '正在核对支付',
  paid_credit_pending: '已确认收款，额度待到账',
  credited: '额度已到账',
  closed_unpaid: '已关闭，未付款',
  closed_without_credit: '未发放额度（已记录外部退款或拒付损失）',
} as const
export const rechargeResolutionLabels = {
  none: null, under_review: '订单正在审核', funds_return_recorded: '已记录外部退款',
  dispute_loss_recorded: '已记录拒付损失', resolved_no_return: '审核结束，未记录外部退款或拒付损失',
} as const
export const rechargeRecoveryLabels = {
  not_required: null, review_required: '额度追回审核中', due: '额度待追回', recovered: '额度已追回', written_off: '待追回额度已核销',
} as const

export interface RechargeReceipt {
  receiptId: string
  offerId: string
  method: keyof typeof rechargeMethodLabels
  currency: 'CNY'
  amountMinor: string
  quotaUnits: string
  state: keyof typeof rechargeStateLabels
  createdAt: string
  paidAt: string | null
  creditedAt: string | null
  canResume: boolean
  resolution: keyof typeof rechargeResolutionLabels
  recovery: keyof typeof rechargeRecoveryLabels
  recordedReturnMinor: string
}

export interface RechargeReceiptPage {
  items: RechargeReceipt[]
  nextCursor: string | null
}

export type RechargeRead = { accountId: string } & (
  | { status: 'loading' | 'forbidden' | 'not_found' | 'inactive' | 'unavailable' }
  | { status: 'ready'; data: unknown }
)

export function isRechargeId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value) && value !== '00000000-0000-0000-0000-000000000000'
}

export const rechargeReceiptsEnabled = (value: unknown) => value === true || value === 'true'
export const isRechargePage = (path: string) => path === '/billing/recharge' || path.startsWith('/billing/recharge/')

export function rechargeLoginPath(path: string, account: unknown): string {
  const receiptId = path.slice('/billing/recharge/'.length)
  if (path === '/billing/recharge') return isRechargeId(account) ? `${path}?account=${account}` : path
  return isRechargeId(receiptId) && isRechargeId(account) ? `/billing/recharge/${receiptId}?account=${account}` : '/billing/recharge'
}

function isUnsigned(value: unknown): value is string {
  return typeof value === 'string' && unsignedInteger.test(value)
}

export function formatRechargeCny(value: unknown): string | null {
  if (!isUnsigned(value)) return null
  const minor = BigInt(value)
  return `¥${integerFormatter.format(minor / 100n)}.${String(minor % 100n).padStart(2, '0')}`
}

export function isUtcTime(value: unknown): value is string {
  if (typeof value !== 'string' || !utcTime.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isKeyOf<T extends object>(map: T, value: unknown): value is Extract<keyof T, string> {
  return typeof value === 'string' && Object.hasOwn(map, value)
}

export function parseRechargeReceipt(input: unknown): RechargeReceipt | null {
  if (!isRecord(input)) return null
  const { receiptId, offerId, method, currency, amountMinor, quotaUnits, state, createdAt, paidAt, creditedAt, canResume, resolution, recovery, recordedReturnMinor } = input
  if (!isRechargeId(receiptId) || typeof offerId !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(offerId)
    || !isKeyOf(rechargeMethodLabels, method) || currency !== 'CNY' || !isUnsigned(amountMinor) || amountMinor === '0'
    || !isUnsigned(quotaUnits) || quotaUnits === '0' || !isKeyOf(rechargeStateLabels, state)
    || !isUtcTime(createdAt) || (paidAt !== null && !isUtcTime(paidAt)) || (creditedAt !== null && !isUtcTime(creditedAt))
    || typeof canResume !== 'boolean' || !isKeyOf(rechargeResolutionLabels, resolution)
    || !isKeyOf(rechargeRecoveryLabels, recovery) || !isUnsigned(recordedReturnMinor)) return null

  const recordedLoss = resolution === 'funds_return_recorded' || resolution === 'dispute_loss_recorded'
  if (recordedLoss !== (recordedReturnMinor !== '0') || BigInt(recordedReturnMinor) > BigInt(amountMinor)) return null
  if ((state === 'awaiting_payment' || state === 'closed_unpaid') && (paidAt || creditedAt)) return null
  if (state === 'credited' && (!paidAt || !creditedAt)) return null
  if (state === 'paid_credit_pending' && (!paidAt || creditedAt)) return null
  if (state === 'closed_without_credit' && (!paidAt || creditedAt || !recordedLoss || recordedReturnMinor !== amountMinor)) return null
  if (canResume && ((state !== 'awaiting_payment' && state !== 'checking_payment') || paidAt || creditedAt
    || (resolution !== 'none' && resolution !== 'resolved_no_return') || recovery !== 'not_required')) return null

  const receipt: RechargeReceipt = { receiptId, offerId, method, currency, amountMinor, quotaUnits, state, createdAt, paidAt, creditedAt, canResume, resolution, recovery, recordedReturnMinor }
  return Object.keys(input).every(key => Object.hasOwn(receipt, key)) ? receipt : null
}

export function parseRechargeReceiptPage(input: unknown): RechargeReceiptPage | null {
  if (!isRecord(input) || Object.keys(input).some(key => key !== 'items' && key !== 'nextCursor')) return null
  const { items, nextCursor } = input
  if (!Array.isArray(items) || items.length > 100) return null
  if (nextCursor !== null && (!items.length || typeof nextCursor !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(nextCursor))) return null
  const receipts: RechargeReceipt[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const receipt = parseRechargeReceipt(item)
    if (!receipt || seen.has(receipt.receiptId)) return null
    seen.add(receipt.receiptId)
    receipts.push(receipt)
  }
  return { items: receipts, nextCursor }
}

export function rechargeStateColor(receipt: RechargeReceipt): 'neutral' | 'warning' | 'success' {
  if (receipt.resolution === 'under_review' || receipt.recovery === 'due' || receipt.recovery === 'review_required' || receipt.state === 'paid_credit_pending') return 'warning'
  return receipt.state === 'credited' && (receipt.resolution === 'none' || receipt.resolution === 'resolved_no_return') ? 'success' : 'neutral'
}
