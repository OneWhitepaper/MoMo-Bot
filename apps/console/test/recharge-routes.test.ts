import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accountA, accountB, cookieA, cookieB, detail, history, inactiveAccount, orders, orgAccount, receiptA, receiptB, rechargeFixture, secondReceiptA } from './recharge-fixture.ts'

const read = (origin: string, path: string, cookie = cookieA, init: RequestInit = {}) => fetch(`${origin}${path}`, {
  ...init, redirect: 'manual', headers: { cookie, ...init.headers },
})
const safeHeaders = (response: Response) => {
  assert.match(response.headers.get('cache-control') ?? '', /no-store/)
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
}

for (const enabled of [undefined, '1']) {
  test(`receipt routes and API are off with flag ${enabled ?? 'unset'}`, async t => {
    const fixture = await rechargeFixture(enabled)
    t.after(fixture.stop)
    const billing = await read(fixture.origin, '/billing')
    assert.equal(billing.status, 200)
    assert.match(await billing.text(), /支付服务尚未开放/)
    for (const path of [history(), detail(), orders(), `${orders()}/${receiptA}`, `/billing/recharge/return/${accountA.id}/${receiptA}`]) {
      const response = await read(fixture.origin, path)
      assert.equal(response.status, 404, path)
      safeHeaders(response)
    }
    assert.equal(fixture.seen.some(item => item.path.includes('/recharge/')), false)
  })
}

test('enabled API forwards only exact receipt reads and fails closed on unavailable or malformed upstream results', async t => {
  const fixture = await rechargeFixture('true')
  t.after(fixture.stop)
  const path = orders()
  for (const [route, method, status] of [
    [path, 'POST', 404], [path, 'HEAD', 404], [`${path}/new/checkout`, 'GET', 404],
    [`${path}/?limit=1`, 'GET', 404], [`${path}?limit=1&limit=10`, 'GET', 400],
    [`${path}?cursor=invalid%2Fpage`, 'GET', 400], [`${path}?debug=1`, 'GET', 400],
    [`${path}/${receiptA}?paid=true`, 'GET', 400], ['/api/platform/v1/operations/recharge/attention', 'GET', 404],
  ] as const) {
    const response = await read(fixture.origin, route, cookieA, { method })
    assert.equal(response.status, status, route)
    safeHeaders(response)
  }
  assert.equal(fixture.seen.some(item => item.path.includes('/recharge/')), false)
  const listed = await read(fixture.origin, `${path}?limit=25`, cookieA, { headers: { authorization: 'Bearer synthetic-not-forwarded' } })
  assert.equal(listed.status, 200)
  safeHeaders(listed)
  assert.equal((await listed.json()).items[0].receiptId, receiptA)
  assert.deepEqual(fixture.seen.at(-1), { method: 'GET', path: `${path}?limit=25`, cookie: cookieA, authorization: undefined })
  const next = await read(fixture.origin, `${path}?limit=25&cursor=bmV4dC1maXh0dXJl`)
  assert.equal((await next.json()).items[0].receiptId, secondReceiptA)
  for (const answer of ['offline', 'invalid', 'redirect', 'large'] as const) {
    fixture.control.answer = answer
    const response = await read(fixture.origin, `${path}/${receiptA}`)
    assert.equal(response.status, 503)
    safeHeaders(response)
    assert.equal(response.headers.get('location'), null)
    assert.doesNotMatch(await response.text(), /private-fixture-upstream/)
  }
  assert.equal(fixture.seen.some(item => item.path === '/private-fixture-upstream'), false)
})

test('authorized SSR shows the selected read-only history and receipt, preserving role and owner boundaries', async t => {
  const fixture = await rechargeFixture('true')
  t.after(fixture.stop)
  const billing = await read(fixture.origin, '/billing')
  assert.equal(billing.status, 200)
  assert.match(await billing.text(), /查看充值订单/)
  const list = await read(fixture.origin, history())
  assert.equal(list.status, 200)
  safeHeaders(list)
  const listHtml = await list.text()
  assert.match(listHtml, /充值订单/)
  assert.match(listHtml, new RegExp(receiptA))
  assert.doesNotMatch(listHtml, new RegExp(secondReceiptA))
  const page = await read(fixture.origin, `${detail()}&paid=true#success`)
  assert.equal(page.status, 200)
  safeHeaders(page)
  const details = await page.text()
  assert.match(details, /已确认收款，额度待到账/)
  assert.match(details, /¥9,007,199,254,740,993\.01/)
  assert.doesNotMatch(details, /额度已到账|继续支付|创建充值订单/)
  const unauthorized = await read(fixture.origin, detail(), cookieB)
  assert.match(await unauthorized.text(), /未找到此充值订单/)
  assert.equal((await read(fixture.origin, `${orders()}/${receiptA}`, cookieB)).status, 404)
  assert.equal((await read(fixture.origin, `${orders(accountB)}/${receiptA}`, cookieB)).status, 404)
  const own = await read(fixture.origin, detail(receiptB, accountB), cookieB)
  assert.match(await own.text(), /¥99\.99/)
  assert.equal((await read(fixture.origin, orders(orgAccount), cookieB)).status, 403)
  assert.match(await (await read(fixture.origin, history(orgAccount), cookieB)).text(), /无权查看充值订单/)
  assert.match(await (await read(fixture.origin, history(orgAccount))).text(), /还没有充值订单/)
  assert.match(await (await read(fixture.origin, history(inactiveAccount))).text(), /此计费账户尚未就绪/)
  assert.equal((await read(fixture.origin, `${orders()}/${receiptA}`, '')).status, 401)
})

test('return and authentication redirects keep canonical internal IDs and never repeat the payment query', async t => {
  const fixture = await rechargeFixture('true')
  t.after(fixture.stop)
  const path = `/billing/recharge/return/${accountA.id}/${receiptA}`
  const returned = await read(fixture.origin, `${path}?trade_status=TRADE_SUCCESS&sign=fixture-private-field&return_url=https%3A%2F%2Foutside.test`, '')
  assert.equal(returned.status, 303)
  assert.equal(returned.headers.get('location'), detail())
  safeHeaders(returned)
  assert.equal(await returned.text(), '')
  assert.equal(fixture.seen.some(item => item.path.includes('/recharge/')), false)
  const direct = await read(fixture.origin, `${detail()}&sign=fixture-private-field`, '')
  assert.equal(direct.status, 302)
  safeHeaders(direct)
  assert.equal(new URL(direct.headers.get('location')!, fixture.origin).searchParams.get('next'), detail())
  const malformed = await read(fixture.origin, `${path}%2F`, '')
  assert.equal(malformed.status, 404)
  assert.equal(malformed.headers.get('location'), null)
})
