import assert from 'node:assert/strict'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertPublic, validateMetadata } from './fixture.ts'

assert.equal(process.argv.length, 3, 'Accept only the absolute foreground fixture.json')
const path = process.argv[2]
assert.ok(isAbsolute(path)); assert.equal((await stat(path)).mode & 0o077, 0)
const fixture = validateMetadata(JSON.parse(await readFile(path, 'utf8')))
const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright')
const root = `${fixture.runtimeOrigin}/${fixture.ownerId}`
const checks = [], network = [], errors = [], screens = []
async function control(action, input, method = 'POST', allowOtp = false) {
  const response = await fetch(`${root}/${action}`, { method, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(input ?? {}) } : {}), signal: AbortSignal.timeout(100_000) })
  assert.equal(response.status, 200)
  const value = await response.json(); if (!allowOtp) assertPublic(value)
  if (value?.error) throw new Error(value.error)
  return value
}
async function desktop(action, input) { const value = await control('desktop/call', { action, input }); if (value.error) throw new Error(value.error); return value.result }
async function until(check, label) { const end = Date.now() + 30_000; do { const value = await check(); if (value) return value; await delay(100) } while (Date.now() < end); throw new Error(`Timed out: ${label}`) }
const info = await control('info', undefined, 'GET')
const browser = await chromium.launch({ headless: true, ...(process.env.OMB_VERIFY_BROWSER_CHROME ? { executablePath: process.env.OMB_VERIFY_BROWSER_CHROME } : {}), env: { PATH: process.env.PATH, HOME: join(fixture.evidenceDirectory, 'home'), TMPDIR: join(fixture.evidenceDirectory, 'home') } })
let index = 0
const visible = locator => locator.waitFor({ state: 'visible', timeout: 15_000 })
async function context(label, width = 1440, dark = false) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, timezoneId: 'UTC', colorScheme: dark ? 'dark' : 'light' })
  const page = await context.newPage()
  page.on('response', response => {
    const url = new URL(response.url())
    if (url.pathname.startsWith('/api/') || url.pathname === '/enroll' || url.pathname === '/login') network.push({ label, path: url.pathname.replace(/[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}/g, ':code'), method: response.request().method(), status: response.status() })
  })
  page.on('pageerror', error => { assertPublic(error.message); errors.push({ label, kind: 'pageerror', message: error.message }) })
  page.on('console', message => { assertPublic(message.text()); if (['error', 'warning'].includes(message.type())) errors.push({ label, kind: message.type(), expected: /Failed to load resource.*(401|410|429)/.test(message.text()), message: message.text() }) })
  return { context, page }
}
async function login(page, url) {
  await page.goto(url)
  assert.equal(new URL(page.url()).origin, fixture.consoleOrigin)
  assert.equal(new URL(page.url()).pathname, '/login')
  await page.getByRole('textbox', { name: '邮箱', exact: false }).fill(info.ownerEmail)
  for (let attempt = 0; ; attempt++) {
    const reply = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/email-otp/send-verification-otp' && response.request().method() === 'POST')
    await page.getByRole('button', { name: '获取验证码', exact: true }).click()
    const sent = await reply
    if (sent.ok()) break
    assert.equal(sent.status(), 429, 'Synthetic OTP send failed for an unexpected reason')
    assert.ok(attempt < 2, 'Synthetic OTP remains rate limited')
    console.log('Observed production OTP rate limit; waiting for its existing retry window')
    await delay(31_000); await delay(31_000)
  }
  const otp = page.getByRole('textbox', { name: '邮箱验证码' }); await visible(otp)
  const delivered = await until(async () => { try { return await control('otp', { email: info.ownerEmail }, 'POST', true) } catch { return false } }, 'synthetic OTP mailbox')
  await otp.fill(delivered.otp)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.waitForURL(url => url.origin === fixture.consoleOrigin && url.pathname === '/enroll')
  await visible(page.getByText('验证工作站', { exact: true }))
}
async function screen(page, label) {
  const dark = label.endsWith('-dark')
  if (await page.evaluate(() => document.documentElement.classList.contains('dark')) !== dark) {
    await page.getByRole('button', { name: dark ? '切换到深色模式' : '切换到浅色模式', exact: true }).click()
    await page.waitForFunction(expected => document.documentElement.classList.contains('dark') === expected, dark)
  }
  await page.evaluate(() => document.fonts.ready.then(() => true))
  const html = await page.content(), tree = await page.locator('body').ariaSnapshot()
  assertPublic(html); assertPublic(tree)
  const storage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }))
  assertPublic(storage)
  assert.ok((await page.title()).includes('MoMo bot'))
  assert.ok(tree.includes('连接组织设备') || tree.includes('我的设备'))
  assert.equal(/Nuxt Error|Internal Server Error|vite-error-overlay/.test(html), false)
  const dimensions = await page.evaluate(() => ({ width: innerWidth, bodyWidth: document.documentElement.scrollWidth, dark: document.documentElement.classList.contains('dark') }))
  assert.ok(dimensions.bodyWidth <= dimensions.width, `${label} has horizontal clipping`)
  assert.equal(dimensions.dark, dark, `${label} must render the requested actual theme`)
  const file = `${String(++index).padStart(2, '0')}-${label}.png`
  await page.screenshot({ path: join(fixture.evidenceDirectory, file), fullPage: true, animations: 'disabled' })
  screens.push({ label, file, dimensions, title: await page.title(), url: new URL(page.url()).pathname, tree: tree.replace(/[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}/g, '[user code]'), storageHasNoSecret: true })
}
async function begin() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await desktop('begin')
    if (state.status === 'connecting') return state
    assert.equal(state.status, 'signed-out')
    if (attempt < 2) { await delay(31_000); await delay(31_000) }
  }
  throw new Error('Actual desktop enrollment did not start within its retry window')
}
const approveOnly = process.env.OMB_A5_APPROVE_ONLY === '1'
try {
  if (!approveOnly) {
    const previous = await desktop('state')
    if (['connected', 'unavailable', 'reauth-required'].includes(previous.status)) await desktop('disconnect')
    let started = await begin()
    const denied = await context('denial', 412, true)
    try {
      await login(denied.page, started.enrollment.verificationUri)
      await denied.page.getByRole('button', { name: '拒绝连接', exact: true }).click()
      await visible(denied.page.getByText('已拒绝连接', { exact: true }))
      await screen(denied.page, 'denied-narrow-dark')
      await until(async () => (await desktop('state')).messageCodes?.includes('denied'), 'actual Electron denial')
      checks.push('denial reaches actual Electron client; narrow dark page has no clipping')
    } finally { await denied.context.close() }
    started = await begin()
    const expired = await context('expiry')
    try {
      await login(expired.page, started.enrollment.verificationUri)
      await control('expire-code', { code: started.enrollment.userCode })
      await expired.page.getByRole('button', { name: '批准连接', exact: true }).click()
      await visible(expired.page.getByText('连接请求不可用', { exact: true }))
      await screen(expired.page, 'expired-wide-light')
      await until(async () => (await desktop('state')).messageCodes?.includes('denied'), 'actual Electron expiry')
      checks.push('expired database enrollment denied by real approval API and actual Electron poll')
    } finally { await expired.context.close() }
    started = await begin()
    const session = await context('session-expiry', 412)
    try {
      await login(session.page, started.enrollment.verificationUri)
      await control('expire-session')
      await session.page.getByRole('button', { name: '批准连接', exact: true }).click()
      await visible(session.page.getByRole('alert').filter({ hasText: '操作失败' }))
      await screen(session.page, 'session-expired-narrow-light')
      assert.equal((await desktop('state')).status, 'connecting')
      assert.ok(network.some(row => row.label === 'session-expiry' && row.path.endsWith('/approve') && row.status === 401))
      await desktop('disconnect')
      checks.push('expired real account session cannot approve the pending actual desktop enrollment')
    } finally { await session.context.close() }
  }
  let started = await desktop('state')
  if (started.status !== 'connecting') started = await begin()
  const approved = await context(approveOnly ? 'reapproval' : 'approval', 1440)
  try {
    await login(approved.page, started.enrollment.verificationUri)
    const selected = approved.page.getByRole('combobox', { name: '连接到组织' })
    await selected.click(); await approved.page.getByRole('option', { name: info.organizations[1].name, exact: true }).click()
    await approved.page.getByRole('listbox').waitFor({ state: 'hidden' })
    await screen(approved.page, approveOnly ? 'reapproval-review' : 'approval-org-switch-wide-light')
    await approved.page.getByRole('button', { name: '批准连接', exact: true }).dblclick()
    await visible(approved.page.getByText('已批准连接', { exact: true }))
    await screen(approved.page, approveOnly ? 'reapproval-complete' : 'approved-double-click-wide-light')
    const state = await until(async () => { const value = await desktop('state'); return value.status === 'connected' ? value : false }, 'actual Electron connected state')
    assert.equal(state.organization.id, info.organizations[1].id)
    assert.equal(network.filter(row => row.label === (approveOnly ? 'reapproval' : 'approval') && row.path.endsWith('/approve') && row.method === 'POST').length, 1)
    checks.push('real synthetic OTP; organization selection; double click issues one real approval; actual Electron connects')
    if (!approveOnly) {
      await approved.page.goto(`${fixture.consoleOrigin}/devices`)
      await approved.page.getByRole('combobox', { name: '当前组织' }).click()
      await approved.page.getByRole('option', { name: info.organizations[0].name, exact: true }).click()
      await visible(approved.page.getByText('此组织还没有可查看的桌面', { exact: true }))
      await approved.page.getByRole('combobox', { name: '当前组织' }).click()
      await approved.page.getByRole('option', { name: info.organizations[1].name, exact: true }).click()
      await visible(approved.page.getByRole('button', { name: '撤销 验证工作站 的组织访问' }))
      await visible(approved.page.getByText('个人验证设备', { exact: true }))
      await visible(approved.page.getByRole('heading', { name: '组织桌面', exact: true }))
      await visible(approved.page.getByRole('heading', { name: '个人设备', exact: true }))
      await screen(approved.page, 'two-device-resources-wide-light')
      await approved.page.setViewportSize({ width: 412, height: 900 })
      await screen(approved.page, 'two-device-resources-narrow-dark')
      checks.push('organization switch scopes actual desktop list; personal installation and organization desktop are separate resources')
    }
  } finally { await approved.context.close() }
  assert.deepEqual(errors.filter(row => !row.expected), [])
  await writeFile(join(fixture.evidenceDirectory, approveOnly ? `browser-reapproval-${Date.now()}.json` : 'browser.json'), JSON.stringify({ status: 'passed', browserVersion: browser.version(), browserPlugin: 'absent', fallback: 'Browser plugin not available; installed Playwright', checks, network, errors, screens }, null, 2), { mode: 0o600 })
  console.log(`PASS built Nuxt browser acceptance (${checks.length} scenarios)`)
} finally { await writeFile(join(fixture.evidenceDirectory, `browser-attempt-${Date.now()}.json`), JSON.stringify({ checks, network, errors, screens }, null, 2), { mode: 0o600 }); await browser.close() }
