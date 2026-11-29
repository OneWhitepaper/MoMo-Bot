import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { close, consoleFixture, listen } from './console-fixture.ts'

const account = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const receipt = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const operation = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const quote = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const base = `/api/platform/v1/billing-accounts/${account}/recharge`
const ops = '/api/platform/v1/operations/recharge'
const checkout = `${base}/orders/${receipt}/checkout`
const cashier = 'https://cashier.fixture.test'
const cookie = 'c1-fixture=verified'
const csp = `default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action ${cashier}`

async function fixture(t: import('node:test').TestContext) {
  const seen: Array<{ path: string; body: string; cookie?: string; origin?: string; auth?: string }> = []
  const control = { checkout: 'safe' as 'safe' | 'redirect' | 'bad_policy' | 'large' }
  const platform = createServer(async (req, res) => {
    const body = await new Promise<string>(resolve => { let data = ''; req.setEncoding('utf8'); req.on('data', part => { data += part }); req.on('end', () => resolve(data)) })
    seen.push({ path: req.url ?? '', body, cookie: req.headers.cookie, origin: req.headers.origin, auth: req.headers.authorization })
    res.setHeader('set-cookie', 'private-upstream=must-not-forward')
    if (req.url === checkout) {
      if (control.checkout === 'redirect') { res.writeHead(302, { location: `${cashier}/submit.php` }); res.end(); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': control.checkout === 'bad_policy' ? `form-action ${cashier}` : csp })
      res.end(control.checkout === 'large' ? '<!doctype html>' + 'w'.repeat(32_000) : `<!DOCTYPE html><form method="post" action="${cashier}/submit.php"><button>Fixture</button></form>`)
      return
    }
    res.setHeader('content-type', 'application/json')
    if (req.url === `${base}/offers`) res.end(JSON.stringify({ items: [{ offerId: 'fixture', methods: ['alipay', 'wxpay'], amountMinor: '1234', quotaUnits: '87654321', currency: 'CNY' }] }))
    else if (req.url === `${base}/orders`) { res.statusCode = 202; res.end(JSON.stringify({ operation: { operationId: operation, status: 'pending', receiptId: null, errorCode: null } })) }
    else if (req.url?.startsWith(ops)) { res.statusCode = 403; res.end(JSON.stringify({ error: { code: 'recharge_operator_required', message: 'private-upstream' } })) }
    else { res.statusCode = 404; res.end(JSON.stringify({ error: { code: 'not_found' } })) }
  })
  const origin = await listen(platform)
  t.after(() => close(platform))
  const console = await consoleFixture(origin, 'fixture-c1-proxy', 'true', undefined, { commerce: 'true', operations: 'true' })
  t.after(console.stop)
  const call = (path: string, init: RequestInit = {}) => fetch(`${console.origin}${path}`, { ...init, redirect: 'manual', headers: { cookie, origin: console.origin, ...init.headers } })
  return { call, seen, control, origin: console.origin }
}

test('commerce requires canonical cookie and origin requests and preserves the exact queued operation result', async t => {
  const f = await fixture(t)
  const offers = await f.call(`${base}/offers`)
  assert.equal(offers.status, 200)
  assert.equal((await offers.json()).items[0].amountMinor, '1234')
  const body = JSON.stringify({ operationId: operation, quoteId: quote })
  const options = { method: 'POST', headers: { 'content-type': 'application/json' }, body }
  assert.equal((await f.call(`${base}/orders?fake=1`, options)).status, 400)
  assert.equal((await f.call(`${base}/orders`, { ...options, headers: { ...options.headers, origin: 'null' } })).status, 403)
  assert.equal((await f.call(`${base}/orders`, { ...options, headers: { ...options.headers, authorization: 'Bearer fixture' } })).status, 401)
  assert.equal((await f.call(`${base}/orders`, { ...options, body: 'a'.repeat(9_000) })).status, 413)
  assert.equal(f.seen.length, 1)
  const queued = await f.call(`${base}/orders`, options)
  assert.equal(queued.status, 202)
  assert.deepEqual(await queued.json(), { operation: { operationId: operation, status: 'pending', receiptId: null, errorCode: null } })
  assert.equal(queued.headers.get('set-cookie'), null)
  assert.deepEqual(f.seen[1], { path: `${base}/orders`, body, cookie, origin: f.origin, auth: undefined })
  const denied = await f.call(`${ops}/attention`)
  assert.equal(denied.status, 403)
  assert.deepEqual(await denied.json(), { error: { code: 'recharge_operator_required' } })
})

test('checkout only proxies an empty form, never redirects, and retains an exact isolated CSP', async t => {
  const f = await fixture(t)
  const init = { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' }
  assert.equal((await f.call(checkout)).status, 404)
  assert.equal((await f.call(checkout, { ...init, body: 'paid=true' })).status, 400)
  assert.equal(f.seen.length, 0)
  const result = await f.call(checkout, init)
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('content-security-policy'), csp)
  assert.equal(result.headers.get('set-cookie'), null)
  assert.match(result.headers.get('cache-control')!, /no-store/)
  assert.equal(result.headers.get('referrer-policy'), 'no-referrer')
  assert.match(await result.text(), /<form method="post"/)
  for (const answer of ['redirect', 'bad_policy', 'large'] as const) {
    f.control.checkout = answer
    const failed = await f.call(checkout, init)
    assert.equal(failed.status, 503)
    assert.equal(failed.headers.get('location'), null)
    assert.doesNotMatch(await failed.text(), /cashier\.fixture/)
  }
})
