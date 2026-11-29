import { brandTemplateBodyLimit, type BrandTemplateReceipt, type BrandTemplateScope, type BrandTemplateTarget } from '@momo/platform-contracts'
import type { RuntimeSettings } from '@momo/platform-contracts/runtime-settings'
import { buildSettingsDraft, settingsSyncState, settingsForm } from './workspace-settings.ts'

export const operatorBase = '/api/platform/v1/operations'
export const brandTemplatesPath = `${operatorBase}/brand-templates`
export const brandIntentStoragePrefix = 'momo:brand-intent:'
export type TemplateBrand = NonNullable<RuntimeSettings['brand']>
export const templateFields = {
  name: '品牌名称', tagline: '品牌简介', accent: '品牌颜色',
  logo: '品牌 Logo', favicon: '浏览器图标', supportUrl: '支持页面地址',
} satisfies Record<keyof TemplateBrand, string>

export function isOperatorPage(path: string) { return path === '/operations' || path.startsWith('/operations/') }
export function operatorUuid(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value)
}
export function operatorPagePath(path: string, filters: Record<string, string | number | null | undefined> = {}) {
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(filters)) if (value !== null && value !== undefined && value !== '') query.set(name, String(value))
  const search = query.toString()
  return search ? `${path}?${search}` : path
}

export function clearBrandIntents(storage: Storage) {
  for (const key of Object.keys(storage)) if (key.startsWith(brandIntentStoragePrefix)) storage.removeItem(key)
}

export function buildBrandTemplateInput(label: string, raw: TemplateBrand) {
  const base = { brand: null, budgets: {}, billing: {} } satisfies RuntimeSettings
  const form = settingsForm({ ...base, brand: raw })
  const { errors, value } = buildSettingsDraft(base, form, ['brand'])
  const name = label.trim()
  if (!name || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name)) errors.label = '请输入 1 到 80 个字符的模板名称。'
  const normalized = value?.brand && { label: name, brand: value.brand }
  if (normalized && new TextEncoder().encode(JSON.stringify(normalized)).byteLength > brandTemplateBodyLimit - 160) {
    errors.form = '两张内嵌图片的总大小超过限制。请缩小图片或使用 HTTPS 图片地址。'
  }
  return { errors, value: normalized && Object.keys(errors).length === 0 ? normalized : null }
}

type Create = { scope: 'brand-template.create'; requestId: string; label: string; brand: TemplateBrand }
type Revise = Omit<Create, 'scope'> & { scope: 'brand-template.revise'; templateId: string; expectedHeadRevision: number }
type Archive = { scope: 'brand-template.archive'; requestId: string; templateId: string; expectedHeadRevision: number }
type Apply = { scope: 'brand-template.apply'; requestId: string; templateId: string; workspaceId: string; templateRevision: number; expectedSettingsRevision: number }
export type BrandIntent = Create | Revise | Archive | Apply
export type StoredBrandIntent = Pick<Create, 'scope' | 'requestId'> | Pick<Revise | Archive, 'scope' | 'requestId' | 'templateId'> | Pick<Apply, 'scope' | 'requestId' | 'templateId' | 'workspaceId'>
const scopes = ['brand-template.create', 'brand-template.revise', 'brand-template.archive', 'brand-template.apply'] as const satisfies readonly BrandTemplateScope[]
const outcomes: Record<BrandTemplateScope, readonly BrandTemplateReceipt['outcome'][]> = {
  'brand-template.create': ['created'], 'brand-template.revise': ['revised'], 'brand-template.archive': ['archived', 'already_archived'], 'brand-template.apply': ['desired_saved', 'unchanged'],
}

