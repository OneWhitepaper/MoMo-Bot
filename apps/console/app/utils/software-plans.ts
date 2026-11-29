import type { ChangeSoftwareGrant, CreateSoftwarePlan, SoftwareFeature, SoftwareGrantView } from '@momo/platform-contracts'

export const softwareOperatorBase = '/api/platform/v1/operations/software'
export const softwareIntentStoragePrefix = 'momo:software-intent:'
export const softwareFeatureLabels = { branding: '工作区品牌', budgets: '月度预算', pricing: '售价估算', hostedAccess: '托管工作区登录', managedModels: '受管模型' } satisfies Record<SoftwareFeature, string>
export const softwareGrantLabels = { active: '生效中', expired: '已到期', revoked: '已撤销', replaced: '已替换' } satisfies Record<SoftwareGrantView['status'], string>
export type SoftwareIntent = { kind: 'plan'; body: CreateSoftwarePlan }
  | { kind: 'grant'; organizationId: string; workspaceId: string; body: ChangeSoftwareGrant }
export type SoftwarePlanDraft = Pick<CreateSoftwarePlan, 'planKey' | 'label' | 'features' | 'maxGrantDays'>

export const softwarePlanKey = /^[a-z][a-z0-9-]{1,30}$/u
export const softwareId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value)
const isoUtc = /^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const validRevision = (value: unknown, minimum = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
const validFeatures = (value: unknown): value is SoftwareFeature[] => Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every(key => typeof key === 'string' && Object.hasOwn(softwareFeatureLabels, key))
const exact = (value: unknown, fields: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))

export function planDraftIssue(draft: SoftwarePlanDraft): string | null {
  if (!softwarePlanKey.test(draft.planKey)) return '套餐标识需以小写字母开头，使用 2 至 31 个小写字母、数字或短横线。'
  if (!draft.label.trim() || draft.label.trim().length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(draft.label)) return '请输入 1 至 80 个字符的套餐名称。'
  if (!validFeatures(draft.features)) return '请至少选择一项权益。'
  if (!Number.isInteger(draft.maxGrantDays) || draft.maxGrantDays < 1 || draft.maxGrantDays > 365) return '最大发放期限为 1 至 365 天。'
  return null
}

function canonicalUtc(value: unknown): value is string {
  if (typeof value !== 'string' || !isoUtc.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString() === value
}

export function canonicalSoftwareExpiry(raw: string, maxDays: number, now = Date.now()): string | null {
  if (!/^20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}$/u.test(raw) || !Number.isInteger(maxDays) || maxDays < 1 || maxDays > 365) return null
  const value = `${raw}:00.000Z`
  if (!canonicalUtc(value)) return null
  const delta = Date.parse(value) - now
  return delta > 0 && delta <= maxDays * 86_400_000 ? value : null
}

export function parseSoftwareIntent(raw: string | null): SoftwareIntent | null {
  if (!raw || raw.length > 2048) return null
  try {
    const input: unknown = JSON.parse(raw)
    if (exact(input, ['kind', 'body']) && input.kind === 'plan') {
      const body = input.body
      if (!exact(body, ['requestId', 'planKey', 'expectedLatestRevision', 'label', 'features', 'maxGrantDays']) || !softwareId(body.requestId)
        || !validRevision(body.expectedLatestRevision) || typeof body.planKey !== 'string' || typeof body.label !== 'string' || !validFeatures(body.features)
        || typeof body.maxGrantDays !== 'number' || planDraftIssue(body as SoftwarePlanDraft)) return null
      return { kind: 'plan', body: body as unknown as CreateSoftwarePlan }
    }
    if (exact(input, ['kind', 'organizationId', 'workspaceId', 'body']) && input.kind === 'grant' && softwareId(input.organizationId) && softwareId(input.workspaceId)) {
      const body = input.body
      const target = { kind: 'grant', organizationId: input.organizationId, workspaceId: input.workspaceId } as const
      if (exact(body, ['intent', 'requestId', 'expectedRevision']) && body.intent === 'revoke' && softwareId(body.requestId) && validRevision(body.expectedRevision)) {
        return { ...target, body: { intent: 'revoke', requestId: body.requestId, expectedRevision: body.expectedRevision } }
      }
      if (exact(body, ['intent', 'requestId', 'expectedRevision', 'planKey', 'planRevision', 'expiresAt']) && body.intent === 'grant' && softwareId(body.requestId)
        && validRevision(body.expectedRevision) && validRevision(body.planRevision, 1) && typeof body.planKey === 'string' && softwarePlanKey.test(body.planKey) && canonicalUtc(body.expiresAt)) {
        return { ...target, body: { intent: 'grant', requestId: body.requestId, expectedRevision: body.expectedRevision, planKey: body.planKey, planRevision: body.planRevision, expiresAt: body.expiresAt } }
      }
    }
  } catch {}
  return null
}

export const softwareIntentPath = (intent: SoftwareIntent) => intent.kind === 'plan' ? `${softwareOperatorBase}/plans` : `${softwareOperatorBase}/workspaces/${intent.workspaceId}/grant`
export const softwareOperationIsUncertain = (status?: number) => !status || [408, 425, 429].includes(status) || status >= 500
