import type { BillingKeyInput, BillingOperation, BillingUsageRecord } from '@momo/platform-contracts'

export function formatQuota(value: string | null | undefined): string {
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value)) return '暂不可读取'
  const [integer, fraction] = value.split('.')
  return `${integer!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${fraction === undefined ? '' : `.${fraction}`}`
}

export function totalQuota(records: Pick<BillingUsageRecord, 'quota'>[]): string | null {
  if (records.some(record => !/^-?\d+$/.test(record.quota))) return null
  return records.reduce((sum, record) => sum + BigInt(record.quota), 0n).toString()
}

export function operationLabel(operation: BillingOperation): string {
  if (operation.status === 'pending') return '等待核对结果'
  if (operation.status === 'failed') return '操作未完成'
  if (operation.kind === 'activate') return '已启用'
  if (operation.deliveryStatus === 'acknowledged') return '已确认交付'
  if (operation.deliveryStatus === 'revocation_pending') return '等待确认撤销'
  if (operation.deliveryStatus === 'revoked') return '已确认撤销'
  if (operation.deliveryStatus === 'available') return '等待领取密钥'
  if (operation.deliveryStatus === 'unavailable') return '密钥交付不可用'
  return '交付状态待核对'
}

export function createRequestScope() {
  let revision = 0
  return {
    invalidate() { revision++ },
    capture() { const current = revision; return () => revision === current },
  }
}

export function parseKeyIntent(value: string | null): BillingKeyInput | null {
  if (!value) return null
  try {
    const input: unknown = JSON.parse(value)
    if (!input || typeof input !== 'object') return null
    const key = input as Partial<BillingKeyInput>
    if (typeof key.operationId !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(key.operationId)
      || typeof key.name !== 'string' || typeof key.quota !== 'string' || !/^[1-9]\d*$/.test(key.quota)
      || typeof key.expiresAt !== 'string' || !Number.isFinite(Date.parse(key.expiresAt))
      || !Array.isArray(key.models) || !key.models.every(model => typeof model === 'string')
      || (key.replacesKeyId !== undefined && typeof key.replacesKeyId !== 'string')) return null
    return { operationId: key.operationId, name: key.name, quota: key.quota, expiresAt: key.expiresAt, models: [...key.models], ...(key.replacesKeyId ? { replacesKeyId: key.replacesKeyId } : {}) }
  } catch { return null }
}

function csvCell(value: string, numeric = false): string {
  const formula = /^[\p{White_Space}\p{Cc}\uFEFF]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(value)
  const safe = formula && !(numeric && /^-?\d+(?:\.\d+)?$/.test(value)) ? `'${value}` : value
  return `"${safe.replaceAll('"', '""')}"`
}

export function usageCsv(records: BillingUsageRecord[], quotaPerUnit: string): string {
  const columns = ['source', 'id', 'created_at', 'model', 'request_id', 'input_tokens', 'output_tokens', 'quota', 'quota_per_unit']
  return '\uFEFF' + [columns, ...records.map(record => ['gateway_settled', record.id, record.createdAt, record.model, record.requestId, String(record.inputTokens), String(record.outputTokens), record.quota, quotaPerUnit])].map(row => row.map((value, index) => csvCell(value, index >= 5)).join(',')).join('\r\n') + '\r\n'
}

export function keyDraftError(input: Pick<BillingKeyInput, 'name' | 'models' | 'quota' | 'expiresAt'>, now = Date.now()): string | null {
  if (!input.name.trim() || new TextEncoder().encode(input.name.trim()).length > 50 || /\p{Cc}/u.test(input.name)) return '名称须为 1–50 字节，且不能包含控制字符。'
  if (!input.models.length || input.models.length > 50 || new Set(input.models).size !== input.models.length) return '请选择 1–50 个不同的允许模型。'
  if (!/^[1-9]\d{0,9}$/.test(input.quota) || BigInt(input.quota) > 2147483647n) return '额度须为 1–2,147,483,647 之间的原生 quota 整数。'
  const expiration = Date.parse(input.expiresAt)
  if (!Number.isFinite(expiration) || expiration <= now || expiration > 253402300799000) return '请选择未来的有效期。'
  return null
}

export async function copyDelivery(options: { copy: () => Promise<void>; acknowledge: () => Promise<unknown>; isCurrent: () => boolean }): Promise<{ status: 'copied' | 'copy_failed' | 'acknowledge_failed' | 'stale'; error?: unknown }> {
  try { await options.copy() } catch (error) { return { status: options.isCurrent() ? 'copy_failed' : 'stale', error } }
  if (!options.isCurrent()) return { status: 'stale' }
  try { await options.acknowledge() } catch (error) { return { status: options.isCurrent() ? 'acknowledge_failed' : 'stale', error } }
  return { status: options.isCurrent() ? 'copied' : 'stale' }
}
