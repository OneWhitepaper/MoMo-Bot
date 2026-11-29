import assert from 'node:assert/strict'
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.argv.length, 8)
assert.equal(process.argv[2], '--manifest'); assert.equal(process.argv[4], '--role'); assert.equal(process.argv[6], '--runtime-pid')
const role = process.argv[5], runtimePid = Number(process.argv[7])
assert.ok(['home', 'team'].includes(role)); assert.ok(Number.isSafeInteger(runtimePid) && runtimePid > 1)
const manifestPath = process.argv[3]; assert.ok(isAbsolute(manifestPath)); assert.equal((await stat(manifestPath)).mode & 0o077, 0)
const fixture = JSON.parse(await readFile(manifestPath, 'utf8'))
assert.equal(fixture.fixtureKind, 'momo.cloud-home'); assert.equal(fixture.version, 1); assert.equal(fixture.active, true)
assert.match(fixture.owner, /^[a-f0-9-]{36}$/u); assert.ok(Number.isInteger(fixture.pid))
const platform = new URL(fixture.platformOrigin), controlOrigin = new URL(fixture.controlOrigin)
assert.equal(platform.protocol, 'https:'); assert.equal(platform.hostname, '127.0.0.1')
assert.equal(controlOrigin.protocol, 'http:'); assert.equal(controlOrigin.hostname, '127.0.0.1')
for (const value of [fixture.consoleOrigin, fixture.homeOrigin, fixture.teamOrigin]) { const url = new URL(value); assert.equal(url.protocol, 'https:'); assert.match(url.hostname, /^(console|home|team)\.homes\.example\.test$/u); assert.equal(url.port, platform.port); assert.equal(url.username + url.password + url.search + url.hash, ''); assert.equal(url.pathname, '/') }
const privateHome = process.env.MOMO_CLOUD_BROWSER_HOME
assert.ok(privateHome && isAbsolute(privateHome)); assert.ok(isAbsolute(fixture.evidenceDirectory))
const credential = /\b(?:mch_|mchm_|omb_sess_|momo_runtime_|sk-)[A-Za-z0-9_-]{20,}/u
const safe = value => assert.equal(credential.test(JSON.stringify(value)), false, 'Transport/session credential reached browser evidence')
async function control(action, body) {
  const response = await fetch(`${fixture.controlOrigin}/${fixture.owner}/${action}`, { method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000) })
  assert.equal(response.status, 200, `Owned browser control ${action}`); return response.json()
}
assert.deepEqual(await control('identity'), { owner: fixture.owner, pid: fixture.pid, fixtureKind: 'momo.cloud-home' })
const { chromium } = await import(process.env.MOMO_VERIFY_PLAYWRIGHT || 'playwright')
const browser = await chromium.launch({ headless: true, args: ['--host-resolver-rules=MAP *.homes.example.test 127.0.0.1'], env: { PATH: process.env.PATH, HOME: privateHome, TMPDIR: join(privateHome, 'tmp') } })
const network = [], errors = []
const [label, email, machine, origin, scopes, width] = role === 'home'
  ? ['home-owner', 'home-owner@example.test', 'fixture-home', fixture.homeOrigin, ['admin', 'client'], 1440]
  : ['team-member', 'team-member@example.test', 'fixture-team', fixture.teamOrigin, ['client'], 412]
