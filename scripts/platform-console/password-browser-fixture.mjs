import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

export async function runPasswordConsole({ platformOrigin, consoleOrigin, email, password, accountId, remaining, takeOtp, evidenceDirectory }) {
  for (const origin of [platformOrigin, consoleOrigin]) {
    const parsed = new URL(origin)
    assert.equal(parsed.origin, origin)
    assert.equal(parsed.protocol, 'http:')
    assert.equal(parsed.hostname, '127.0.0.1')
    assert.ok(!['8799', '18799', '18802', '18803', '13001'].includes(parsed.port))
  }
  assert.match(email, /^[A-Za-z0-9_.+-]+@example\.test$/)
  const home = await mkdtemp(join(tmpdir(), 'momo-password-console-'))
  let browser, child, exited
  const pageErrors = [], requests = [], screenshots = []
  try {
    const port = new URL(consoleOrigin).port
    child = spawn(process.execPath, [fileURLToPath(new URL('../../apps/console/.output/server/index.mjs', import.meta.url))], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, HOST: '127.0.0.1', PORT: port, NUXT_PLATFORM_BASE_URL: platformOrigin }, stdio: 'ignore',
    })
    exited = new Promise(resolve => child.once('close', resolve))
    let childError
    child.once('error', error => { childError = error })
    const deadline = Date.now() + 30_000
    for (;;) {
      if (childError) throw childError
      assert.equal(child.exitCode, null, 'Console fixture exited before readiness')
      if (await fetch(`${consoleOrigin}/login`, { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false)) break
      assert.ok(Date.now() < deadline, 'Console fixture did not become ready')
      await delay(100)
    }
    const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright')
    browser = await chromium.launch({ headless: true, ...(process.env.OMB_VERIFY_BROWSER_CHROME ? { executablePath: process.env.OMB_VERIFY_BROWSER_CHROME } : {}), env: { PATH: process.env.PATH, HOME: home, TMPDIR: home } })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
    const page = await context.newPage()
    page.on('pageerror', error => pageErrors.push(error.message))
    page.on('response', response => {
      const path = new URL(response.url()).pathname
      if (path.startsWith('/api/')) requests.push({ path, method: response.request().method(), status: response.status() })
    })
    await page.goto(`${consoleOrigin}/models`)
    await page.waitForURL(url => url.pathname === '/login')
    await page.getByRole('heading', { name: '登录 MoMo bot', exact: true }).waitFor()
    for (const [label, width, dark] of [['login-light', 1440, false], ['login-dark-narrow', 390, true]]) {
      await page.setViewportSize({ width, height: 900 })
      await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), dark)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      const path = join(evidenceDirectory, `${label}.png`)
      await page.screenshot({ path, fullPage: true, animations: 'disabled' })
      screenshots.push({ label, path })
    }
    await page.getByRole('button', { name: '注册', exact: true }).click()
    await page.getByRole('heading', { name: '注册 MoMo bot', exact: true }).waitFor()
    await page.locator('#username').waitFor()
    await page.locator('#confirmation').waitFor()
    await page.getByRole('button', { name: '返回登录', exact: true }).click()
    await page.getByRole('button', { name: '忘记密码？', exact: true }).click()
    await page.getByRole('heading', { name: '找回密码', exact: true }).waitFor()
    await page.locator('#password').waitFor()
    await page.getByRole('button', { name: '返回登录', exact: true }).click()
    await page.locator('#email').fill(email)
    await page.locator('#password').fill(password)
    await page.getByRole('button', { name: '登录', exact: true }).last().click()
    await page.waitForURL(url => url.pathname === '/models')
    const wallet = await page.evaluate(async accountId => {
      const response = await fetch(`/api/platform/v1/billing-accounts/${accountId}`)
      if (!response.ok) throw Error(`Wallet read: ${response.status}`)
      return response.json()
    }, accountId)
    assert.equal(wallet.account.id, accountId)
    assert.equal(wallet.quota.remaining, remaining)
    assert.equal(wallet.account.kind, 'personal')
    await page.goto(`${consoleOrigin}/login`)
    await page.waitForURL(url => url.pathname === '/')
    const logout = await page.evaluate(async () => (await fetch('/api/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status)
    assert.equal(logout, 200)
    await page.goto(`${consoleOrigin}/models`)
    await page.waitForURL(url => url.pathname === '/login')
    const registrationEmail = 'console-password@example.test'
    const registrationPassword = '这是八个中文密码'
    const registrationUsername = 'console_fixture'
    const replacementPassword = '这是新的中文密码'
    await page.getByRole('button', { name: '注册', exact: true }).click()
    await page.locator('#username').fill(registrationUsername)
    await page.locator('#email').fill(registrationEmail)
    await page.locator('#password').first().fill(registrationPassword)
    await page.locator('#confirmation').fill(registrationPassword)
    const sent = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/momo-password/send-code')
    await page.getByRole('button', { name: '获取验证码', exact: true }).click()
    assert.equal((await sent).status(), 200)
    await page.locator('#otp').fill(await takeOtp(registrationEmail))
    await page.getByRole('button', { name: '注册并登录', exact: true }).click()
    await page.waitForURL(url => url.pathname === '/models')
    const registeredSession = await page.evaluate(async () => (await fetch('/api/platform/v1/session')).json())
    assert.equal(registeredSession.user.email, registrationEmail)
    assert.equal(registeredSession.user.name, registrationUsername)
    assert.equal(await page.evaluate(async () => (await fetch('/api/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status), 200)
    await page.goto(`${consoleOrigin}/login?next=%2Fmodels`)
    await page.getByRole('button', { name: '忘记密码？', exact: true }).click()
    await page.locator('#email').fill(registrationEmail)
    await page.locator('#password').fill(replacementPassword)
    await page.locator('#confirmation').fill(replacementPassword)
    const resetSent = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/momo-password/send-code')
    await page.getByRole('button', { name: '获取验证码', exact: true }).click()
    assert.equal((await resetSent).status(), 200)
    await page.locator('#otp').fill(await takeOtp(registrationEmail))
    await page.getByRole('button', { name: '重设密码', exact: true }).click()
    await page.getByText('密码已更新，请使用新密码登录。', { exact: true }).waitFor()
    await page.locator('#password').fill(replacementPassword)
    await page.getByRole('button', { name: '登录', exact: true }).last().click()
    await page.waitForURL(url => url.pathname === '/models')
    const resetSession = await page.evaluate(async () => (await fetch('/api/platform/v1/session')).json())
    assert.equal(resetSession.user.id, registeredSession.user.id)
    assert.equal(resetSession.user.name, registrationUsername)
    assert.equal(await page.evaluate(async () => (await fetch('/api/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status), 200)
    assert.equal(pageErrors.length, 0, JSON.stringify(pageErrors))
    assert.equal(requests.some(row => row.path === '/api/auth/email-otp/send-verification-otp'), false, 'Password login must not send mail')
    const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))
    assert.equal(storage.includes(password), false)
    assert.equal(/(?:sk-|access_token|bearer)/.test(storage), false)
    const receipt = { passed: true, accountId, remaining, screenshots, requests, pageErrors, cookieLogin: true, samePersonalWallet: true, signedOutRedirect: true, registrationAndPasswordReset: true }
    await writeFile(join(evidenceDirectory, 'console-password.json'), JSON.stringify(receipt, null, 2), { mode: 0o600 })
    return receipt
  } finally {
    await browser?.close()
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      if (!await Promise.race([exited.then(() => true), delay(5000, false)])) {
        child.kill('SIGKILL')
        assert.equal(await Promise.race([exited.then(() => true), delay(3000, false)]), true)
      }
    }
    await rm(home, { recursive: true, force: true })
  }
}
