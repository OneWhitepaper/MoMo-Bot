import { workspaceMemberUserId, workspacePortalUuid } from '@momo/platform-contracts'

export function workspaceMemberProxyInput(input: {
  rawTarget: string; pathname: string; method: string; headers: Record<string, string | string[] | undefined>
}): { member: boolean; error?: 400 | 401 } {
  const pattern = /^\/api\/platform\/v1\/workspaces\/([^/]+)\/members\/(.*)$/u
  const raw = pattern.exec(input.rawTarget.split('?', 1)[0] ?? ''), normalized = pattern.exec(input.pathname)
  if (!raw && !normalized) return { member: false }
  if (!normalized || input.rawTarget !== input.pathname || !workspacePortalUuid.test(normalized[1]!) || !workspaceMemberUserId.test(normalized[2]!) ||
    !['PATCH', 'DELETE'].includes(input.method)) return { member: true, error: 400 }
  if (input.headers.authorization !== undefined || !input.headers.cookie) return { member: true, error: 401 }
  return { member: true }
}