let result
await mkdir(fixture.evidenceDirectory, { recursive: true })
try {
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: label === 'team-member' ? 'dark' : 'light', locale: 'zh-CN' })
  try {
    const page = await context.newPage()
    page.on('response', response => { const url = new URL(response.url()); if (url.pathname.startsWith('/api/')) network.push({ label, host: url.hostname, path: url.pathname, status: response.status() }) })
    page.on('pageerror', error => { safe(error.message); errors.push({ label, message: error.message }) })
    await page.goto(fixture.consoleOrigin + '/cloud-homes')
    await page.waitForURL(url => url.origin === fixture.consoleOrigin && url.pathname === '/login')
    await page.getByRole('textbox', { name: '邮箱', exact: false }).fill(email)
    for (let attempt = 0; ; attempt++) {
      const sent = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/email-otp/send-verification-otp' && response.request().method() === 'POST')
      await page.getByRole('button', { name: '获取验证码', exact: true }).click()
      const response = await sent
      if (response.ok()) break
      assert.equal(response.status(), 429); assert.ok(attempt < 2); await delay(31_000); await delay(31_000)
    }
    await page.getByRole('textbox', { name: '邮箱验证码' }).fill((await control('otp', { email })).otp)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForURL(url => url.origin === fixture.consoleOrigin && url.pathname !== '/login')
    await page.goto(fixture.consoleOrigin + '/cloud-homes')
    const button = page.getByRole('button', { name: `打开云主机 ${machine}`, exact: true }); await button.waitFor({ state: 'visible' })
    if (label === 'team-member') assert.equal(await page.getByRole('button', { name: '打开云主机 fixture-home', exact: true }).count(), 0)
    const html = await page.content(), storage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })); safe(html); safe(storage)
    const dimensions = await page.evaluate(() => ({ width: innerWidth, content: document.documentElement.scrollWidth })); assert.ok(dimensions.content <= dimensions.width)
    await page.screenshot({ path: join(fixture.evidenceDirectory, `${label}-console.png`), fullPage: true })
    let referrerAbsent = false, noQuery = false, fragmentSeen = false
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.origin === origin && url.pathname === '/pair') { referrerAbsent = !request.headers().referer; noQuery = url.search === '' }
    })
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) { const url = new URL(frame.url()); if (url.origin === origin && url.pathname === '/pair' && url.hash.startsWith('#code=')) fragmentSeen = true } })
    await button.click()
    await page.waitForURL(url => url.origin === origin && url.pathname === '/pair')
    const pairResponse = page.waitForResponse(response => response.url() === origin + '/api/auth/pair' && response.request().method() === 'POST')
    await page.locator('form button[type=submit]').click()
    const paired = await pairResponse; assert.equal(paired.status(), 200)
    await page.waitForURL(url => url.origin === origin && url.pathname !== '/pair', { timeout: 30_000 })
    const session = await page.evaluate(async () => { const response = await fetch('/api/auth/session'); return { status: response.status, value: await response.json() } })
    assert.equal(session.status, 200); safe(session); assert.deepEqual(session.value.session?.scopes ?? session.value.scopes, scopes)
    const healthPath = '/api/health?fixture=packaged'
    const [healthResponse, health] = await Promise.all([
      page.waitForResponse(response => response.url() === origin + healthPath && response.request().method() === 'GET'),
      page.evaluate(async path => { const response = await fetch(path, { cache: 'no-store' }); return response.json() }, healthPath),
    ])
    assert.equal(healthResponse.status(), 200); assert.equal(health.app, 'openmausbot'); assert.equal(health.pid, runtimePid); assert.equal(health.static, true)
    const tls = await healthResponse.securityDetails(); assert.match(tls?.protocol ?? '', /^TLS 1\.[23]$/u); assert.equal(tls.issuer, 'MoMo Cloud fixture CA')
    assert.equal(referrerAbsent, true); assert.equal(noQuery, true); assert.equal(fragmentSeen, true); assert.equal(new URL(page.url()).hash, '')
    assert.equal(context.pages().length, 1)
    const runtimeStorage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } })); safe(runtimeStorage); safe(await page.content())
    await page.screenshot({ path: join(fixture.evidenceDirectory, `${label}-runtime.png`), fullPage: true })
    result = { label, protectedList: true, realOtp: true, actualCloudPairing: true, scopes, sameTab: true, fragmentOnly: true, noReferrer: true, noTransportSecrets: true, dimensions, runtimePid, tlsProtocol: tls.protocol }
  } catch (error) {
    await writeFile(join(fixture.evidenceDirectory, `${role}-browser-failure.json`), JSON.stringify({ label, error: String(error).replace(/#code=[^\s"']+/gu, '#code=[redacted]'), network, errors }, null, 2), { mode: 0o600 })
    throw new Error(`Browser acceptance failed for ${label}; see ${role}-browser-failure.json`)
  } finally { await context.close() }
  assert.equal(errors.length, 0, 'Unexpected browser exception')
  assert.ok(result)
  const report = { version: 1, role, runtimePid, tlsVerification: true, ownedProfileCa: true, checks: [result], errors }
  safe(report); safe(network)
  await writeFile(join(fixture.evidenceDirectory, `${role}-browser-results.json`), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  await writeFile(join(fixture.evidenceDirectory, `${role}-browser-network.json`), JSON.stringify(network, null, 2) + '\n', { mode: 0o600 })
  console.log(JSON.stringify({ role, browserChecks: report.checks.length, tlsVerification: true, errors: errors.length }))
} finally { await browser.close() }