export function brandIntentForStorage(intent: BrandIntent): StoredBrandIntent {
  const { scope, requestId } = intent
  if (scope === 'brand-template.create') return { scope, requestId }
  if (scope === 'brand-template.apply') return { scope, requestId, templateId: intent.templateId, workspaceId: intent.workspaceId }
  return { scope, requestId, templateId: intent.templateId }
}
export function parseStoredBrandIntent(value: string | null): StoredBrandIntent | null {
  if (!value || value.length > 400) return null
  try {
    const input = JSON.parse(value)
    if (!input || typeof input !== 'object' || !operatorUuid(input.requestId) || !scopes.some(scope => scope === input.scope)) return null
    const count = Object.keys(input).length
    if (input.scope === 'brand-template.create') return count === 2 ? input : null
    if (!operatorUuid(input.templateId)) return null
    return input.scope === 'brand-template.apply' ? count === 4 && operatorUuid(input.workspaceId) ? input : null : count === 3 ? input : null
  } catch { return null }
}
export function brandIntentPath(intent: StoredBrandIntent) {
  switch (intent.scope) {
    case 'brand-template.create': return brandTemplatesPath
    case 'brand-template.revise': return `${brandTemplatesPath}/${intent.templateId}/revisions`
    case 'brand-template.archive': return `${brandTemplatesPath}/${intent.templateId}/archive`
    case 'brand-template.apply': return `${operatorBase}/workspaces/${intent.workspaceId}/brand-template-applications`
  }
}
export function brandIntentBody(intent: BrandIntent) {
  switch (intent.scope) {
    case 'brand-template.create': return { requestId: intent.requestId, label: intent.label, brand: intent.brand }
    case 'brand-template.revise': return { requestId: intent.requestId, expectedHeadRevision: intent.expectedHeadRevision, label: intent.label, brand: intent.brand }
    case 'brand-template.archive': return { requestId: intent.requestId, expectedHeadRevision: intent.expectedHeadRevision }
    case 'brand-template.apply': return { requestId: intent.requestId, templateId: intent.templateId, templateRevision: intent.templateRevision, expectedSettingsRevision: intent.expectedSettingsRevision }
  }
}

export function brandReceiptMatches(value: unknown, descriptor: StoredBrandIntent, input?: BrandIntent): value is BrandTemplateReceipt {
  if (!value || typeof value !== 'object') return false
  const receipt = value as Partial<BrandTemplateReceipt>
  if (receipt.requestId !== descriptor.requestId || receipt.scope !== descriptor.scope || !receipt.outcome || !outcomes[descriptor.scope].includes(receipt.outcome) ||
      !operatorUuid(receipt.templateId) || typeof receipt.templateRevision !== 'number' || !Number.isSafeInteger(receipt.templateRevision) || receipt.templateRevision < 1 ||
      ('templateId' in descriptor && receipt.templateId !== descriptor.templateId)) return false
  if (descriptor.scope === 'brand-template.apply') {
    if (receipt.workspaceId !== descriptor.workspaceId || typeof receipt.settingsRevision !== 'number' || !Number.isSafeInteger(receipt.settingsRevision) || receipt.settingsRevision < 0) return false
    return !input || input.scope === 'brand-template.apply' && receipt.templateRevision === input.templateRevision &&
      receipt.settingsRevision === input.expectedSettingsRevision + (receipt.outcome === 'desired_saved' ? 1 : 0)
  }
  if (receipt.workspaceId !== null || receipt.settingsRevision !== null) return false
  if (descriptor.scope === 'brand-template.create') return receipt.templateRevision === 1
  if (input?.scope === 'brand-template.revise') return receipt.templateRevision === input.expectedHeadRevision + 1
  if (input?.scope === 'brand-template.archive') return receipt.templateRevision === input.expectedHeadRevision
  return true
}

export function templateApplicationStatus(receipt: BrandTemplateReceipt, target: BrandTemplateTarget | null, now: number) {
  if (!target || receipt.scope !== 'brand-template.apply' || target.workspace.id !== receipt.workspaceId || receipt.settingsRevision === null) return 'unknown'
  if (target.settingsRevision > receipt.settingsRevision) return 'superseded'
  if (target.settingsRevision !== receipt.settingsRevision) return 'unknown'
  const sync = settingsSyncState(target.sync, now)
  if (sync !== 'applied') return sync
  if (target.sync.appliedSettingsRevision !== receipt.settingsRevision || target.sync.snapshotRevision === null) return 'pending'
  const branding = target.sync.installed?.branding
  return branding === 'configured' ? 'applied' : branding ?? 'unknown'
}

export function operatorErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('data' in error) || !error.data || typeof error.data !== 'object' || !('error' in error.data)) return undefined
  const detail = error.data.error
  return detail && typeof detail === 'object' && 'code' in detail && typeof detail.code === 'string' ? detail.code : undefined
}
