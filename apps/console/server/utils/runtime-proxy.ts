const self = '/api/platform/v1/runtime/self'
const routes: ReadonlyMap<string, string> = new Map([
  [self, 'GET'], [`${self}/applied`, 'POST'], [`${self}/console-probes/redeem`, 'POST'],
])
const runtimeToken = /^momo_runtime_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u

export function runtimeProxyPath(pathname: string) {
  let path = pathname
  try { path = decodeURIComponent(pathname) } catch {}
  return path === self || path.startsWith(`${self}/`) ? path : undefined
}

export function runtimeProxyMethod(path: string) { return routes.get(path) }

export function runtimeProxyAuthorization(value: string | undefined) {
  const token = /^Bearer (\S+)$/iu.exec(value ?? '')?.[1]
  return token && runtimeToken.test(token) ? value : undefined
}

export const runtimeProxyBodyLimit = 4 * 1024
