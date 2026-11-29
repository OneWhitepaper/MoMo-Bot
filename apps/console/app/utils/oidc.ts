const loopback = new Set(['127.0.0.1', 'localhost', '[::1]'])
const genericFailure = '企业登录未完成，请重试或使用邮箱验证码登录。'

export function oidcOrganizationCode(value: unknown): string {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : ''
}

export function oidcNotice(value: unknown): string {
  switch (value) {
    case 'denied':
    case 'retry': return genericFailure
    case 'unavailable': return '企业登录暂时不可用。你可以稍后重试，或使用邮箱验证码登录。'
    default: return ''
  }
}

export function oidcAuthorizationDestination(value: string, consoleOrigin: string): string | null {
  if (value.length > 8192 || !/^https?:\/\//.test(value) || /[\\\s]/.test(value)) return null
  try {
    const target = new URL(value)
    if (target.username || target.password || target.href.includes('#')) return null
    const local = new URL(consoleOrigin)
    if (target.protocol === 'https:' || (target.protocol === 'http:' && loopback.has(target.hostname) && loopback.has(local.hostname))) return target.href
  } catch {}
  return null
}

export function oidcPageAllowed(path: string): boolean {
  return path === '/workspaces' || path === '/connect'
}
