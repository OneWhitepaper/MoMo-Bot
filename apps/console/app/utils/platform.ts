export function platformError(error: unknown, fallback = '暂时无法完成操作，请重试。'): string {
  if (!error || typeof error !== 'object') return fallback
  const data = 'data' in error ? error.data : null
  if (!data || typeof data !== 'object' || !('error' in data)) return fallback
  const detail = data.error
  return detail && typeof detail === 'object' && 'message' in detail && typeof detail.message === 'string'
    ? detail.message : fallback
}

export function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  if ('statusCode' in error && typeof error.statusCode === 'number') return error.statusCode
  if ('status' in error && typeof error.status === 'number') return error.status
  return undefined
}

function hasUnsafeReturnPathCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (character === '\\' || code <= 0x20 || code === 0x7f) return true
  }
  return false
}

export function safeReturnPath(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || hasUnsafeReturnPathCharacter(value)) return '/'
  try {
    const target = new URL(value, 'https://momo.invalid')
    const pathname = decodeURIComponent(target.pathname)
    if (target.origin !== 'https://momo.invalid' || pathname.startsWith('//') || hasUnsafeReturnPathCharacter(pathname) || pathname.replace(/\/+$/, '') === '/login') return '/'
    return `${target.pathname}${target.search}${target.hash}`
  } catch { return '/' }
}

export function isValidOtp(value: string): boolean {
  return /^[0-9]{8}$/.test(value)
}

export function formatDate(value: string | null): string {
  if (!value) return '尚无记录'
  const time = new Date(value)
  if (Number.isNaN(time.getTime())) return '无法读取'
  return `${new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(time)} UTC`
}

export function formatAmount(value: string, currency: string): string {
  if (!/^-?\d+(?:\.\d+)?$/.test(value)) return '无法读取'
  try {
    return new Intl.NumberFormat('zh-CN', { style: 'currency', currency, maximumFractionDigits: 4, roundingMode: 'halfExpand' }).format(value as `${number}`)
  } catch {
    return '无法读取'
  }
}

export const roleLabels = { owner: '所有者', admin: '管理员', member: '成员' } as const
export const workspaceLabels = { registered: '已登记', provisioning: '正在创建', running: '运行中', suspended: '已暂停', error: '需要处理', retained: '数据已保留', deleted: '已删除' } as const

const activityLabels: Record<string, string> = {
  'organization.created': '创建了组织',
  'workspace.registered': '登记了工作区',
  'member.removed': '移除了组织成员',
  'member.role_changed': '更新了成员角色',
  'invitation.created': '发送了成员邀请',
  'invitation.revoked': '撤销了成员邀请',
  'invitation.accepted': '新成员接受了邀请',
  'installation.registered': '关联了新设备',
  'installation.credential_rotated': '更新了设备凭据',
  'installation.revoked': '撤销了设备访问',
}

export function activityLabel(action: string): string {
  return activityLabels[action] ?? '组织信息已更新'
}
