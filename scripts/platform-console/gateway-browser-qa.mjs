import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertPricingFixtureIdentity } from '../platform-gateway/management-fixture.mjs'
const qaArgs = process.argv.slice(3)
assert.ok(qaArgs.length === 0 || (qaArgs.length === 1 && ['--pricing-mobile-only', '--z1-pricing-mobile-only'].includes(qaArgs[0])), 'Only --pricing-mobile-only or --z1-pricing-mobile-only is supported after the fixture JSON path')
const candidateMobileOnly = qaArgs[0] === '--z1-pricing-mobile-only'
const pricingMobileOnly = qaArgs[0] === '--pricing-mobile-only' || candidateMobileOnly
const pricingComposition = candidateMobileOnly ? 'z1-candidate' : 'm5'
const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'))
assert.equal(fixture.fixtureKind, 'momo-platform-console')
assert.ok(fixture.gateway, 'Start the isolated console fixture with --gateway-binary')
if (pricingMobileOnly) {
  assert.ok(fixture.gateway.pricing, candidateMobileOnly ? 'Mobile-only qualification requires explicit candidate pricing fixture metadata' : 'Mobile-only qualification requires explicit accepted pricing fixture metadata')
}
const fixtureIdentity = fixture.gateway.pricing ? assertPricingFixtureIdentity(fixture.gateway.pricing, pricingComposition) : undefined
if (pricingMobileOnly) assert.equal(fixture.gateway.pricing.models?.token, 'gpt-4')
for (const value of [fixture.consoleOrigin, fixture.platformOrigin, fixture.mailboxUrl, fixture.gateway.relayOrigin, fixture.gateway.controlsUrl]) {
  const url = new URL(value)
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.protocol, 'http:')
  assert.ok(url.port && !url.username && !url.password)
}
assert.match(new URL(fixture.gateway.controlsUrl).pathname, /^\/gateway\/[a-f0-9]{48}$/)
const origin = fixture.consoleOrigin
const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright')
const browser = await chromium.launch({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined })
const owner = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC', permissions: ['clipboard-read', 'clipboard-write'] })
const member = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'UTC' })
const page = await owner.newPage()
const memberPage = await member.newPage()
const logs = [], checks = []
const expectedNetworkFailures = new Set()
const check = name => { checks.push(name); console.log(`PASS ${name}`) }
for (const current of [page, memberPage]) {
  current.on('pageerror', error => logs.push({ type: 'pageerror', message: error.message }))
  current.on('console', message => { if (['error', 'warning'].includes(message.type())) logs.push({ type: message.type(), message: message.text(), url: message.location().url }) })
}
const visible = locator => locator.waitFor({ state: 'visible', timeout: 10000 })
const unique = Date.now().toString(36)
const ownerEmail = `wallet-owner-${unique}@example.test`
const memberEmail = `wallet-member-${unique}@example.test`
const organizationName = `钱包验证 ${unique}`
const base = '/api/platform/v1/billing-accounts'
async function api(context, path) {
  const response = await context.request.get(origin + path)
  assert.equal(response.status(), 200)
  return response.json()
}
async function signIn(current, email) {
  await current.getByRole('textbox', { name: '邮箱', exact: false }).fill(email)
  await current.getByRole('button', { name: '获取验证码', exact: true }).click()
  await visible(current.getByRole('textbox', { name: '邮箱验证码' }))
  const mailbox = await (await fetch(fixture.mailboxUrl)).json()
  const code = mailbox.filter(mail => mail.to === email && mail.subject.includes('验证码')).at(-1)?.text.match(/\d{8}/)?.[0]
  assert.ok(code)
  await current.getByRole('textbox', { name: '邮箱验证码' }).fill(code)
  await current.getByRole('button', { name: '登录', exact: true }).click()
  await current.waitForURL(url => url.pathname !== '/login')
}
async function selectWallet(current, label) {
  await current.getByRole('combobox', { name: '计费账户', exact: true }).click()
  await current.getByRole('option', { name: label, exact: true }).click()
  await visible(current.getByRole('combobox', { name: '计费账户', exact: true }).filter({ hasText: label }))
}
async function activate(accountId) {
  await visible(page.getByRole('button', { name: '启用模型服务', exact: true }))
  await page.getByRole('button', { name: '启用模型服务', exact: true }).click()
  await visible(page.getByRole('heading', { name: '允许模型', exact: true }))
  assert.equal((await api(owner, `${base}/${accountId}`)).quota.remaining, '0')
}
async function fund(accountId, quota) {
  const response = await fetch(fixture.gateway.controlsUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'fund', accountId, quota }) })
  assert.equal(response.status, 204)
  await page.reload()
  await visible(page.getByRole('heading', { name: '允许模型', exact: true }))
}
async function createKey(name) {
  await page.getByRole('button', { name: '创建密钥', exact: true }).click()
  const form = page.locator('form').filter({ has: page.getByRole('button', { name: '创建并记录操作' }) })
  await form.getByLabel('密钥名称', { exact: false }).fill(name)
  await form.getByLabel('额度上限（原生 quota）', { exact: false }).fill('100000')
  await form.getByRole('combobox', { name: '允许模型', exact: false }).click()
  await page.getByRole('option', { name: fixture.gateway.modelId, exact: true }).click()
  await page.keyboard.press('Escape')
  await form.getByLabel('有效期至（本地时间）', { exact: false }).fill(new Date(Date.now() + 3600000).toISOString().slice(0, 16))
  const created = page.waitForResponse(response => response.url().endsWith('/keys') && response.request().method() === 'POST')
  await form.getByRole('button', { name: '创建并记录操作' }).click()
  const response = await created
  assert.ok(response.ok())
  const { operation } = await response.json()
  assert.equal(operation.status, 'succeeded')
  await visible(page.getByText(name, { exact: true }))
  return operation
}
async function receiveKey(copy = true) {
  const received = page.waitForResponse(response => response.url().endsWith('/delivery'))
  await page.getByRole('button', { name: '领取密钥', exact: true }).first().click()
  const response = await received
  assert.equal(response.status(), 200)
  assert.equal(response.headers()['cache-control'], 'no-store')
  const delivery = await response.json()
  await visible(page.getByLabel('本次交付的 API 密钥'))
  assert.ok(await page.getByLabel('本次交付的 API 密钥').inputValue() === delivery.secret, 'The creator receives the same transient secret')
  if (copy) {
    await page.getByRole('button', { name: '复制并确认交付', exact: true }).click()
    await visible(page.getByText(/交付已确认/))
    assert.equal(await page.getByLabel('本次交付的 API 密钥').count(), 0)
    assert.ok(await page.evaluate(() => navigator.clipboard.readText()) === delivery.secret, 'Copied secret matches its delivery')
  }
  assert.equal(await page.evaluate(value => [...Object.values(sessionStorage), ...Object.values(localStorage)].some(item => item.includes(value)), delivery.secret), false)
  assert.equal(JSON.stringify(await owner.storageState()).includes(delivery.secret), false)
  assert.equal(page.url().includes(delivery.secret), false)
  return delivery.secret
}
async function relay(key, expected = 200) {
  const response = await fetch(fixture.gateway.relayOrigin + '/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: fixture.gateway.modelId, messages: [{ role: 'user', content: 'isolated browser acceptance' }], max_tokens: 32 }) })
  assert.equal(response.status, expected)
  await response.body?.cancel()
}
async function settled(accountId, count) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const result = await api(owner, `${base}/${accountId}/usage?limit=100`)
    if (result.items.length === count) return result
    await delay(50)
  }
  throw new Error('Expected native consumption records did not settle')
}
async function shot(name) { await page.screenshot({ path: join(fixture.evidence, name), fullPage: true, mask: [page.locator('#key-secret')] }) }
async function pricingQa({ mobileOnly = false } = {}) {
  assert.deepEqual(assertPricingFixtureIdentity(fixture.gateway.pricing, pricingComposition), fixtureIdentity)
  const models = fixture.gateway.pricing.models
  const priceRequests = [], priceResponses = [], barriers = []
  const requests = current => current.on('request', request => {
    const url = new URL(request.url())
    if (!url.pathname.endsWith('/model-price')) return
    assert.equal(request.method(), 'GET')
    assert.match(url.pathname, /^\/api\/platform\/v1\/billing-accounts\/[a-f0-9-]{36}\/model-price$/)
    assert.deepEqual([...url.searchParams.keys()], ['model'])
    assert.ok(url.searchParams.get('model'))
    priceRequests.push({ accountId: url.pathname.split('/')[5], model: url.searchParams.get('model') })
  })
  requests(page)
  requests(memberPage)
  async function control(body) {
    const response = await fetch(fixture.gateway.controlsUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal(response.status, 204)
  }
  const button = (model, current = page) => current.getByRole('button', { name: `${model}的价格说明`, exact: true })
  const region = (model, current = page) => current.getByRole('region', { name: `${model}的价格说明`, exact: true })
  const allRegions = (current = page) => current.getByRole('region', { name: /的价格说明$/ })
  async function recordPriceResponse(returned, model) {
    if (returned.status() === 200) {
      const body = await returned.json()
      assert.deepEqual(Object.keys(body).sort(), ['contextBounds', 'currency', 'dependencies', 'groupMultiplier', 'includedInInput', 'kind', 'modelId', 'rates', 'reason', 'snapshot'].sort())
      assert.equal(body.modelId, model)
      assert.equal(body.snapshot.source, 'gateway_model_pricing')
      priceResponses.push({ accountId: new URL(returned.url()).pathname.split('/')[5], model: body.modelId, kind: body.kind, rates: body.rates, snapshot: body.snapshot })
    }
  }
  async function open(model, current = page) {
    const response = current.waitForResponse(item => new URL(item.url()).pathname.endsWith('/model-price') && new URL(item.url()).searchParams.get('model') === model)
    await button(model, current).click()
    const returned = await response
    await recordPriceResponse(returned, model)
    await visible(region(model, current))
    return returned
  }
  async function rates(model, values, current = page) {
    await visible(region(model, current).getByText(values[0], { exact: true }))
    assert.deepEqual(await region(model, current).locator('dd').allTextContents(), values)
    assert.equal(await allRegions(current).count(), 1)
  }
  async function rateTextGeometry(model) {
    return region(model).locator('dt, dd').evaluateAll(nodes => nodes.map(node => {
      const rect = value => ({ left: value.left, top: value.top, right: value.right, bottom: value.bottom })
      const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
      const intersection = { ...viewport }, ancestors = [], unsupported = [], hidden = []
      for (let ancestor = node; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor)
        if (style.visibility !== 'visible' || style.display === 'none' || Number(style.opacity) === 0) hidden.push(ancestor.tagName)
        if (style.clipPath !== 'none' || style.clip !== 'auto' || style.maskImage !== 'none') unsupported.push({ tag: ancestor.tagName, clipPath: style.clipPath, clip: style.clip, maskImage: style.maskImage })
        const paint = /\b(paint|strict|content)\b/.test(style.contain)
        const clipX = paint || style.overflowX !== 'visible'
        const clipY = paint || style.overflowY !== 'visible'
        if (!clipX && !clipY) continue
        const box = ancestor.getBoundingClientRect()
        const client = { left: box.left + ancestor.clientLeft, top: box.top + ancestor.clientTop, right: box.left + ancestor.clientLeft + ancestor.clientWidth, bottom: box.top + ancestor.clientTop + ancestor.clientHeight }
        ancestors.push({ tag: ancestor.tagName, className: ancestor.className, overflowX: style.overflowX, overflowY: style.overflowY, contain: style.contain, clipX, clipY, client, scrollLeft: ancestor.scrollLeft, scrollTop: ancestor.scrollTop })
        if (clipX) { intersection.left = Math.max(intersection.left, client.left); intersection.right = Math.min(intersection.right, client.right) }
        if (clipY) { intersection.top = Math.max(intersection.top, client.top); intersection.bottom = Math.min(intersection.bottom, client.bottom) }
      }
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT), textRects = []
      while (walker.nextNode()) {
        if (!walker.currentNode.textContent.trim()) continue
        const range = document.createRange()
        range.selectNodeContents(walker.currentNode)
        textRects.push(...Array.from(range.getClientRects(), rect))
      }
      const inside = value => value.right > value.left && value.bottom > value.top && value.left >= intersection.left - 0.5 && value.right <= intersection.right + 0.5 && value.top >= intersection.top - 0.5 && value.bottom <= intersection.bottom + 0.5
      const unobscured = value => {
        const hit = document.elementFromPoint((value.left + value.right) / 2, (value.top + value.bottom) / 2)
        return hit === node || node.contains(hit)
      }
      return { tag: node.tagName, text: node.textContent, viewport, intersection, ancestors, textRects, unsupported, hidden, readable: hidden.length === 0 && unsupported.length === 0 && textRects.length > 0 && textRects.every(value => inside(value) && unobscured(value)) }
    }))
  }
  function requireReadable(rows) {
    for (const row of rows) assert.equal(row.readable, true, `Price text is clipped, hidden or obscured: ${row.text}`)
  }
  async function mobileRates(model, values, colorScheme) {
    const labels = ['输入', '输出', '缓存读取', '12 小时缓存写入']
    const expected = labels.flatMap((label, index) => [label, values[index]])
    await page.evaluate(() => document.fonts.ready)
    const scroller = region(model).locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " console-table-wrap ")]')
    assert.equal(await scroller.count(), 1)
    const scrollState = () => scroller.evaluate(node => ({ left: node.scrollLeft, top: node.scrollTop, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth }))
    const initialScroll = await scrollState()
    assert.ok(initialScroll.left > 0 && initialScroll.scrollWidth > initialScroll.clientWidth, 'Clicking the price button must reproduce the initial right-edge table position')
    const initial = await rateTextGeometry(model)
    assert.deepEqual(initial.map(row => row.text), expected)
    assert.throws(() => requireReadable(initial), /Price text is clipped, hidden or obscured/, 'The readability assertion must reject the original clipped state despite passing DOM rate checks')
    await page.screenshot({ path: join(fixture.evidence, `pricing-mobile-${colorScheme}-initial-clipped.png`) })
    const targets = region(model).locator('dt, dd'), readings = []
    for (let index = 0; index < expected.length; index++) {
      const beforeScroll = await scrollState()
      await targets.nth(index).scrollIntoViewIfNeeded()
      const rows = await rateTextGeometry(model)
      assert.deepEqual(rows.map(row => row.text), expected)
      requireReadable([rows[index]])
      const afterScroll = await scrollState()
      const screenshot = `pricing-mobile-${colorScheme}-${index % 2 ? 'rate' : 'category'}-${Math.floor(index / 2)}.png`
      await page.screenshot({ path: join(fixture.evidence, screenshot) })
      readings.push({ index, text: expected[index], beforeScroll, afterScroll, geometry: rows[index], screenshot })
    }
    assert.ok(readings.some(reading => reading.afterScroll.left < initialScroll.left), 'Reading the rates must exercise the existing table horizontal scroll')
    return { colorScheme, viewport: { width: 390, height: 844 }, negativeControl: { oldDomRateChecksPassed: true, newReadabilityAssertionRejected: true, screenshot: `pricing-mobile-${colorScheme}-initial-clipped.png`, scroll: initialScroll, geometry: initial }, readings, assertion: 'Every nonempty text-node Range rectangle fits viewport intersected with every clipping ancestor client box; visible styles and text-centre hit testing also pass. Targets are read sequentially through native scrolling, not assumed simultaneously visible.' }
  }
  async function closePrice(model, current = page) {
    await button(model, current).click()
    assert.equal(await allRegions(current).count(), 0)
    assert.equal(await button(model, current).getAttribute('aria-expanded'), 'false')
  }
  async function noPrefetch() {
    const count = priceRequests.length
    await page.waitForLoadState('networkidle')
    assert.equal(priceRequests.length, count)
    assert.equal(await allRegions().count(), 0)
  }
  async function assertSSR(response, forbidden = []) {
    assert.ok(response && response.status() === 200)
    const html = await response.text()
    for (const value of ['gateway_model_pricing', 'groupMultiplier', '"fixed_tokens"', ...forbidden]) assert.equal(html.includes(value), false, `SSR must not include private price or cross-account data: ${value}`)
  }
  async function delayedRealResponse(accountId, model) {
    const pattern = `${origin}${base}/${accountId}/model-price?model=${encodeURIComponent(model)}`
    let release, reached, done
    const releasePromise = new Promise(resolve => { release = resolve })
    const reachedPromise = new Promise(resolve => { reached = resolve })
    const finished = new Promise(resolve => { done = resolve })
    const handler = async route => {
      record.started = true
      try {
        const response = await route.fetch()
        const body = await response.body()
        reached({ status: response.status(), body: JSON.parse(body.toString()) })
        await releasePromise
        try { await route.fulfill({ response, body }) }
        catch (error) { assert.match(error.message, /closed|aborted|cancelled|canceled|Target page/); }
      } finally { done() }
    }
    await page.route(pattern, handler, { times: 1 })
    const record = { release, finished, pattern, handler, started: false }
    barriers.push(record)
    return { reached: Promise.race([reachedPromise, delay(10000).then(() => { throw new Error('A real pricing response did not reach the barrier') })]), async release() { release(); await finished; await page.unroute(pattern, handler) } }
  }
  try {
    if (mobileOnly) {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.goto(origin + '/models')
      await page.waitForURL(url => url.pathname === '/login')
      await signIn(page, ownerEmail)
      const personal = (await api(owner, base)).accounts.find(account => account.kind === 'personal')
      assert.ok(personal)
      await activate(personal.id)
      await fund(personal.id, '1000000')
      const mobile = []
      for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme })
        await assertSSR(await page.reload())
        await visible(button(models.token))
        const response = await open(models.token)
        assert.equal(response.status(), 200)
        const values = ['USD 2 / 百万 Token', 'USD 6 / 百万 Token', 'USD 0.25 / 百万 Token', 'USD 4 / 百万 Token']
        await rates(models.token, values)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), colorScheme === 'dark')
        mobile.push(await mobileRates(models.token, values, colorScheme))
        check(`390px ${colorScheme}: initial clipped text is rejected; all four exact category/rate pairs are readable sequentially through the existing table scroll`)
      }
      let transportRecovery
      if (candidateMobileOnly) {
        const unavailable = `${origin}${base}/${personal.id}/model-price?model=${encodeURIComponent(models.token)}`
        try {
          await closePrice(models.token)
          await control({ action: 'pricing-transport', enabled: false })
          const failed = await open(models.token)
          assert.equal(failed.status(), 503)
          await visible(region(models.token).getByRole('alert'))
          assert.equal(await region(models.token).locator('dd').count(), 0)
          const retry = region(models.token).getByRole('button', { name: '重试价格', exact: true })
          await retry.focus()
          await page.keyboard.press('Tab')
          assert.equal(await region(models.token).getByRole('alert').count(), 1)
          const retried = page.waitForResponse(response => response.url() === unavailable)
          await retry.click()
          assert.equal((await retried).status(), 503)
          await visible(region(models.token).getByRole('alert'))
          assert.equal(await region(models.token).locator('dd').count(), 0)
          await control({ action: 'pricing-transport', enabled: true })
          const recovered = page.waitForResponse(response => response.url() === unavailable)
          await retry.click()
          const response = await recovered
          assert.equal(response.status(), 200)
          await recordPriceResponse(response, models.token)
          await rates(models.token, ['USD 2 / 百万 Token', 'USD 6 / 百万 Token', 'USD 0.25 / 百万 Token', 'USD 4 / 百万 Token'])
          assert.equal(await region(models.token).getByRole('alert').count(), 0)
          await page.waitForLoadState('networkidle')
          const deliberateErrors = logs.filter(entry => entry.type === 'error' && entry.url === unavailable && entry.message === 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)')
          assert.equal(deliberateErrors.length, 2, 'Only the two deliberate 503 requests may report a browser error')
          assert.deepEqual(logs.filter(entry => !deliberateErrors.includes(entry)), [], 'No unrelated mobile browser error or hydration warning')
          assert.equal(priceRequests.length, 5)
          assert.equal(priceResponses.length, 3)
          transportRecovery = { accountId: personal.id, model: models.token, url: unavailable, responseStatuses: [503, 503, 200], unavailableAlertPersisted: true, unavailableRatesAbsent: true, recoveredExactRates: true, sameChild: true, mechanism: fixture.gateway.pricing.transport }
          check('same-child candidate transport returns two actual 503 responses with persistent alert and no rates; retry recovers exact personal rates')
        } finally { await control({ action: 'pricing-transport', enabled: true }) }
      } else assert.deepEqual(logs, [], 'No mobile browser error or hydration warning')
      await writeFile(join(fixture.evidence, 'gateway-browser-mobile-qa.json'), JSON.stringify({ status: 'passed', lane: candidateMobileOnly ? 'z1-pricing-mobile-only' : 'pricing-mobile-only', checks, logs, mobile, priceRequests, priceResponses, fixtureIdentity, transportRecovery, fixtureBinarySha256: fixtureIdentity.binarySha256, nativeSource: candidateMobileOnly ? 'combined Z1 candidate' : 'accepted M2', consoleBuild: 'unchanged accepted M4', nativeSettlementRerun: false, fullBrowserRerun: false }, null, 2))
      return
    }
    await page.goto(origin + '/models')
    await page.waitForURL(url => url.pathname === '/login')
    await signIn(page, ownerEmail)
    const personal = (await api(owner, base)).accounts.find(account => account.kind === 'personal')
    assert.ok(personal)
    assert.equal(priceRequests.length, 0)
    assert.equal(await allRegions().count(), 0)
    await activate(personal.id)
    await fund(personal.id, '1000000')
    await noPrefetch()
    assert.equal(priceRequests.length, 0)
    assert.equal(await button(models.defaultOnly).count(), 1)
    assert.equal(await button(models.vipOnly).count(), 0)
    check('inactive and collapsed models make no price request; actual native catalog respects ordinary wallet group')
    const token = button(models.token)
    await token.focus()
    const firstResponse = page.waitForResponse(response => response.url().includes('/model-price?model=gpt-4') && response.request().method() === 'GET')
    await page.keyboard.press('Enter')
    const first = await (await firstResponse).json()
    await rates(models.token, ['USD 2 / 百万 Token', 'USD 6 / 百万 Token', 'USD 0.25 / 百万 Token', 'USD 4 / 百万 Token'])
    assert.equal(await token.getAttribute('aria-expanded'), 'true')
    const controlled = await token.getAttribute('aria-controls')
    assert.ok(controlled)
    assert.equal(await page.locator(`[id="${controlled}"]`).getByRole('region').count(), 1)
    assert.equal(await region(models.token).locator('xpath=ancestor::td').getAttribute('colspan'), '4')
    assert.deepEqual(await page.locator('table').first().locator('thead th').allTextContents(), ['模型', '模型 ID', '提供方', '价格'])
    assert.equal(await region(models.token).locator('time').getAttribute('datetime'), first.snapshot.observedAt)
    assert.match(await region(models.token).locator('time').innerText(), / UTC$/)
    assert.equal(await region(models.token).getByText('已包含在输入费率：缓存写入。', { exact: true }).count(), 1)
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), '查看已结算用量')
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Enter')
    assert.equal(await allRegions().count(), 0)
    assert.equal(await token.evaluate(element => document.activeElement === element), true)
    check('keyboard Enter/Tab/close retains focus; actual four-column disclosure displays exact native token/cache rates and UTC time')
    await open(models.fixed)
    await rates(models.fixed, ['USD 0.00123456 / 次请求'])
    await closePrice(models.fixed)
    await control({ action: 'pricing-fixed-zero', enabled: true })
    await open(models.fixed)
    await rates(models.fixed, ['USD 0 / 次请求'])
    await closePrice(models.fixed)
    await control({ action: 'pricing-fixed-zero', enabled: false })
    await open(models.tier)
    await visible(region(models.tier).getByText('完整输入上下文不超过 1024 Token', { exact: true }))
    assert.equal(await region(models.tier).locator('dd').count(), 0)
    assert.equal((await region(models.tier).innerText()).includes('tier('), false)
    await open(models.unknown)
    await visible(region(models.unknown).getByText('暂无法确认该模型的费率。', { exact: true }))
    assert.equal(await region(models.unknown).locator('dd').count(), 0)
    assert.equal((await region(models.unknown).innerText()).includes('USD'), false)
    check('native fixed decimals, explicit zero, dynamic context conditions and unknown prices remain distinct; one row expands')
    const search = page.getByRole('textbox', { name: '搜索本页模型', exact: true })
    await search.fill('no-synthetic-model-matches')
    await visible(page.getByText('没有匹配的模型', { exact: true }))
    assert.equal(await allRegions().count(), 0)
    const hiddenRequests = priceRequests.length
    await search.fill('')
    await noPrefetch()
    assert.equal(priceRequests.length, hiddenRequests)
    await open(models.token)
    await page.getByRole('button', { name: '下一页模型', exact: true }).click()
    await visible(page.getByText('第 2 页', { exact: true }))
    assert.equal(await allRegions().count(), 0)
    assert.equal(await button(models.token).count(), 0)
    assert.ok(await page.getByRole('button', { name: /zz-fixture-catalog-\d+的价格说明/ }).count() > 0)
    await page.getByRole('button', { name: '上一页模型', exact: true }).click()
    await visible(button(models.token))
    await noPrefetch()
    check('search hiding/clearing and genuine native cursor pagination clear all disclosed state without prefetch')
    await page.getByRole('button', { name: '创建组织', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox', { name: '组织名称' }).fill(organizationName)
    await dialog.getByRole('button', { name: '创建组织', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.goto(origin + '/models')
    const organization = (await api(owner, base)).accounts.find(account => account.name === organizationName)
    assert.ok(organization)
    const organizationLabel = `组织 · ${organizationName}`
    await selectWallet(page, organizationLabel)
    await activate(organization.id)
    await fund(organization.id, '1000000')
    await control({ action: 'pricing-vip', accountId: organization.id })
    await assertSSR(await page.reload())
    await visible(button(models.vipOnly))
    assert.equal(await button(models.defaultOnly).count(), 0)
    await open(models.token)
    await rates(models.token, ['USD 4 / 百万 Token', 'USD 12 / 百万 Token', 'USD 0.5 / 百万 Token', 'USD 8 / 百万 Token'])
    await selectWallet(page, '个人 · 个人钱包')
    assert.equal(await allRegions().count(), 0)
    await visible(button(models.token))
    await noPrefetch()
    const stale = await delayedRealResponse(personal.id, models.token)
    await button(models.token).click()
    assert.equal((await stale.reached).status, 200)
    await visible(region(models.token).getByRole('status'))
    await selectWallet(page, organizationLabel)
    assert.equal(await allRegions().count(), 0)
    await visible(button(models.token))
    await open(models.token)
    await rates(models.token, ['USD 4 / 百万 Token', 'USD 12 / 百万 Token', 'USD 0.5 / 百万 Token', 'USD 8 / 百万 Token'])
    await selectWallet(page, '个人 · 个人钱包')
    assert.equal(await allRegions().count(), 0)
    await selectWallet(page, organizationLabel)
    await visible(button(models.token))
    await open(models.token)
    await rates(models.token, ['USD 4 / 百万 Token', 'USD 12 / 百万 Token', 'USD 0.5 / 百万 Token', 'USD 8 / 百万 Token'])
    await stale.release()
    await rates(models.token, ['USD 4 / 百万 Token', 'USD 12 / 百万 Token', 'USD 0.5 / 百万 Token', 'USD 8 / 百万 Token'])
    assert.equal(await region(models.token).getByRole('alert').count(), 0)
    check('real older response delayed across repeated wallet switches cannot restore stale rate/loading/error content')
    await closePrice(models.token)
    await control({ action: 'pricing-transport', enabled: false })
    const unavailable = `${origin}${base}/${organization.id}/model-price?model=${encodeURIComponent(models.token)}`
    expectedNetworkFailures.add(unavailable)
    assert.equal((await open(models.token)).status(), 503)
    await visible(region(models.token).getByRole('alert'))
    assert.equal(await region(models.token).locator('dd').count(), 0)
    const retry = region(models.token).getByRole('button', { name: '重试价格', exact: true })
    await retry.focus()
    await page.keyboard.press('Tab')
    assert.equal(await region(models.token).getByRole('alert').count(), 1)
    const retryResponse = page.waitForResponse(response => response.url() === unavailable)
    await retry.click()
    assert.equal((await retryResponse).status(), 503)
    await visible(region(models.token).getByRole('alert'))
    await control({ action: 'pricing-transport', enabled: true })
    await retry.click()
    await rates(models.token, ['USD 4 / 百万 Token', 'USD 12 / 百万 Token', 'USD 0.5 / 百万 Token', 'USD 8 / 百万 Token'])
    check('same-child price transport outage keeps a persistent retryable alert; native recovery restores the current account price')
    await closePrice(models.token)
    await control({ action: 'pricing-transport', enabled: false })
    const staleError = await delayedRealResponse(organization.id, models.token)
    await button(models.token).click()
    assert.equal((await staleError.reached).status, 503)
    await control({ action: 'pricing-transport', enabled: true })
    await selectWallet(page, '个人 · 个人钱包')
    assert.equal(await allRegions().count(), 0)
    await visible(button(models.token))
    await open(models.token)
    await rates(models.token, ['USD 2 / 百万 Token', 'USD 6 / 百万 Token', 'USD 0.25 / 百万 Token', 'USD 4 / 百万 Token'])
    await staleError.release()
    assert.equal(await region(models.token).getByRole('alert').count(), 0)
    check('a delayed real prior-account failure cannot replace a newer successful disclosure')
    await closePrice(models.token)
    await control({ action: 'pricing-channel', model: models.fixed, enabled: false })
    const missing = `${origin}${base}/${personal.id}/model-price?model=${encodeURIComponent(models.fixed)}`
    expectedNetworkFailures.add(missing)
    await button(models.fixed).click()
    await button(models.fixed).waitFor({ state: 'detached' })
    assert.equal(await allRegions().count(), 0)
    await control({ action: 'pricing-channel', model: models.fixed, enabled: true })
    await page.reload()
    await open(models.fixed)
    await rates(models.fixed, ['USD 0.00123456 / 次请求'])
    check('actual owned channel withdrawal produces 404, refreshes the authorized catalog and removes the price; restoration uses the original native channel')
    await closePrice(models.fixed)
    await page.goto(origin + '/members')
    await page.getByRole('button', { name: '邀请成员', exact: true }).click()
    await page.getByRole('dialog').getByRole('textbox', { name: '邮箱', exact: false }).fill(memberEmail)
    await page.getByRole('button', { name: '发送邀请', exact: true }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    const mail = (await (await fetch(fixture.mailboxUrl)).json()).find(item => item.to === memberEmail && item.subject.includes('组织邀请'))
    assert.ok(mail)
    await memberPage.goto(mail.text.match(/http:\/\/[^\s]+/)[0])
    await signIn(memberPage, memberEmail)
    await memberPage.getByRole('button', { name: '接受邀请', exact: true }).click()
    await memberPage.waitForURL(origin + '/members')
    await assertSSR(await memberPage.goto(origin + '/models'), [personal.id])
    await selectWallet(memberPage, organizationLabel)
    await visible(button(models.token, memberPage))
    await open(models.token, memberPage)
    await rates(models.token, ['USD 4 / 百万 Token', 'USD 12 / 百万 Token', 'USD 0.5 / 百万 Token', 'USD 8 / 百万 Token'], memberPage)
    assert.equal(await memberPage.getByRole('button', { name: '创建密钥', exact: true }).count(), 0)
    assert.equal((await member.request.get(`${origin}${base}/${personal.id}/model-price?model=gpt-4`)).status(), 404)
    assert.equal((await member.request.get(`${origin}${base}/${organization.id}/model-price?model=${encodeURIComponent(models.defaultOnly)}`)).status(), 404)
    check('read-only organization member reads the native group price but cannot read another account or its hidden model; SSR omits owner data')
    await page.goto(origin + '/models')
    await selectWallet(page, organizationLabel)
    await visible(button(models.token))
    for (const colorScheme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme })
      for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport)
        await assertSSR(await page.reload())
        await open(models.token)
        await rates(models.token, ['USD 4 / 百万 Token', 'USD 12 / 百万 Token', 'USD 0.5 / 百万 Token', 'USD 8 / 百万 Token'])
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
        assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), colorScheme === 'dark')
        if (viewport.width === 390) await mobileRates(models.token, ['USD 4 / 百万 Token', 'USD 12 / 百万 Token', 'USD 0.5 / 百万 Token', 'USD 8 / 百万 Token'], colorScheme)
        await page.screenshot({ path: join(fixture.evidence, `pricing-${colorScheme}-${viewport.width}.png`), fullPage: true })
      }
    }
    check('actual production Nuxt price disclosure renders at 1440px/390px in Daylight/light and Midnight/dark without document overflow')
    const alternate = await browser.newContext({ viewport: { width: 1440, height: 1000 }, timezoneId: 'America/Los_Angeles' })
    try {
      await alternate.addCookies(await owner.cookies())
      const alternatePage = await alternate.newPage()
      alternatePage.on('pageerror', error => logs.push({ type: 'pageerror', message: error.message }))
      alternatePage.on('console', message => { if (['error', 'warning'].includes(message.type())) logs.push({ type: message.type(), message: message.text(), url: message.location().url }) })
      requests(alternatePage)
      for (let attempt = 0; attempt < 2; attempt++) {
        await assertSSR(attempt ? await alternatePage.reload() : await alternatePage.goto(origin + '/models'))
        await visible(button(models.token, alternatePage))
        await open(models.token, alternatePage)
        await rates(models.token, ['USD 4 / 百万 Token', 'USD 12 / 百万 Token', 'USD 0.5 / 百万 Token', 'USD 8 / 百万 Token'], alternatePage)
        const time = region(models.token, alternatePage).locator('time')
        const machine = await time.getAttribute('datetime')
        const expected = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(machine)) + ' UTC'
        assert.equal(await time.innerText(), expected)
      }
    } finally { await alternate.close() }
    check('UTC and America/Los_Angeles hard refresh hydrate without private price payloads or timezone-dependent timestamps')
    await control({ action: 'disconnect' })
    await page.reload()
    await visible(page.getByRole('heading', { name: '模型服务暂不可用', exact: true }))
    assert.equal(await allRegions().count(), 0)
    check('terminal native gateway shutdown hides all price state and keeps unavailable quota honest')
    const unexpected = logs.filter(entry => !(entry.type === 'error' && expectedNetworkFailures.has(entry.url) && /^Failed to load resource: (net::ERR_FAILED|the server responded with a status of (503|404) \(.*\))$/.test(entry.message)))
    assert.deepEqual(unexpected, [], 'No unexpected production browser error or hydration warning')
    await writeFile(join(fixture.evidence, 'gateway-browser-qa.json'), JSON.stringify({ status: 'passed', checks, logs, priceRequests, priceResponses, fixtureBinarySha256: fixture.gateway.pricing.binarySha256, nativeSource: 'accepted M2', consoleBuild: 'accepted M4', backendSocketCancellationClaimed: false, outage: 'fixture transport gate, original child and wallet database', timezones: ['UTC', 'America/Los_Angeles'], viewports: [{ width: 1440, height: 1000 }, { width: 390, height: 844 }] }, null, 2))
  } finally {
    for (const barrier of barriers) { barrier.release(); if (barrier.started) await barrier.finished; await page.unroute(barrier.pattern, barrier.handler) }
  }
}

