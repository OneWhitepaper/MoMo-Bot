import { createServer } from 'node:http'
import type { BillingAccountSummary, PlatformSession } from '@momo/platform-contracts'
import { close, consoleFixture, listen } from './console-fixture.ts'

export const accountA: BillingAccountSummary = { id: '11111111-1111-4111-8111-111111111111', name: '凭证验证个人账户', kind: 'personal', organizationId: null, canManage: true }
export const accountB: BillingAccountSummary = { id: '22222222-2222-4222-8222-222222222222', name: '另一位用户的个人账户', kind: 'personal', organizationId: null, canManage: true }
export const orgAccount: BillingAccountSummary = { id: '33333333-3333-4333-8333-333333333333', name: '凭证验证组织', kind: 'organization', organizationId: '44444444-4444-4444-8444-444444444444', canManage: true }
export const inactiveAccount: BillingAccountSummary = { id: '88888888-8888-4888-8888-888888888888', name: '待启用组织', kind: 'organization', organizationId: '99999999-9999-4999-8999-999999999999', canManage: true }
export const receiptA = '55555555-5555-4555-8555-555555555555'
export const secondReceiptA = '66666666-6666-4666-8666-666666666666'
export const receiptB = '77777777-7777-4777-8777-777777777777'
export const cookieA = 'recharge-fixture-user=alpha'
export const cookieB = 'recharge-fixture-user=bravo'
export const orders = (account = accountA) => `/api/platform/v1/billing-accounts/${account.id}/recharge/orders`
export const history = (account = accountA) => `/billing/recharge?account=${account.id}`
export const detail = (receipt = receiptA, account = accountA) => `/billing/recharge/${receipt}?account=${account.id}`
const cursor = 'bmV4dC1maXh0dXJl'
const receipt = {
  receiptId: receiptA, offerId: 'fixture', method: 'wxpay', currency: 'CNY', amountMinor: '900719925474099301', quotaUnits: '5000000',
  state: 'paid_credit_pending', createdAt: '2026-11-22T08:00:00.000Z', paidAt: '2026-11-22T08:01:00.000Z', creditedAt: null,
  canResume: false, resolution: 'none', recovery: 'not_required', recordedReturnMinor: '0',
}
const secondReceipt = { ...receipt, receiptId: secondReceiptA, method: 'alipay', amountMinor: '1205', state: 'credited', creditedAt: '2026-11-22T08:02:00.000Z', createdAt: '2026-11-21T08:00:00.000Z' }

export async function rechargeFixture(enabled?: string) {
  const seen: Array<{ method: string | undefined; path: string; cookie: string | undefined; authorization: string | undefined }> = []
  const control = { answer: 'normal' as 'normal' | 'offline' | 'invalid' | 'redirect' | 'large' }
  const upstream = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const { pathname } = url
    const cookie = req.headers.cookie
    seen.push({ method: req.method, path: pathname + url.search, cookie, authorization: req.headers.authorization })
    const cookies = cookie?.split(';').map(item => item.trim()) ?? []
    const subject = cookies.includes(cookieA) ? 'alpha' : cookies.includes(cookieB) ? 'bravo' : null
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'public, max-age=600', 'referrer-policy': 'unsafe-url' })
      res.end(JSON.stringify(body))
    }
    if (!subject) return send(401, { error: { code: 'sign_in_required' } })
    const personal = subject === 'alpha' ? accountA : accountB
    const organization = { ...orgAccount, canManage: subject === 'alpha' }
    const accounts = [personal, organization, ...(subject === 'alpha' ? [inactiveAccount] : [])]
    const session: PlatformSession = { user: { id: subject, name: subject, email: `${subject}@example.test` },
      organizations: [{ id: orgAccount.organizationId!, name: orgAccount.name, role: subject === 'alpha' ? 'owner' : 'member' },
        ...(subject === 'alpha' ? [{ id: inactiveAccount.organizationId!, name: inactiveAccount.name, role: 'owner' as const }] : [])], expiresAt: '2030-01-01T00:00:00.000Z' }
    if (pathname === '/api/platform/v1/session') return send(200, session)
    if (pathname === '/api/platform/v1/billing-accounts') return send(200, { accounts })
    const match = /^\/api\/platform\/v1\/billing-accounts\/([^/]+)(?:\/recharge\/orders(?:\/([^/]+))?)?$/.exec(pathname)
    if (!match) return send(410, { forwardedUnexpectedPath: true })
    const account = accounts.find(item => item.id === match[1])
    if (!account) return send(404, { error: { code: 'billing_account_not_found' } })
    if (!pathname.includes('/recharge/')) return send(200, { account, status: account === inactiveAccount ? 'inactive' : 'ready', quota: null })
    if (!account.canManage) return send(403, { error: { code: 'permission_denied' } })
    if (account === inactiveAccount) return send(409, { error: { code: 'billing_account_not_ready' } })
    if (control.answer === 'offline') return send(503, { error: { message: 'private-fixture-upstream' } })
    if (control.answer === 'invalid') return send(200, { ...receipt, checkoutForm: 'private-fixture-upstream' })
    if (control.answer === 'large') return send(200, { ...receipt, checkoutForm: 'private-fixture-upstream'.repeat(5000) })
    if (control.answer === 'redirect') {
      res.writeHead(302, { location: '/private-fixture-upstream' }); res.end(); return
    }
    const receiptId = match[2]
    const owned = account === accountA ? [receipt, secondReceipt] : account === accountB ? [{ ...receipt, receiptId: receiptB, amountMinor: '9999' }] : []
    if (receiptId) {
      const order = owned.find(item => item.receiptId === receiptId)
      return order ? send(200, order) : send(404, { error: { code: 'not_found' } })
    }
    if (account === accountA) {
      return url.searchParams.get('cursor') === cursor ? send(200, { items: [secondReceipt], nextCursor: null }) : send(200, { items: [receipt], nextCursor: cursor })
    }
    return send(200, { items: owned, nextCursor: null })
  })
  const origin = await listen(upstream)
  try {
    const fixture = await consoleFixture(origin, 'fixture-proxy-credential', enabled)
    return { origin: fixture.origin, seen, control, stop: async () => { await fixture.stop(); await close(upstream) } }
  } catch (error) { await close(upstream); throw error }
}
