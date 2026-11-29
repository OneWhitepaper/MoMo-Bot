import assert from 'node:assert/strict'
import { createServer, request, type IncomingHttpHeaders } from 'node:http'
import { test } from 'node:test'
import { close, consoleFixture, listen } from './console-fixture.ts'
import { createPlatformServer } from '../../platform/src/server.ts'
import { createFixtureDatabase, createMailbox, createTestConfig } from '../../platform/test/fixture.ts'

const ingressSecret = 'fixture-ingress-' + 'i'.repeat(40)
const proxySecret = 'fixture-platform-' + 'p'.repeat(40)
const recharge = '/api/platform/v1/billing-accounts/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/recharge/offers'

test('built Nuxt verifies ingress for generic and recharge routes and keeps the proof out of SSR', { timeout: 60_000 }, async t => {
  const observed: Array<{ path: string; headers: IncomingHttpHeaders }> = []
  const upstream = createServer((req, res) => {
    observed.push({ path: req.url!, headers: req.headers })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.url === recharge ? { items: [{ offerId: 'fixture', methods: ['alipay'], amountMinor: '1000', quotaUnits: '2000', currency: 'CNY' }] } : req.url === '/api/platform/v1/session' ? { user: { id: 'fixture-user', name: 'Fixture', email: 'fixture@example.test', emailVerified: true }, organizations: [], platformOperator: false } : { ok: true }))
  })
  const origin = await listen(upstream)
  const fixture = await consoleFixture(origin, proxySecret, 'true', undefined, { commerce: 'true' }, { peers: '127.0.0.1', secret: ingressSecret })
  t.after(async () => { await fixture.stop(); await close(upstream) })
  const call = (path: string, headers: IncomingHttpHeaders | string[]) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const outgoing = request(fixture.origin, { path, headers, agent: false }, incoming => {
      let text = ''
      incoming.setEncoding('utf8').on('data', part => { text += part }).once('end', () => resolve({ status: incoming.statusCode!, text }))
      incoming.once('error', reject)
    })
    outgoing.once('error', reject).end()
  })
  const headers = { cookie: 'fixture=synthetic-account', 'x-momo-ingress-ip': '203.0.113.40', 'x-momo-ingress-secret': ingressSecret,
    'x-momo-client-ip': '198.51.100.1', 'x-momo-proxy-secret': 'forged', 'x-momo-console-authority': 'forged.test',
    'x-forwarded-for': '198.51.100.2', forwarded: 'for=198.51.100.3', 'x-real-ip': '198.51.100.4' }
  for (const path of ['/api/platform/v1/echo', recharge]) {
    assert.equal((await call(path, headers)).status, 200)
    const seen = observed.at(-1)!
    assert.equal(seen.path, path)
    assert.equal(seen.headers['x-momo-client-ip'], '203.0.113.40')
    assert.equal(seen.headers['x-momo-proxy-secret'], proxySecret)
    for (const name of ['x-momo-ingress-ip', 'x-momo-ingress-secret', 'x-momo-console-authority', 'forwarded', 'x-forwarded-for', 'x-real-ip']) assert.equal(seen.headers[name], undefined)
  }
  observed.length = 0
  for (const invalid of [
    { ...headers, 'x-momo-ingress-secret': 'wrong' }, { ...headers, 'x-momo-ingress-ip': '203.0.113.40, 203.0.113.41' },
    ['host', new URL(fixture.origin).host, 'x-momo-ingress-ip', '203.0.113.40', 'x-momo-ingress-secret', ingressSecret, 'X-MoMo-Ingress-Secret', ingressSecret],
  ]) assert.equal((await call('/api/platform/v1/echo', invalid)).status, 400)
  assert.equal(observed.length, 0)
  assert.equal((await call('/api/platform/v1/echo', { 'x-momo-client-ip': '198.51.100.1', 'x-momo-proxy-secret': 'forged' })).status, 200)
  assert.equal(observed.at(-1)?.headers['x-momo-client-ip'], '127.0.0.1')
  observed.length = 0
  const rendered = await call('/workspaces', headers)
  assert.equal(rendered.status, 200)
  assert.doesNotMatch(rendered.text, new RegExp(`${ingressSecret}|${proxySecret}|203\\.0\\.113\\.40`))
  assert.ok(observed.some(seen => seen.path === '/api/platform/v1/session'))
  for (const seen of observed) {
    assert.equal(seen.headers['x-momo-client-ip'], '203.0.113.40')
    assert.equal(seen.headers['x-momo-ingress-secret'], undefined)
  }
})

test('built Nuxt and platform keep OTP source limits separate after the authenticated ingress hop', { timeout: 120_000 }, async t => {
  const database = await createFixtureDatabase()
  const mailbox = createMailbox()
  const config = { ...createTestConfig('http://127.0.0.1:3001'), trustedProxyPeers: ['127.0.0.1'], proxySecret }
  const platform = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail })
  let fixture: Awaited<ReturnType<typeof consoleFixture>> | undefined
  t.after(async () => { await fixture?.stop(); await close(platform); await database.close() })
  fixture = await consoleFixture(await listen(platform), proxySecret, undefined, undefined, undefined, { peers: '127.0.0.1', secret: ingressSecret })
  const send = (address: string, index: number) => fetch(`${fixture!.origin}/api/auth/email-otp/send-verification-otp`, {
    method: 'POST', headers: { origin: config.origin, 'content-type': 'application/json', 'x-momo-ingress-ip': address, 'x-momo-ingress-secret': ingressSecret,
      'x-forwarded-for': '198.51.100.1', 'x-momo-client-ip': '198.51.100.2' },
    body: JSON.stringify({ email: `ingress-${address.replaceAll('.', '-')}-${index}@example.test`, type: 'sign-in' }),
  })
  for (const address of ['203.0.113.50', '203.0.113.51']) {
    for (let index = 1; index <= 5; index++) assert.equal((await send(address, index)).status, 200)
    assert.equal((await send(address, 6)).status, 429)
  }
  assert.equal(mailbox.messages.length, 10)
})
