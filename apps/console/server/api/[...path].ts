import { workspaceMemberMutationBodyLimit, brandTemplateBodyLimit, isBrandTemplateWritePath, workspacePortalBodyLimit, workspaceSettingsBodyLimit, workspaceSettingsId } from '@momo/platform-contracts'
import { rechargeReceiptsEnabled } from '../../app/utils/recharge-receipts.ts'
import { isOidcApi, oidcConsoleAuthority } from '../utils/oidc-proxy.ts'
import { isRechargeApi, proxyRecharge } from '../utils/recharge-proxy.ts'
import { workspacePortalProxyInput } from '../utils/workspace-portal-proxy.ts'
import { workspaceMemberProxyInput } from '../utils/workspace-member-proxy.ts'
import { runtimeProxyAuthorization, runtimeProxyBodyLimit, runtimeProxyMethod, runtimeProxyPath } from '../utils/runtime-proxy.ts'

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig(event)
  const request = event.node.req
  const rawTarget = request.url ?? ''
  const rawPath = rawTarget.split('?')[0] ?? ''
  const requestUrl = new URL(event.path, 'http://console.invalid')
  const portal = workspacePortalProxyInput({ rawTarget, pathname: requestUrl.pathname, method: event.method, headers: request.headers })
  if (portal.portal) {
    setHeader(event, 'cache-control', 'private, no-store')
    setHeader(event, 'referrer-policy', 'no-referrer')
    if (portal.error) throw createError({ statusCode: portal.error, statusMessage: portal.error === 401 ? 'Account cookie required' : 'Invalid workspace portal request' })
  }
  const member = workspaceMemberProxyInput({ rawTarget, pathname: requestUrl.pathname, method: event.method, headers: request.headers })
  if (member.member) {
    setHeader(event, 'cache-control', 'private, no-store')
    setHeader(event, 'referrer-policy', 'no-referrer')
    if (member.error) throw createError({ statusCode: member.error, statusMessage: member.error === 401 ? 'Account cookie required' : 'Invalid member operation' })
  }
  const machinePath = runtimeProxyPath(requestUrl.pathname)
  let runtimeAuthorization: string | undefined
  if (machinePath) {
    setHeader(event, 'cache-control', 'no-store')
    setHeader(event, 'referrer-policy', 'no-referrer')
    if (rawTarget !== machinePath) throw createError({ statusCode: 400, statusMessage: 'Invalid runtime request path' })
    if (runtimeProxyMethod(machinePath) !== event.method) throw createError({ statusCode: 404, statusMessage: 'Not found' })
    runtimeAuthorization = runtimeProxyAuthorization(request.headers.authorization)
    if (!runtimeAuthorization || request.headers.cookie !== undefined || request.headers.origin !== undefined) {
      throw createError({ statusCode: 401, statusMessage: 'Runtime credential required' })
    }
    if (event.method === 'GET' && (request.headers['transfer-encoding'] !== undefined || ![undefined, '0'].includes(request.headers['content-length']))) {
      throw createError({ statusCode: 400, statusMessage: 'Unexpected request body' })
    }
  }
  const reportBase = rawPath.replace(/\/runtime-usage(?:\.csv)?$/u, '')
  const runtimeUsage = event.method === 'GET' && rawPath === requestUrl.pathname && reportBase !== rawPath &&
    workspaceSettingsId(`${reportBase}/settings`) !== undefined
  const runtimeUsageCsv = runtimeUsage && rawPath.endsWith('.csv')
  const settingsPatch = event.method === 'PATCH' && workspaceSettingsId(rawTarget) !== undefined
  const brandTemplateWrite = event.method === 'POST' && isBrandTemplateWritePath(rawTarget)
  const oidc = isOidcApi(rawPath) || isOidcApi(requestUrl.pathname)
  let oidcAuthority: string | undefined
  if (oidc) {
    setHeader(event, 'cache-control', 'no-store')
    setHeader(event, 'referrer-policy', 'no-referrer')
    const deny = (status: number) => { setResponseStatus(event, status); return { error: { code: 'oidc_unavailable' } } }
    const console = oidcConsoleAuthority(config.platformOidcConsoleOrigin)
    if (!config.platformOidcConsoleOrigin) return deny(404)
    if (!console || !config.platformProxySecret || !request.socket.remoteAddress) return deny(503)
    const hostCount = request.rawHeaders.filter((_, index) => index % 2 === 0 && request.rawHeaders[index]?.toLowerCase() === 'host').length
    if (rawPath !== requestUrl.pathname || request.headers.host !== console.host || hostCount !== 1) return deny(403)
    const suppliedOrigin = request.headers.origin
    if ((suppliedOrigin !== undefined && suppliedOrigin !== console.origin) || (!['GET', 'HEAD'].includes(event.method) && suppliedOrigin !== console.origin)) return deny(403)
    if (request.headers.authorization !== undefined) return deny(401)
    oidcAuthority = console.host
  }
  const recharge = isRechargeApi(rawPath) || isRechargeApi(requestUrl.pathname)
  if (recharge) {
    setHeader(event, 'cache-control', 'private, no-store')
    setHeader(event, 'referrer-policy', 'no-referrer')
  }
  if (!requestUrl.pathname.startsWith('/api/auth/') && !requestUrl.pathname.startsWith('/api/platform/v1/')) {
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }
  let origin: URL
  try {
    origin = new URL(config.platformBaseUrl)
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
    if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && loopback))) throw new Error()
  } catch {
    throw createError({ statusCode: 503, statusMessage: 'Platform connection is unavailable' })
  }
  if (recharge) {
    const downstream = new AbortController()
    const response = event.node.res
    const close = () => { if (!response.writableFinished) downstream.abort() }
    response.once('close', close)
    if (response.destroyed) close()
    try {
      return await proxyRecharge({ origin, requestUrl, method: event.method, rawTarget, request, proxySecret: config.platformProxySecret,
        clientAddress: event.context.momoClientAddress,
        receipts: rechargeReceiptsEnabled(config.public.rechargeReceiptsEnabled), commerce: rechargeReceiptsEnabled(config.public.modelRechargeEnabled),
        operations: rechargeReceiptsEnabled(config.public.rechargeOperationsEnabled), signal: AbortSignal.any([downstream.signal, AbortSignal.timeout(6500)]) })
    } finally { response.off('close', close) }
  }
  if (!portal.portal && !member.member) setHeader(event, 'cache-control', 'no-store')
  let body: Buffer | undefined
  if (!['GET', 'HEAD'].includes(event.method)) {
    const request = event.node.req
    const maximumBytes = member.member ? workspaceMemberMutationBodyLimit : runtimeAuthorization ? runtimeProxyBodyLimit : settingsPatch ? workspaceSettingsBodyLimit : brandTemplateWrite ? brandTemplateBodyLimit : portal.portal ? workspacePortalBodyLimit : 65_536
    const oversized = () => {
      request.pause()
      setHeader(event, 'connection', 'close')
      return createError({ statusCode: 413, statusMessage: settingsPatch ? 'Settings JSON exceeds 512 KiB. Use smaller images or HTTPS image URLs.' : 'Payload Too Large' })
    }
    if (Number(request.headers['content-length']) > maximumBytes) throw oversized()
    body = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      const cleanup = () => {
        request.off('data', data)
        request.off('end', end)
        request.off('error', error)
        request.off('aborted', aborted)
      }
      const error = (reason: Error) => { cleanup(); reject(reason) }
      const aborted = () => error(createError({ statusCode: 400, statusMessage: 'Request Aborted' }))
      const data = (chunk: Buffer) => {
        size += chunk.byteLength
        if (size > maximumBytes) { cleanup(); reject(oversized()); return }
        chunks.push(chunk)
      }
      const end = () => { cleanup(); resolve(Buffer.concat(chunks, size)) }
      request.on('data', data)
      request.once('end', end)
      request.once('error', error)
      request.once('aborted', aborted)
    })
  }
  if (workspaceSettingsId(requestUrl.pathname) && rawTarget !== requestUrl.pathname) throw createError({ statusCode: 400, statusMessage: 'Invalid settings request path' })
  delete event.node.req.headers['x-momo-client-ip']
  delete event.node.req.headers['x-momo-proxy-secret']
  delete event.node.req.headers['x-momo-console-authority']
  const contentType = request.headers['content-type']
  const headers = runtimeAuthorization ? { authorization: runtimeAuthorization, ...(body && contentType ? { 'content-type': contentType } : {}) } : getProxyRequestHeaders(event)
  if (!runtimeAuthorization && config.platformProxySecret && event.context.momoClientAddress) {
    headers['x-momo-client-ip'] = event.context.momoClientAddress
    headers['x-momo-proxy-secret'] = config.platformProxySecret
  }
  if (oidcAuthority) {
    for (const header of ['forwarded', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-for']) delete headers[header]
    headers['x-momo-console-authority'] = oidcAuthority
  }
  const downstream = new AbortController()
  const response = event.node.res
  const onClose = () => { if (!response.writableFinished) downstream.abort() }
  if (runtimeUsage || portal.portal || member.member) {
    response.once('close', onClose)
    if (response.destroyed) onClose()
  }
  try {
    return await sendProxy(event, new URL(requestUrl.pathname + requestUrl.search, origin).href, {
      headers,
      onResponse: (_, response) => {
        const res = event.node.res
        res.removeHeader('set-auth-token')
        res.removeHeader('x-momo-runtime-usage-bytes')
        if (runtimeUsageCsv && response.status === 200 && !response.headers.has('content-encoding') && response.headers.get('content-type') === 'text/csv; charset=utf-8') {
          const length = response.headers.get('content-length')
          if (length && /^[1-9]\d{0,6}$/u.test(length) && Number(length) <= 2 * 1024 * 1024) res.setHeader('x-momo-runtime-usage-bytes', length)
        }
        if (runtimeAuthorization) {
          res.removeHeader('set-cookie')
          res.setHeader('cache-control', 'no-store')
          res.setHeader('referrer-policy', 'no-referrer')
        }
        if (!oidc) return
        res.setHeader('cache-control', 'no-store')
        res.setHeader('referrer-policy', 'no-referrer')
        const cookies = response.headers.getSetCookie()
        if (cookies.length) res.setHeader('set-cookie', cookies)
        const exposed = (response.headers.get('access-control-expose-headers') ?? '').split(',').map(value => value.trim()).filter(value => value && value.toLowerCase() !== 'set-auth-token')
        if (exposed.length) res.setHeader('access-control-expose-headers', exposed.join(', '))
        else res.removeHeader('access-control-expose-headers')
      },
      fetchOptions: { method: event.method, body: body ? new Uint8Array(body) : undefined, redirect: 'manual', signal: AbortSignal.any([downstream.signal, AbortSignal.timeout(30_000)]) },
    })
  } catch {
    if (downstream.signal.aborted) return
    setResponseStatus(event, 503)
    return { error: { code: 'platform_unavailable', message: '账号服务暂时不可用，请稍后重试。' } }
  } finally {
    response.off('close', onClose)
  }
})
