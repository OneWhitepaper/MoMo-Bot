import { parsePortalLink, portalLinkSearch, workspacePortalUuid, workspaceSlackBot,
  type PortalLink, type SlackManagementState } from '@momo/platform-contracts'
import { errorStatus } from './platform.ts'

export const portalBase = '/api/platform/v1'
export const slackOperationsPath = `${portalBase}/operations/slack-management`
export const slackLabels = {
  unconfigured: '未配置', setup_requested: '已申请配置', configured: '运营已配置入口',
  recorded_connected: '运营记录：已连接', recorded_disconnected: '运营记录：已断开',
} satisfies Record<SlackManagementState, string>

export function portalLinkFromPath(page: PortalLink['page'], fullPath: string): PortalLink | null {
  const at = fullPath.indexOf('?')
  if (at < 0 || fullPath.slice(0, at) !== `/${page}`) return null
  return parsePortalLink(page, fullPath.slice(at))
}

export function canonicalPortalEntry(path: string, fullPath: string): string | null | undefined {
  if (path !== '/people' && path !== '/slack') return undefined
  const link = portalLinkFromPath(path === '/people' ? 'people' : 'slack', fullPath)
  return link ? `/${link.page}${portalLinkSearch(link)}` : null
}

export function safePortalLoginNext(path: string, fullPath: string) {
  const entry = canonicalPortalEntry(path, fullPath)
  if (entry !== undefined) return entry
  const match = /^\/workspaces\/([^/]+)\/(members|slack\/([^/]+))$/u.exec(path)
  if (!match) return undefined
  return path === fullPath && workspacePortalUuid.test(match[1]!) && (!match[3] || workspaceSlackBot.test(match[3])) ? path : null
}

export function peopleDestination(payload: unknown): { path: string; organizationId: string } | null {
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length !== 2) return null
  const { workspaceId, organizationId } = payload as Record<string, unknown>
  if (typeof workspaceId !== 'string' || !workspacePortalUuid.test(workspaceId) || typeof organizationId !== 'string' || !workspacePortalUuid.test(organizationId)) return null
  return { path: `/workspaces/${workspaceId}/members`, organizationId }
}

function checkedHttps(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 2048 || /[^\x21-\x7E]|\\|#/u.test(value)) return null
  const url = URL.parse(value)
  return url?.protocol === 'https:' && url.href === value && !url.username && !url.password ? url : null
}

export function workspaceSignInEntry(error: unknown): string | null {
  if (errorStatus(error) !== 403 || !error || typeof error !== 'object') return null
  const data = (error as { data?: { error?: { code?: string; entryUrl?: unknown } } }).data?.error
  if (data?.code !== 'runtime_sign_in_required') return null
  const url = checkedHttps(data.entryUrl)
  return url?.pathname === '/api/auth/hosted/start' && !url.search ? url.href : null
}

export function checkedSlackDestination(payload: unknown, bot: string): string | null {
  if (!payload || typeof payload !== 'object' || !('url' in payload) || Object.keys(payload).length !== 1) return null
  const url = checkedHttps(payload.url)
  if (!url || !/^\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*\/?$/u.test(url.pathname)) return null
  const link = parsePortalLink('slack', url.search)
  return link?.page === 'slack' && link.bot === bot ? url.href : null
}

export function workspaceMemberPath(id: unknown): string | null {
  return typeof id === 'string' && workspacePortalUuid.test(id) ? `/workspaces/${id}/members` : null
}

export function workspaceSlackPath(id: unknown, bot: unknown): string | null {
  return typeof id === 'string' && workspacePortalUuid.test(id) && typeof bot === 'string' && workspaceSlackBot.test(bot) ? `/workspaces/${id}/slack/${bot}` : null
}

export function followPrivateLink(href: string) {
  const link = document.createElement('a')
  link.href = href
  link.rel = 'noreferrer noopener'
  link.referrerPolicy = 'no-referrer'
  document.body.append(link)
  link.click()
  link.remove()
}
