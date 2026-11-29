import type { SettingsSection, SettingsSync, SyncState } from '@momo/platform-contracts'
import { parseRuntimeSettings, type RuntimeSettings } from '@momo/platform-contracts/runtime-settings'

export const settingsSections = ['brand', 'budgets', 'billing'] as const satisfies readonly SettingsSection[]
export const settingsSectionLabel = { brand: '品牌', budgets: '月度预算', billing: '售价估算' } satisfies Record<SettingsSection, string>
export const settingsSyncLabels = {
  not_bound: '尚未绑定运行环境', awaiting_runtime: '等待运行环境首次确认', pending: '等待运行环境应用',
  applied: '运行环境已应用', stale: '运行环境的确认已过期', unavailable: '运行环境暂不可用',
} satisfies Record<SyncState, string>

const brandFields = ['name', 'tagline', 'accent', 'logo', 'favicon', 'supportUrl'] as const
export const priceRateFields = ['inputPerMillion', 'outputPerMillion', 'cachedInputPerMillion'] as const
export const priceRateLabels = { inputPerMillion: '输入', outputPerMillion: '输出', cachedInputPerMillion: '缓存输入' } as const
export type SettingsPriceRow = Record<typeof priceRateFields[number], string> & { id: number; key: string }
export type WorkspaceSettingsForm = {
  brand: Record<typeof brandFields[number], string> & { custom: boolean }
  budgets: { monthlyUsd: string; warnAtPercent: string }
  billing: { currency: string; prices: SettingsPriceRow[] }
}

function ordered(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, ordered(item)]))
}
export function sameSettings(left: unknown, right: unknown): boolean {
  return JSON.stringify(ordered(left)) === JSON.stringify(ordered(right))
}

export function mergeSettingsDraft(base: RuntimeSettings, current: RuntimeSettings, draft: RuntimeSettings) {
  const conflicts = settingsSections.filter(section => !sameSettings(base[section], draft[section]) && !sameSettings(base[section], current[section]) && !sameSettings(draft[section], current[section]))
  const value = {
    brand: sameSettings(base.brand, draft.brand) ? current.brand : draft.brand,
    budgets: sameSettings(base.budgets, draft.budgets) ? current.budgets : draft.budgets,
    billing: sameSettings(base.billing, draft.billing) ? current.billing : draft.billing,
  }
  return { value, conflicts }
}

export function settingsForm(settings: RuntimeSettings): WorkspaceSettingsForm {
  const { brand, budgets, billing } = settings
  return {
    brand: { custom: !!brand, name: brand?.name ?? '', tagline: brand?.tagline ?? '', accent: brand?.accent ?? '', logo: brand?.logo ?? '', favicon: brand?.favicon ?? '', supportUrl: brand?.supportUrl ?? '' },
    budgets: { monthlyUsd: String(budgets.monthlyUsd ?? ''), warnAtPercent: String(budgets.warnAtPercent ?? '') },
    billing: { currency: billing.currency ?? '', prices: Object.entries(billing.prices ?? {}).map(([key, value], index) => ({
      id: index + 1, key, inputPerMillion: String(value.inputPerMillion), outputPerMillion: String(value.outputPerMillion), cachedInputPerMillion: String(value.cachedInputPerMillion ?? ''),
    })) },
  }
}

const decimal = /^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu
function validBrandField(key: typeof brandFields[number], value: string): boolean {
  try { parseRuntimeSettings({ brand: { name: 'MoMo bot', [key]: value } }); return true } catch { return false }
}

export function brandPreviewSource(value: string, field: 'logo' | 'favicon', confirmed?: string): string | undefined {
  const source = value.trim()
  if (!source || (/^https:/iu.test(source) && source !== confirmed) || !validBrandField(field, source)) return undefined
  return source
}

