import { formatPairingCode, readPairingInput } from '../../../../shared/pairing-code.ts'

export function checkedCloudHomeDestination(value: unknown, expectedOrigin: string, now = Date.now()): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const grant = value as Record<string, unknown>
  if (grant.cloudContractVersion !== 1 || grant.origin !== expectedOrigin || typeof grant.code !== 'string' || typeof grant.expiresAt !== 'number' || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now || grant.expiresAt > now + 60_000) return null
  const origin = URL.parse(expectedOrigin)
  if (!origin || origin.protocol !== 'https:' || origin.origin !== expectedOrigin || origin.username || origin.password) return null
  const code = readPairingInput(grant.code)
  return code.kind === 'code' ? `${origin.origin}/pair#code=${formatPairingCode(code.code)}` : null
}

export const cloudModelLabels = { unconfigured: '未配置模型', pending: '模型准备中', ready: '模型可用', unavailable: '模型暂不可用' } as const
export const cloudHomeStateLabels = { registered: '已登记', active: '已连接', revoked: '已撤销' } as const