try {
  if (fixture.gateway.pricing) await pricingQa({ mobileOnly: pricingMobileOnly })
  else {
  await page.goto(origin + '/models')
  await page.waitForURL(url => url.pathname === '/login')
  await signIn(page, ownerEmail)
  await visible(page.getByRole('combobox', { name: '计费账户', exact: true }))
  assert.equal(await page.title(), '模型服务 · MoMo bot')
  const personal = (await api(owner, base)).accounts.find(account => account.kind === 'personal')
  assert.ok(personal)
  assert.equal((await api(owner, `${base}/${personal.id}`)).status, 'inactive')
  check('personal wallet remains inactive until an explicit activation')
  await activate(personal.id)
  await fund(personal.id, '1000000')
  await visible(page.getByText('1,000,000', { exact: false }).first())
  const personalOperation = await createKey('个人测试密钥')
  const personalKey = await receiveKey()
  check('real personal activation, exact quota, key creation, clipboard acknowledgement and no persistent secret')
  const recoveredOperation = await createKey('响应丢失测试密钥')
  await receiveKey(false)
  const acknowledgementUrl = `${origin}${base}/${personal.id}/operations/${recoveredOperation.id}/acknowledge`
  expectedNetworkFailures.add(acknowledgementUrl)
  await page.route(acknowledgementUrl, async route => {
    const response = await route.fetch()
    assert.equal(response.status(), 204)
    await route.abort('failed')
  })
  await page.getByRole('button', { name: '复制并确认交付', exact: true }).click()
  await visible(page.getByText('密钥已复制，交付确认尚未完成。请再次复制并确认。', { exact: true }))
  await page.unroute(acknowledgementUrl)
  await page.getByRole('button', { name: '检查结果', exact: true }).first().click()
  await visible(page.getByText(/交付已确认/))
  assert.equal(await page.getByLabel('本次交付的 API 密钥').count(), 0)
  assert.equal((await api(owner, `${base}/${personal.id}/operations/${recoveredOperation.id}`)).operation.deliveryStatus, 'acknowledged')
  await page.getByRole('button', { name: '撤销 响应丢失测试密钥', exact: true }).click()
  await visible(page.getByText('网关已确认撤销此密钥。', { exact: true }))
  check('lost committed acknowledgement is recovered through metadata and clears the transient plaintext')
  for (let i = 0; i < 26; i++) await relay(personalKey)
  const personalUsage = await settled(personal.id, 26)
  const personalState = await api(owner, `${base}/${personal.id}`)
  const total = personalUsage.items.reduce((sum, row) => sum + BigInt(row.quota), 0n)
  assert.ok(total > 0n)
  assert.equal(BigInt(personalState.quota.remaining), 1000000n - total)
  await page.goto(origin + '/usage')
  await visible(page.getByRole('button', { name: '导出本页记录 CSV', exact: true }))
  assert.equal(await page.locator('tbody tr').count(), 25)
  const downloadPromise = page.waitForEvent('download')
  await page.getByRole('button', { name: '导出本页记录 CSV', exact: true }).click()
  const download = await downloadPromise
  const csv = await readFile(await download.path(), 'utf8')
  assert.ok(csv.includes('gateway_settled'))
  assert.equal(csv.trim().split(/\r?\n/).length, 26)
  await page.getByRole('button', { name: '下一页', exact: true }).click()
  await visible(page.getByText('第 2 页 · 每页最多 25 条', { exact: true }))
  await visible(page.locator('tbody tr'))
  assert.equal(await page.locator('tbody tr').count(), 1)
  await shot('gateway-usage-desktop.png')
  check('26 native settled debits reconcile exactly, pagination and page CSV work')
  async function setConsumeLogging(enabled) {
    const response = await fetch(fixture.gateway.controlsUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'consume-logging', enabled }) })
    assert.equal(response.status, 204)
  }
  await setConsumeLogging(false)
  try {
    await page.reload()
    await visible(page.getByText('网关已关闭用量记录。重新开启后，关闭期间的用量仍无法补录。', { exact: true }))
    assert.equal(await page.getByText('本页记录的已结算额度', { exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '导出本页记录 CSV', exact: true }).count(), 0)
    assert.equal((await api(owner, `${base}/${personal.id}`)).status, 'ready')
    await shot('gateway-usage-logging-disabled.png')
  } finally { await setConsumeLogging(true) }
  await page.reload()
  await visible(page.getByText('本页记录的已结算额度', { exact: true }))
  await visible(page.getByText('仅合计本页记录。关闭记录期间的用量和超过保留期限的记录不会显示。', { exact: true }))
  check('disabled consume logging hides the total and CSV while the wallet stays readable; restored usage describes recorded history')
  await page.getByRole('button', { name: '创建组织', exact: true }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: '组织名称' }).fill(organizationName)
  await dialog.getByRole('button', { name: '创建组织', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.goto(origin + '/models')
  const organization = (await api(owner, base)).accounts.find(account => account.name === organizationName)
  assert.ok(organization)
  await selectWallet(page, `组织 · ${organizationName}`)
  await activate(organization.id)
  await fund(organization.id, '500000')
  const organizationOperation = await createKey('组织测试密钥')
  const organizationKey = await receiveKey()
  await visible(page.getByText('剩余额度（数据库快照）', { exact: true }))
  await visible(page.getByText('已用额度（数据库快照）', { exact: true }))
  await visible(page.getByRole('row').filter({ hasText: '组织测试密钥' }).getByText('数据库快照可能延迟', { exact: true }))
  await relay(organizationKey)
  const organizationUsage = await settled(organization.id, 1)
  assert.equal((await api(owner, `${base}/${personal.id}/usage?limit=100`)).items.length, 26)
  assert.ok(BigInt(organizationUsage.items[0].quota) > 0n)
  check('organization wallet and consumption remain separate from the personal wallet')
  await createKey('切换时清理密钥')
  await receiveKey(false)
  await selectWallet(page, '个人 · 个人钱包')
  assert.equal(await page.getByLabel('本次交付的 API 密钥').count(), 0)
  await selectWallet(page, `组织 · ${organizationName}`)
  await page.getByRole('button', { name: '撤销 切换时清理密钥', exact: true }).click()
  check('switching wallets clears a transient delivery; undelivered key can be revoked')
  await page.goto(origin + '/members')
  await page.getByRole('button', { name: '邀请成员', exact: true }).click()
  await page.getByRole('dialog').getByRole('textbox', { name: '邮箱', exact: false }).fill(memberEmail)
  await page.getByRole('button', { name: '发送邀请', exact: true }).click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  const mail = (await (await fetch(fixture.mailboxUrl)).json()).find(item => item.to === memberEmail && item.subject.includes('组织邀请'))
  await memberPage.goto(mail.text.match(/http:\/\/[^\s]+/)[0])
  await signIn(memberPage, memberEmail)
  await memberPage.getByRole('button', { name: '接受邀请', exact: true }).click()
  await memberPage.waitForURL(origin + '/members')
  await memberPage.goto(origin + '/models')
  await selectWallet(memberPage, `组织 · ${organizationName}`)
  await visible(memberPage.getByText('当前为只读权限。组织所有者和管理员可以管理 API 密钥。', { exact: true }))
  assert.equal(await memberPage.getByRole('button', { name: '创建密钥', exact: true }).count(), 0)
  assert.equal((await member.request.get(`${origin}${base}/${personal.id}`)).status(), 404)
  assert.equal((await member.request.post(`${origin}${base}/${organization.id}/operations/${organizationOperation.id}/delivery`, { headers: { Origin: origin }, data: {} })).status(), 403)
  check('member can read organization usage but cannot manage keys, claim owner delivery or read owner wallet')
  await page.goto(origin + '/models')
  await page.getByRole('button', { name: '撤销 组织测试密钥', exact: true }).click()
  await visible(page.getByText('网关已确认撤销此密钥。', { exact: true }))
  await relay(organizationKey, 401)
  await relay(personalKey)
  assert.equal((await api(owner, `${base}/${organization.id}/operations/${organizationOperation.id}`)).operation.deliveryStatus, 'revoked')
  assert.equal((await api(owner, `${base}/${personal.id}/operations/${personalOperation.id}`)).operation.deliveryStatus, 'acknowledged')
  await shot('gateway-models-desktop.png')
  check('confirmed organization revocation refuses new native requests while the personal key remains usable')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await visible(page.getByRole('combobox', { name: '计费账户', exact: true }))
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
  await shot('gateway-models-mobile.png')
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.reload()
  await visible(page.getByRole('combobox', { name: '计费账户', exact: true }))
  await shot('gateway-models-dark.png')
  check('connected models render without horizontal overflow on mobile and in dark appearance')
  const disconnected = await fetch(fixture.gateway.controlsUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'disconnect' }) })
  assert.equal(disconnected.status, 204)
  await page.reload()
  await visible(page.getByRole('heading', { name: '模型服务暂不可用', exact: true }))
  assert.equal(await page.getByText('剩余额度', { exact: true }).count(), 0)
  const unexpectedLogs = logs.filter(entry => !(entry.type === 'error' && expectedNetworkFailures.has(entry.url) && entry.message === 'Failed to load resource: net::ERR_FAILED'))
  assert.deepEqual(unexpectedLogs, [], 'No unexpected browser console or runtime errors')
  check('gateway disconnection shows unknown quota without fabricated zero or unexpected browser errors')
  await writeFile(join(fixture.evidence, 'gateway-browser-qa.json'), JSON.stringify({ status: 'passed', checks, logs, isolatedContexts: true, viewports: [{ width: 1440, height: 1000 }, { width: 390, height: 844 }] }, null, 2))
  }
} catch (error) {
  await shot('gateway-browser-failure.png').catch(() => {})
  await writeFile(join(fixture.evidence, pricingMobileOnly ? 'gateway-browser-mobile-qa.json' : 'gateway-browser-qa.json'), JSON.stringify({ status: 'failed', checks, logs, message: error.message }, null, 2))
  throw error
} finally { await browser.close() }
