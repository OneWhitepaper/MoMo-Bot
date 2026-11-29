import { isWorkspacePortalPath } from '@momo/platform-contracts'

export function workspacePortalProxyInput(input: {
  rawTarget: string; pathname: string; method: string; headers: Record<string, string | string[] | undefined>
}): { portal: boolean; error?: 400 | 401 } {
  const { rawTarget, pathname, method, headers } = input
  const rawPath = rawTarget.split('?', 1)[0] ?? ''
  if (!isWorkspacePortalPath(rawPath) && !isWorkspacePortalPath(pathname)) return { portal: false }
  if (rawPath !== pathname || rawTarget.includes('#') || rawTarget.includes('\\')) return { portal: true, error: 400 }
  if (method === 'GET' && (headers['transfer-encoding'] !== undefined || ![undefined, '0'].includes(headers['content-length'] as string | undefined))) {
    return { portal: true, error: 400 }
  }
  if (headers.authorization !== undefined) return { portal: true, error: 401 }
  return { portal: true }
}
