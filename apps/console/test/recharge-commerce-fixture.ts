import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { RechargeCase, RechargeCaseAction, RechargeCaseCommand, RechargeMethod, RechargeOperation, RechargeQuote, RechargeReceipt, PlatformSession } from '@momo/platform-contracts'
import { renderRechargeCheckout } from '../../platform/src/recharge-checkout.ts'
import { close, consoleFixture, listen } from './console-fixture.ts'

export const commerceSubjects = { alice: 'alice-fixture', bob: 'bob-fixture', staff: 'staff-fixture', member: 'member-fixture' }
export const commerceCookie = 'momo-c1-fixture'
export const customer = '/api/platform/v1/billing-accounts'
export const support = '/api/platform/v1/operations/recharge'
export const cashierOrigin = 'https://cashier.example.test'
export const fakeConsoleOrigin = 'https://console.example.test'
export const callbackOrigin = 'https://callback.example.test'
export const primary = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'personal' as const, name: '合成个人账户', organizationId: null, canManage: true }
export const alternate = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', kind: 'organization' as const, name: '合成组织账户', organizationId: '11111111-1111-4111-8111-111111111111', canManage: true }
export const inactiveWallet = { id: '22222222-2222-4222-8222-222222222222', kind: 'organization' as const, name: '合成未启用账户', organizationId: '33333333-3333-4333-8333-333333333333', canManage: true }
export const personalBob = { ...primary, id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: '乙的合成个人账户' }
export const pendingReceipt = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
export const reviewReceipt = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
export const quotePrice = '99999999'
export const initialQuota = '9007199254740991'
export const providerSign = 'fffdddeeecccbbbaaa222111444555ab'
export const evidenceRef = 'fixture-archive-1'
export const evidenceDigest = '3'.repeat(64)
const originalTradeNo = '98001230'
const merchantId = 'fixture-merchant'
const now = () => new Date().toISOString()
const offer = { offerId: 'fixture-offer', amountMinor: quotePrice, quotaUnits: initialQuota, currency: 'CNY' as const, methods: ['alipay', 'wxpay'] as RechargeMethod[] }
const order = (receiptId: string, state: RechargeReceipt['state'], method: RechargeMethod): RechargeReceipt => ({
  receiptId, offerId: offer.offerId, method, currency: 'CNY', amountMinor: quotePrice, quotaUnits: offer.quotaUnits, state,
  createdAt: '2026-11-22T08:00:00Z', paidAt: state === 'credited' ? '2026-11-22T08:01:00Z' : null,
  creditedAt: state === 'credited' ? '2026-11-22T08:02:00Z' : null, canResume: state === 'awaiting_payment',
  resolution: 'none', recovery: 'not_required', recordedReturnMinor: '0',
})
export const billingRecharge = (account: string) => `${customer}/${account}/recharge`
export const rechargeHistory = (account: string) => `/billing/recharge?account=${account}`
export const rechargeDetail = (account: string, receipt: string) => `/billing/recharge/${receipt}?account=${account}`