export function buildSettingsDraft(base: RuntimeSettings, form: WorkspaceSettingsForm, editable: readonly SettingsSection[] = settingsSections) {
  const errors: Record<string, string> = {}
  const value: RuntimeSettings = { ...base }
  const numberField = (raw: string, key: string, options: { required?: boolean; integer?: boolean; min?: number; max?: number } = {}) => {
    const { required = false, integer = false, min = 0, max = 1_000_000 } = options
    const text = raw.trim()
    if (!text && !required) return undefined
    const parsed = Number(text)
    if (!decimal.test(text) || !Number.isFinite(parsed) || parsed < min || parsed > max || (integer && !Number.isInteger(parsed))) {
      errors[key] = !text ? '请输入费率。' : `请输入 ${min} 到 ${max.toLocaleString('zh-CN')} 之间的${integer ? '整数' : '数字'}。`
      return undefined
    }
    return parsed
  }
  if (editable.includes('brand')) {
    value.brand = null
    if (form.brand.custom) {
      const values = { name: form.brand.name.trim() } as NonNullable<RuntimeSettings['brand']>
      for (const key of brandFields) {
        const input = form.brand[key].trim()
        if (key !== 'name' && !input) {
          if (key === 'tagline' && base.brand?.tagline === '') values.tagline = ''
          continue
        }
        if (!validBrandField(key, input)) {
          errors[key] = { name: '请输入 1 到 40 个字符。', tagline: '请输入不超过 120 个字符的简介。', accent: '请输入六位颜色值，如 #6750A4。',
            logo: '请输入有效的 HTTPS 图片地址或大小合适的内嵌图片。', favicon: '请输入有效的 HTTPS 图片地址或大小合适的内嵌图片。', supportUrl: '请输入有效的 HTTPS 地址。' }[key]
        } else values[key] = input
      }
      value.brand = values
    }
  }
  if (editable.includes('budgets')) {
    const monthlyUsd = numberField(form.budgets.monthlyUsd, 'monthlyUsd')
    const warnAtPercent = numberField(form.budgets.warnAtPercent, 'warnAtPercent', { integer: true, min: 1, max: 100 })
    value.budgets = { ...(monthlyUsd === undefined ? {} : { monthlyUsd }), ...(warnAtPercent === undefined ? {} : { warnAtPercent }) }
  }
  if (editable.includes('billing')) {
    const currency = form.billing.currency.trim().toUpperCase()
    if (currency && !/^[A-Z]{3}$/u.test(currency)) errors.currency = '请输入三位币种代码，例如 CNY。'
    if (form.billing.prices.length > 200) errors.prices = '最多可设置 200 条费率。'
    const prices = new Map<string, NonNullable<RuntimeSettings['billing']['prices']>[string]>()
    const seen = new Set<string>()
    for (const row of form.billing.prices) {
      const key = row.key.trim()
      const keyField = `price-${row.id}-key`
      if (!key || key.length > 160 || /[\p{Cc}*]/u.test(row.key) || Object.hasOwn(Object.prototype, key) || key === 'prototype') errors[keyField] = '费率名称无效。'
      else if (seen.has(key)) errors[keyField] = '费率名称重复。'
      seen.add(key)
      const inputPerMillion = numberField(row.inputPerMillion, `price-${row.id}-inputPerMillion`, { required: true })
      const outputPerMillion = numberField(row.outputPerMillion, `price-${row.id}-outputPerMillion`, { required: true })
      const cachedInputPerMillion = numberField(row.cachedInputPerMillion, `price-${row.id}-cachedInputPerMillion`)
      if (!errors[keyField] && inputPerMillion !== undefined && outputPerMillion !== undefined) {
        prices.set(key, { inputPerMillion, outputPerMillion, ...(cachedInputPerMillion === undefined ? {} : { cachedInputPerMillion }) })
      }
    }
    value.billing = { ...(currency ? { currency } : {}), ...(prices.size || base.billing.prices !== undefined ? { prices: Object.fromEntries(prices) } : {}) }
  }
  if (!Object.keys(errors).length) {
    try { return { value: parseRuntimeSettings(value), errors } }
    catch { errors.form = '部分设置的格式无效，请检查后重试。' }
  }
  return { value: null, errors }
}

export function settingsSyncState(sync: SettingsSync, now: number): SyncState {
  if (sync.state !== 'applied' && sync.state !== 'pending') return sync.state
  const expires = sync.expiresAt ? Date.parse(sync.expiresAt) : NaN
  return Number.isFinite(expires) && now < expires ? sync.state : 'stale'
}
