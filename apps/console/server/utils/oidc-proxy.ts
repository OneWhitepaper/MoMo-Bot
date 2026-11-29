const loopback = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function isOidcApi(path: string): boolean {
  return path === '/api/auth/momo-oidc' || path.startsWith('/api/auth/momo-oidc/') || /^\/api\/platform\/v1\/organizations\/[^/]+\/oidc(?:\/|$)/u.test(path)
}

export function oidcConsoleAuthority(origin: string): URL | null {
  try {
    const url = new URL(origin)
    if (url.origin === origin && (url.protocol === 'https:' || (url.protocol === 'http:' && loopback.has(url.hostname)))) return url
  } catch {}
  return null
}
