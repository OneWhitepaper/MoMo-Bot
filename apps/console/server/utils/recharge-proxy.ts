import type { IncomingMessage } from 'node:http'
import { caseStates, parseCaseQueue, parseRechargeAttention, parseRechargeCases, parseRechargeCommand, parseRechargeOffers, parseRechargeOperation, parseRechargeQuote, rechargeErrorDetails, rechargeOperationsPath } from '../../app/utils/recharge.ts'
import { isRechargeId, isRecord, parseRechargeReceipt, parseRechargeReceiptPage } from '../../app/utils/recharge-receipts.ts'

const rechargePath = /^\/api\/platform\/v1\/(?:billing-accounts\/[^/]+|operations)\/recharge(?:\/|$)/u
const customerPath = /^\/api\/platform\/v1\/billing-accounts\/([^/]+)\/recharge\/(offers|quotes|orders|operations)(?:\/([^/]+)(?:\/(checkout))?)?$/u
const supportPath = /^\/accounts\/([^/]+)\/orders\/([^/]+)\/cases(?:\/([^/]+)\/actions)?$/u
const maxResponseBytes = 65_536
const maxCheckoutBytes = 16_384
const maxRequestBytes = 8_192
const noStore = { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' }
const failure = (status: number, code: string) => Response.json({ error: { code } }, { status, headers: noStore })
const unavailable = () => failure(503, 'recharge_unavailable')
const denied = () => failure(404, 'not_found')
const invalid = () => failure(400, 'invalid_request')
const errorCodes = new Set(['invalid_request', 'sign_in_required', 'account_session_required', 'permission_denied', 'origin_required', 'not_found', 'operation_not_found', 'case_not_found', 'billing_account_not_ready', 'recharge_operator_required', 'platform_operator_required', 'independent_review_required', 'operation_conflict', 'open_order_exists', 'quote_expired', 'checkout_not_available', 'state_conflict'])

export const isRechargeApi = (path: string) => rechargePath.test(path)

type Route = { kind: 'history' | 'receipt' | 'checkout' | 'offers' | 'quote' | 'operation' | 'submit' | 'ops-cases' | 'ops-attention' | 'case-list' | 'case-command'; id?: string; caseId?: string }
function routeFor(path: string, method: string, receipts: boolean, commerce: boolean, operations: boolean): Route | null {
  if (path.startsWith(`${rechargeOperationsPath}/`)) {
    if (!operations) return null
    const relative = path.slice(rechargeOperationsPath.length)
    if (relative === '/cases' && method === 'GET') return { kind: 'ops-cases' }
    if (relative === '/attention' && method === 'GET') return { kind: 'ops-attention' }
    const match = supportPath.exec(relative)
    if (!match || !isRechargeId(match[1]) || !isRechargeId(match[2]) || match[3] !== undefined && !isRechargeId(match[3])) return null
    if (method === 'GET' && !match[3]) return { kind: 'case-list', id: match[2] }
    if (method === 'POST') return { kind: 'case-command', id: match[2], caseId: match[3] }
    return null
  }
  const match = customerPath.exec(path)
  if (!receipts || !match || !isRechargeId(match[1]) || match[3] !== undefined && !isRechargeId(match[3])) return null
  const [, , collection, id, checkout] = match
  if (collection === 'orders' && !checkout && method === 'GET') return id ? { kind: 'receipt', id } : { kind: 'history' }
  if (!commerce) return null
  if (method === 'GET' && collection === 'offers' && !id) return { kind: 'offers' }
  if (method === 'GET' && collection === 'operations' && id && !checkout) return { kind: 'operation', id }
  if (method === 'POST' && collection === 'quotes' && !id) return { kind: 'quote' }
  if (method === 'POST' && collection === 'orders') {
    if (!id) return { kind: 'submit' }
    if (checkout) return { kind: 'checkout', id }
  }
  return null
}

function validSearch(search: string, kind: Route['kind']): boolean {
  if (!search) return true
  if (search.length > 600 || !['history', 'ops-cases', 'ops-attention'].includes(kind)) return false
  const keys = new Set<string>()
  for (const parameter of search.slice(1).split('&')) {
    const match = /^(limit|cursor|state)=([A-Za-z0-9_-]+)$/u.exec(parameter)
    if (!match) return false
    const [, key, value] = match
    if (!key || !value || keys.has(key)) return false
    if (key === 'limit' && !(kind === 'history' ? /^(?:[1-9][0-9]?|100)$/u : /^(?:[1-9]|[1-4][0-9]|50)$/u).test(value)) return false
    if (key === 'cursor' && value.length > (kind === 'history' ? 160 : 256)) return false
    if (key === 'state' && (kind !== 'ops-cases' || !caseStates.some(state => state === value))) return false
    keys.add(key)
  }
  return true
}

async function boundedText(response: Response, limit: number): Promise<string> {
  if (!response.body || Number(response.headers.get('content-length')) > limit) throw new Error()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      size += result.value.byteLength
      if (size > limit) throw new Error()
      chunks.push(result.value)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  if (response.headers.get('content-type')?.split(';')[0] !== 'application/json') throw new Error()
  return JSON.parse(await boundedText(response, maxResponseBytes)) as unknown
}

const checkoutPolicy = "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action "
function checkoutHeaders(response: Response): Headers | null {
  const policy = response.headers.get('content-security-policy')
  if (!policy?.startsWith(checkoutPolicy) || response.headers.get('content-type') !== 'text/html; charset=utf-8') return null
  const origin = policy.slice(checkoutPolicy.length)
  const target = URL.parse(origin)
  if (target?.protocol !== 'https:' || origin !== target.origin) return null
  return new Headers({ ...noStore, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': policy })
}

function bodyBytes(request: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Uint8Array[] = []
    const done = () => { cleanup(); resolve(Buffer.concat(chunks, size)) }
    const abort = () => error(new Error('aborted'))
    const cleanup = () => {
      request.off('data', data).off('end', done).off('aborted', abort).off('error', error)
      signal.removeEventListener('abort', abort)
    }
    const error = (cause: Error) => { cleanup(); reject(cause) }
    const data = (part: Buffer) => {
      size += part.byteLength
      if (size > maxRequestBytes) { error(new RangeError()); return }
      chunks.push(part)
    }
    if (signal.aborted || request.destroyed) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    request.on('data', data).once('end', done).once('aborted', abort).once('error', error)
  })
}

function project(data: unknown, route: Route, status: number, commerce: boolean, requestBody?: unknown): unknown {
  const id = isRecord(requestBody) && isRechargeId(requestBody.operationId) ? requestBody.operationId : undefined
  switch (route.kind) {
    case 'history': {
      if (status !== 200) return null
      const page = parseRechargeReceiptPage(data)
      return page && (commerce ? page : { ...page, items: page.items.map(receipt => ({ ...receipt, canResume: false })) })
    }
    case 'receipt': {
      if (status !== 200) return null
      const receipt = parseRechargeReceipt(data)
      return receipt && receipt.receiptId === route.id ? { ...receipt, canResume: commerce && receipt.canResume } : null
    }
    case 'offers': return status === 200 ? parseRechargeOffers(data) : null
    case 'quote': {
      const quote = status === 201 ? parseRechargeQuote(data) : null
      return quote && isRecord(requestBody) && quote.method === requestBody.method && quote.offerId === requestBody.offerId ? quote : null
    }
    case 'submit':
    case 'operation': {
      const operation = parseRechargeOperation(data, route.id ?? id)
      return operation && status === (operation.operation.status === 'pending' ? 202 : 200) ? operation : null
    }
    case 'ops-cases': return status === 200 ? parseCaseQueue(data) : null
    case 'ops-attention': return status === 200 ? parseRechargeAttention(data) : null
    case 'case-list': return status === 200 ? parseRechargeCases(data, route.id!) : null
    case 'case-command': {
      const command = parseRechargeCommand(data, id, route.id, route.caseId)
      return command && status === (command.command.status === 'pending' ? 202 : command.command.status === 'rejected' ? 409 : 200) ? command : null
    }
    case 'checkout': return null
  }
}

export async function proxyRecharge(options: {
  origin: URL; requestUrl: URL; rawTarget: string; method: string; receipts: boolean; commerce: boolean; operations: boolean;
  request: IncomingMessage; proxySecret: string; signal: AbortSignal; clientAddress?: string
}): Promise<Response> {
  const { method, receipts, commerce, operations, requestUrl, origin, rawTarget, request, proxySecret, signal } = options
  const route = routeFor(requestUrl.pathname, method, receipts, commerce, operations)
  if (!route) return denied()
  const { cookie, origin: suppliedOrigin, authorization, 'content-length': contentLength, 'transfer-encoding': encoding, 'content-type': contentType } = request.headers
  if (rawTarget !== requestUrl.pathname + requestUrl.search || !validSearch(requestUrl.search, route.kind)) return invalid()
  if (!cookie || authorization && (commerce || route.kind !== 'history' && route.kind !== 'receipt')) return failure(401, 'sign_in_required')
  const headers = new Headers({ accept: route.kind === 'checkout' ? 'text/html' : 'application/json', cookie })
  let payload: string | undefined, parsed: unknown
  if (method === 'GET') {
    if (encoding !== undefined || contentLength !== undefined && contentLength !== '0') return invalid()
  } else {
    const validOrigin = suppliedOrigin && URL.parse(suppliedOrigin)
    if (!validOrigin || validOrigin.origin !== suppliedOrigin || !['http:', 'https:'].includes(validOrigin.protocol)) return failure(403, 'origin_required')
    headers.set('origin', suppliedOrigin)
    if (route.kind === 'checkout') {
      if (encoding !== undefined || contentLength !== '0' || contentType !== 'application/x-www-form-urlencoded') return invalid()
      headers.set('content-type', contentType)
      payload = ''
    } else {
      if (contentType?.split(';')[0] !== 'application/json') return invalid()
      if (Number(contentLength) > maxRequestBytes) return failure(413, 'invalid_request')
      try {
        payload = new TextDecoder('utf-8', { fatal: true }).decode(await bodyBytes(request, signal))
        parsed = JSON.parse(payload)
      } catch (error) { return error instanceof RangeError ? failure(413, 'invalid_request') : invalid() }
      if (!isRecord(parsed) || ((route.kind === 'case-command' || route.kind === 'submit') && !isRechargeId(parsed.operationId))) return invalid()
      headers.set('content-type', 'application/json')
    }
  }
  const clientAddress = options.clientAddress ?? request.socket.remoteAddress
  if (proxySecret && clientAddress) {
    headers.set('x-momo-proxy-secret', proxySecret)
    headers.set('x-momo-client-ip', clientAddress)
  }
  let upstream: Response | undefined
  try {
    upstream = await fetch(new URL(rawTarget, origin), { method, headers, ...(payload !== undefined ? { body: payload } : {}), redirect: 'error', signal })
    const status = upstream.status
    if (route.kind === 'checkout' && status === 200) {
      const headers = checkoutHeaders(upstream)
      return headers ? new Response(await boundedText(upstream, maxCheckoutBytes), { headers }) : unavailable()
    }
    const data = await boundedJson(upstream)
    const value = project(data, route, status, commerce, parsed)
    if (value !== null) return Response.json(value, { status, headers: noStore })
    const code = rechargeErrorDetails(data)
    if (![400, 401, 403, 404, 409].includes(status)) return unavailable()
    return failure(status, code && errorCodes.has(code) ? code : ({ 400: 'invalid_request', 401: 'sign_in_required', 403: 'permission_denied', 404: 'not_found', 409: 'billing_account_not_ready' } as Record<number, string>)[status]!)
  } catch { return unavailable() }
  finally { await upstream?.body?.cancel().catch(() => {}) }
}