export async function rechargeCommerceFixture(flags = { receipts: 'true', commerce: 'true', operations: 'true' }) {
  const control = { map: false, offerMode: 'normal' as 'normal' | 'empty' | 'offline', slowQuoteAccount: '', attention: 'visible' as 'visible' | 'empty' }
  const access = new Set([commerceSubjects.alice, commerceSubjects.bob])
  const quotes = new Map<string, { account: string; quote: RechargeQuote }>()
  const operations = new Map<string, { account: string; actor: string; quoteId: string; operation: RechargeOperation }>()
  const orders = new Map<string, Map<string, RechargeReceipt>>([[primary.id, new Map([[reviewReceipt, order(reviewReceipt, 'credited', 'wxpay')]])]])
  const casesByOrder = new Map<string, RechargeCase[]>()
  const commands = new Map<string, { identity: string; command: RechargeCaseCommand }>()
  const seen: Array<{ method: string; path: string; actor: string; raw: string; origin: string | undefined }> = []
  let origin = ''
  let releaseQuote: () => void = () => {}
  const caseKeys = (receipt: string) => casesByOrder.get(receipt) ?? []
  const readOrder = (account: string, receipt: string) => orders.get(account)?.get(receipt)
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1'), path = url.pathname, method = req.method ?? ''
      const actor = (req.headers.cookie ?? '').split(';').map(item => item.trim()).find(value => value.startsWith(`${commerceCookie}=`))?.slice(commerceCookie.length + 1) ?? ''
      const raw = await new Promise<string>(resolve => { let body = ''; req.setEncoding('utf8').on('data', data => { body += data }).on('end', () => resolve(body)).on('aborted', () => resolve('')) })
      seen.push({ method, path: path + url.search, actor, raw, origin: req.headers.origin })
      const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      const fail = (status: number, code: string) => send(status, { error: { code, message: 'synthetic internal message' } })
      if (!Object.values(commerceSubjects).includes(actor)) return fail(401, 'sign_in_required')
      if (method === 'POST' && req.headers.origin !== origin) return fail(403, 'origin_required')
      const alice = actor === commerceSubjects.alice, isAdmin = alice || actor !== commerceSubjects.member
      const walletList = [alice ? primary : personalBob, { ...alternate, canManage: isAdmin }, ...(alice ? [inactiveWallet] : [])]
      const session: PlatformSession = { user: { id: actor, name: actor, email: `${actor}@example.test` }, platformOperator: isAdmin, expiresAt: '2030-01-01T00:00:00Z', organizations: [
        { id: alternate.organizationId, name: alternate.name, role: isAdmin ? 'owner' : 'member' },
        ...(alice ? [{ id: inactiveWallet.organizationId, name: inactiveWallet.name, role: 'owner' as const }] : []),
      ] }
      if (path === '/api/platform/v1/session') return send(200, session)
      if (path === customer) return send(200, { accounts: walletList })

      if (path.startsWith(`${support}/`)) {
        if (!access.has(actor) || !isAdmin) return fail(403, 'recharge_operator_required')
        const summary = readOrder(primary.id, reviewReceipt)!
        if (path === `${support}/attention`) return send(200, { items: control.attention === 'empty' ? [] : [{ accountId: primary.id, receipt: summary, reason: 'evidence_conflict', since: summary.createdAt, lastVerifiedAt: summary.paidAt }], nextCursor: null })
        if (path === `${support}/cases`) return send(200, { items: caseKeys(reviewReceipt).map(item => ({ accountId: primary.id, receipt: summary, case: item })), nextCursor: null })
        const match = /^\/accounts\/([^/]+)\/orders\/([^/]+)\/cases(?:\/([^/]+)\/actions)?$/u.exec(path.slice(support.length))
        if (!match || !match[1] || !match[2] || !readOrder(match[1], match[2])) return fail(404, 'not_found')
        const [, , receiptId, caseId] = match
        const entries = caseKeys(receiptId)
        if (method === 'GET') return send(200, { items: entries })
        if (method !== 'POST') return fail(404, 'not_found')
        const body = JSON.parse(raw) as { operationId: string; kind?: RechargeCase['kind']; action?: RechargeCaseAction }
        const identity = JSON.stringify([actor, path, raw])
        const saved = commands.get(body.operationId)
        if (saved) return saved.identity === identity ? send(200, { command: saved.command }) : fail(409, 'operation_conflict')
        const action = body.action
        let result = caseId ? entries.find(item => item.caseId === caseId) : undefined
        if (!caseId && body.kind && !entries.some(item => item.kind === body.kind)) {
          result = { caseId: randomUUID(), receiptId, updatedAt: now(), revision: 1, state: 'open', kind: body.kind, recovery: 'review_required', evidence: null, writeOff: null }
          entries.push(result); casesByOrder.set(receiptId, entries)
        } else if (result && action) {
          if ('expectedRevision' in action && action.expectedRevision !== result.revision) return fail(409, 'state_conflict')
          if (action.type === 'submit_evidence' && result.state === 'open' && !result.evidence) {
            const { outcome, evidenceId, digest, amountMinor, observedAt, attestation } = action
            result.evidence = { outcome, evidenceId, digest, amountMinor, observedAt, attestation, submittedBy: actor, approvedBy: null }
            result.state = 'evidence_review'
          } else if (action.type === 'approve_evidence' && result.state === 'evidence_review' && result.evidence) {
            if (result.evidence.submittedBy === actor || !access.has(result.evidence.submittedBy)) return fail(409, 'independent_review_required')
            if (result.evidence.evidenceId !== action.evidenceId || result.evidence.digest !== action.attestation.digest || result.evidence.attestation.artifactRef !== action.attestation.artifactRef) return fail(409, 'state_conflict')
            result.evidence.approvedBy = actor
            result.state = 'return_recorded'; result.recovery = result.evidence.outcome === 'full_return' ? 'due' : 'review_required'
            summary.recordedReturnMinor = result.evidence.amountMinor; summary.resolution = 'funds_return_recorded'; summary.recovery = result.recovery
          } else if (action.type === 'retry_recovery' && result.recovery === 'due' && !result.writeOff) {
            result.recovery = 'due'
          } else if (action.type === 'propose_write_off' && result.recovery === 'due' && !result.writeOff) {
            result.writeOff = { reason: action.reason, proposedBy: actor, approvedBy: null }
          } else if (action.type === 'approve_write_off' && result.recovery === 'due' && result.writeOff && !result.writeOff.approvedBy) {
            if (result.writeOff.proposedBy === actor || !access.has(result.writeOff.proposedBy)) return fail(409, 'independent_review_required')
            result.writeOff.approvedBy = actor; result.recovery = 'written_off'; summary.recovery = 'written_off'
          } else if (action.type !== 'requery') return fail(409, 'state_conflict')
          result.revision++; result.updatedAt = now()
        } else return fail(409, 'state_conflict')
        const command: RechargeCaseCommand = { operationId: body.operationId, status: 'applied', errorCode: null, result: { caseId: result.caseId, receiptId, revision: result.revision, updatedAt: result.updatedAt } }
        commands.set(body.operationId, { identity, command })
        return send(200, { command })
      }

      const encoded = /^\/api\/platform\/v1\/billing-accounts\/([^/]+)(?:\/recharge\/(.*))?$/u.exec(path)
      if (!encoded || !encoded[1]) return fail(404, 'not_found')
      const [, id, route] = encoded
      const account = walletList.find(item => item.id === id)
      if (!account) return fail(404, 'not_found')
      if (!route) return send(200, { account, status: account.id === inactiveWallet.id ? 'inactive' : 'ready', quota: null })
      if (!account.canManage) return fail(403, 'permission_denied')
      if (account.id === inactiveWallet.id) return fail(409, 'billing_account_not_ready')
      if (control.offerMode === 'offline' && (route === 'orders' || route === 'offers')) return fail(503, 'recharge_unavailable')
      if (route === 'offers' && method === 'GET') return send(200, { items: control.offerMode === 'empty' ? [] : [offer] })
      if (route === 'quotes' && method === 'POST') {
        const { offerId, method: payMethod } = JSON.parse(raw) as { offerId: string; method: RechargeMethod }
        if (offerId !== offer.offerId || !offer.methods.includes(payMethod)) return fail(400, 'invalid_request')
        if (control.slowQuoteAccount === id) await new Promise<void>(resolve => { releaseQuote = resolve })
        const quote: RechargeQuote = { quoteId: randomUUID(), offerId, method: payMethod, currency: 'CNY', amountMinor: quotePrice, quotaUnits: offer.quotaUnits, expiresAt: new Date(Date.now() + 120_000).toISOString() }
        quotes.set(quote.quoteId, { account: id, quote })
        return send(201, quote)
      }
      if (route === 'orders' && method === 'POST') {
        const { operationId, quoteId } = JSON.parse(raw) as { operationId: string; quoteId: string }
        const old = operations.get(operationId)
        if (old) return old.account === id && old.actor === actor && old.quoteId === quoteId ? send(old.operation.status === 'pending' ? 202 : 200, { operation: old.operation }) : fail(409, 'operation_conflict')
        if (quotes.get(quoteId)?.account !== id) return fail(400, 'invalid_request')
        const operation: RechargeOperation = { operationId, status: 'pending', receiptId: null, errorCode: null }
        operations.set(operationId, { account: id, quoteId, actor, operation })
        return send(202, { operation })
      }
      if (route.startsWith('operations/') && method === 'GET') {
        const saved = operations.get(route.slice('operations/'.length))
        if (!saved || saved.account !== id || saved.actor !== actor) return fail(404, 'operation_not_found')
        if (control.map && saved.operation.status === 'pending') {
          if (!orders.has(id)) orders.set(id, new Map())
          if ([...(orders.get(id)?.values() ?? [])].some(item => item.canResume)) saved.operation = { ...saved.operation, status: 'rejected', errorCode: 'open_order_exists' }
          else {
            orders.get(id)!.set(pendingReceipt, order(pendingReceipt, 'awaiting_payment', quotes.get(saved.quoteId)!.quote.method))
            saved.operation = { ...saved.operation, status: 'mapped', receiptId: pendingReceipt }
          }
        }
        return send(saved.operation.status === 'pending' ? 202 : 200, { operation: saved.operation })
      }
      if (route === 'orders' && method === 'GET') return send(200, { items: [...(orders.get(id)?.values() ?? [])].reverse(), nextCursor: null })
      const [, receiptId, checkout] = route.split('/')
      const item = receiptId && readOrder(id, receiptId)
      if (!item) return fail(404, 'not_found')
      if (!checkout && method === 'GET') return send(200, item)
      if (checkout !== 'checkout' || method !== 'POST' || raw || !item.canResume) return fail(409, 'checkout_not_available')
      const form = renderRechargeCheckout({ action: `${cashierOrigin}/submit.php`, expiresAt: new Date(Date.now() + 30_000).toISOString(), fields: {
        pid: merchantId, type: item.method, out_trade_no: originalTradeNo, notify_url: `${callbackOrigin}/api/momo/payments/zpay/notify`, return_url: `${fakeConsoleOrigin}/billing/recharge/return/${id}/${item.receiptId}`,
        name: 'Fixture <额度> "归档"', money: '999999.99', param: item.receiptId, sign: providerSign, sign_type: 'MD5',
      } }, new Map([[cashierOrigin, callbackOrigin]]), { accountId: id, receiptId: item.receiptId, consoleOrigin: fakeConsoleOrigin, method: item.method, amountMinor: item.amountMinor })
      res.writeHead(form.status, Object.fromEntries(form.headers)); res.end(await form.text())
    } catch { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}') }
  })
  const base = await listen(server)
  try {
    const fixture = await consoleFixture(base, 'fixture-c1', flags.receipts, undefined, flags)
    origin = fixture.origin
    return { origin, seen, access, control, orders, operations, commands, releaseQuote: () => releaseQuote(), stop: async () => { releaseQuote(); await fixture.stop(); await close(server) } }
  } catch (error) { await close(server); throw error }
}
