import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createPlatformServer } from '../../apps/platform/src/server.ts'
import { createOrganization } from '../../apps/platform/src/organizations.ts'
import { createFixtureDatabase, createMailbox, createTestConfig } from '../../apps/platform/test/fixture.ts'
import { runFixturePlatformOperator } from '../../apps/platform/test/platform-operator-fixture.ts'
import { processError, startNpmFixtureProcess } from '../platform-release/npm-runtime-process.ts'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const apiBase = '/api/platform/v1'
const orgPage = '/operations/organizations'
const endpoint = id => `${apiBase}/operations/organizations/${id}/deleted-workspaces`
const listen = server => new Promise((yes, no) => {
  server.once('error', no).listen(0, '127.0.0.1', () => { server.off('error', no); yes(`http://127.0.0.1:${server.address().port}`) })
})
const close = server => new Promise((yes, no) => {
  if (!server?.listening) { yes(); return }
  server.close(error => error ? no(error) : yes()); server.closeAllConnections()
})
async function until(read, label) {
  const deadline = Date.now() + 25_000
  do { const value = await read(); if (value !== undefined) return value; await delay(75) } while (Date.now() < deadline)
  throw new Error(`Fixture did not reach ${label}`)
}
async function listening(port) {
  return new Promise((yes, no) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(1000)
    socket.once('connect', () => { socket.destroy(); yes(true) })
    socket.once('error', error => { socket.destroy(); if (error.code === 'ECONNREFUSED') yes(false); else no(error) })
    socket.once('timeout', () => { socket.destroy(); no(new Error('Owned port inspection timed out')) })
  })
}

async function inspectConsole(directory) {
  assert.ok(isAbsolute(directory) && resolve(directory) === directory && directory.startsWith('/private/tmp/momo-p5-console-') && directory.endsWith('/apps/console/.output'))
  assert.equal(await realpath(directory), directory)
  const entries = []
  async function visit(path, name) {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) {
      const target = await realpath(path), inside = relative(directory, target)
      assert.ok(inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside), 'Console symlink escaped the private artifact')
      entries.push({ path: name, type: 'symlink', target: await readlink(path) })
    } else if (stat.isDirectory()) {
      entries.push({ path: name, type: 'directory', mode: stat.mode & 0o777 })
      for (const child of (await readdir(path)).sort()) await visit(join(path, child), name ? `${name}/${child}` : child)
    } else {
      assert.ok(stat.isFile() && stat.nlink === 1)
      entries.push({ path: name, type: 'file', mode: stat.mode & 0o777, bytes: stat.size, sha256: digest(await readFile(path)) })
    }
  }
  await visit(directory, '')
  assert.ok(entries.some(entry => entry.path === 'server/index.mjs' && entry.bytes > 0))
  return { treeSha256: digest(JSON.stringify(entries)), entries }
}

if (process.argv[2] === '--inspect-console') {
  const inventory = await inspectConsole(process.argv[3])
  await writeFile(process.argv[4], JSON.stringify(inventory, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log(inventory.treeSha256)
} else test('built operator organization page reads deleted workspaces with scoped pagination and clears after real revocation', { timeout: 240_000 }, async t => {
  const candidate = process.env.MOMO_VERIFY_DELETED_CONSOLE_CANDIDATE
  const expectedTree = process.env.MOMO_VERIFY_DELETED_CONSOLE_TREE
  assert.ok(candidate); assert.match(expectedTree ?? '', /^[a-f0-9]{64}$/u)
  const inventory = await inspectConsole(candidate); assert.equal(inventory.treeSha256, expectedTree)
  const evidence = await mkdtemp(join(tmpdir(), 'momo-deleted-workspaces-evidence-'))
  const home = await mkdtemp(join(tmpdir(), 'momo-deleted-workspaces-home-'))
  const identity = await lstat(home, { bigint: true }), owner = randomUUID(), ownerFile = join(home, '.fixture-owner')
  await writeFile(ownerFile, owner, { flag: 'wx', mode: 0o600 }); await mkdir(join(home, 'tmp'))
  const checks = [], requests = [], external = [], errors = [], ports = new Set(), cleanupErrors = [], screenshots = []
  let database, platform, reservation, child, browser, target, failure, activePage, observed, stage = 'startup', dataRemoved = false
  let containerId, result = {}
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const visible = locator => locator.waitFor({ state: 'visible', timeout: 12_000 })
  const check = name => { checks.push(name); console.log(`PASS ${name}`) }
  try {
    reservation = createServer((incoming, outgoing) => {
      if (!target) { outgoing.writeHead(503).end(); return }
      const proxy = httpRequest({ hostname: '127.0.0.1', port: target.port, method: incoming.method, path: incoming.url,
        headers: incoming.headers, timeout: 15_000 }, response => { outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing); response.once('error', () => outgoing.destroy()) })
      proxy.once('timeout', () => proxy.destroy(new Error('Owned console proxy timed out')))
      proxy.once('error', () => { if (!outgoing.headersSent) outgoing.writeHead(503); outgoing.end() })
      outgoing.once('close', () => { if (!outgoing.writableFinished) proxy.destroy() }); incoming.once('error', () => proxy.destroy()); incoming.pipe(proxy)
    })
    const origin = await listen(reservation); ports.add(Number(new URL(origin).port))
    database = await createFixtureDatabase(); containerId = database.containerId; ports.add(Number(new URL(database.databaseUrl).port))
    const { pool } = database, mailbox = createMailbox(), proxySecret = randomBytes(48).toString('base64url')
    const config = { ...createTestConfig(origin), databaseUrl: database.databaseUrl, trustedProxyPeers: ['127.0.0.1'], proxySecret }
    platform = createPlatformServer({ config, pool, sendMail: mailbox.sendMail })
    platform.on('request', (req, res) => {
      if (!req.url?.includes('/deleted-workspaces')) return
      res.once('finish', () => requests.push({ method: req.method, path: req.url, status: res.statusCode }))
    })
    const platformOrigin = await listen(platform); ports.add(Number(new URL(platformOrigin).port))
    const users = { operator: 'deleted-operator@example.test', owner: 'deleted-owner@example.test', other: 'deleted-other@example.test' }, userIds = {}
    for (const [role, email] of Object.entries(users)) {
      const id = userIds[role] = randomUUID()
      await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,clock_timestamp(),clock_timestamp())', [id, role, email])
    }
    const alpha = await createOrganization(pool, userIds.owner, '归档甲方组织'), beta = await createOrganization(pool, userIds.other, '归档乙方组织'), empty = await createOrganization(pool, userIds.owner, '归档空组织')
    const ids = Array.from({ length: 26 }, () => randomUUID()).sort().reverse(), deletedAt = '2026-11-22T09:30:00.123456Z'
    const alphaRows = ids.map((id, i) => ({ id, name: i === 0 ? `归档甲方工作区 ${'长名称'.repeat(15)}` : `归档甲方工作区 ${String(i + 1).padStart(2, '0')}`, slug: `deleted-alpha-${i}`, deletedAt }))
    for (const row of alphaRows) await pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status,deleted_at) VALUES($1,$2,$3,$4,'deleted',$5)", [row.id, alpha.id, row.name, row.slug, row.deletedAt])
    await pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status,deleted_at) VALUES($1,$2,'归档乙方工作区','deleted-beta','deleted',$3)", [randomUUID(), beta.id, deletedAt])
    for (const [name, slug, status] of [['甲方可见工作区', 'alpha-visible', 'registered'], ['甲方保留数据', 'alpha-retained', 'retained']]) await pool.query('INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,$3,$4,$5)', [randomUUID(), alpha.id, name, slug, status])
    const tombstones = async () => (await pool.query("SELECT id,name,slug,status,deleted_at FROM momo_workspaces WHERE status='deleted' ORDER BY id")).rows
    const before = await tombstones()
    const databaseFile = join(home, 'database-url'); await writeFile(databaseFile, database.databaseUrl, { mode: 0o600, flag: 'wx' })
    await runFixturePlatformOperator(home, databaseFile, 'grant', userIds.operator)
    child = startNpmFixtureProcess(process.execPath, [join(candidate, 'server/index.mjs')], home, {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: join(home, 'tmp'), NODE_ENV: 'production',
      HOST: '127.0.0.1', PORT: '0', NITRO_HOST: '127.0.0.1', NITRO_PORT: '0', NUXT_PLATFORM_BASE_URL: platformOrigin, NUXT_PLATFORM_PROXY_SECRET: proxySecret,
    })
    target = await until(async () => {
      assert.equal(child.receipt.exitObserved, false, child.tail(1000))
      const match = /Listening on http:\/\/127\.0\.0\.1:(\d+)/u.exec(child.tail(4000))
      return match ? new URL(`http://127.0.0.1:${match[1]}`) : undefined
    }, 'production Nitro listener'); ports.add(Number(target.port))
    const playwright = process.env.OMB_VERIFY_PLAYWRIGHT; assert.ok(playwright && isAbsolute(playwright))
    const { chromium } = await import(playwright)
    browser = await chromium.launch({ headless: true, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined })
    async function signIn(role, path) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' })
      await context.route('**/*', route => {
        const url = new URL(route.request().url())
        if (url.origin === origin) return route.continue()
        external.push({ origin: url.origin, path: url.pathname }); return route.abort()
      })
      const page = await context.newPage(); activePage = page; page.setDefaultTimeout(12_000)
      page.on('pageerror', error => errors.push(error.message))
      page.on('console', entry => {
        if (!['error', 'warning'].includes(entry.type())) return
        if (/^Failed to load resource: the server responded with a status of (?:403|503) /u.test(entry.text())) return
        errors.push(entry.text())
      })
      await page.goto(origin + path); await page.waitForURL(url => url.pathname === '/login')
      await page.locator('#email').fill(users[role]); await button(page, '获取验证码').click()
      const otpInput = page.locator('#otp'); await visible(otpInput)
      const otp = mailbox.messages.filter(message => message.to === users[role]).at(-1)?.text.match(/\b\d{8}\b/u)?.[0]; assert.ok(otp)
      await otpInput.fill(otp); await button(page, '登录').click(); await page.waitForURL(origin + path)
      return page
    }
    stage = 'actual reads'
    const op = await signIn('operator', orgPage), ownerPage = await signIn('owner', '/workspaces'); activePage = op
    assert.equal(await op.title(), '平台组织 · MoMo bot'); await visible(op.locator('.console-page').getByRole('heading', { name: '平台组织', exact: true }))
    assert.equal(await ownerPage.getByRole('link', { name: '平台组织', exact: true }).count(), 0)
    assert.equal((await ownerPage.request.get(origin + endpoint(alpha.id))).status(), 403)
    assert.equal((await ownerPage.request.get(platformOrigin + endpoint(alpha.id))).status(), 403)
    assert.doesNotMatch(await ownerPage.locator('.console-page').innerText(), /归档甲方工作区|归档乙方工作区/)
    await button(op, `查看 ${alpha.name} 的详情`).click()
    const section = op.getByRole('region', { name: '已删除工作区', exact: true }), table = section.getByRole('table')
    await visible(button(section, '查看已删除工作区'))
    assert.equal(requests.filter(row => row.status === 200).length, 0)
    await button(section, '查看已删除工作区').click(); await visible(table)
    assert.equal(await table.locator('tbody tr').count(), 25)
    assert.deepEqual(await table.locator('tbody td:first-child p:first-child').allTextContents(), alphaRows.slice(0, 25).map(row => row.name))
    assert.equal(await table.locator('time').first().getAttribute('datetime'), deletedAt)
    assert.match(await table.locator('time').first().innerText(), /2026年11月22日 09:30 UTC/u)
    assert.equal(await button(section, '上一页').isDisabled(), true)
    assert.equal(await op.getByRole('button', { name: /^(?:恢复工作区|删除工作区)$/u }).count(), 0)
    const ssr = await op.request.get(origin + orgPage); assert.ok(!(await ssr.text()).includes(alphaRows[0].name)); await ssr.dispose()
    await button(section, '下一页').click(); await visible(table.getByText(alphaRows[25].name, { exact: true }))
    assert.equal(await table.locator('tbody tr').count(), 1); assert.equal(await button(section, '下一页').isDisabled(), true)
    await button(section, '上一页').click(); await visible(table.getByText(alphaRows[0].name, { exact: true }))
    check('real OTP and live operator authorization; scoped 25+1 pages, UTC timestamps, no deleted records in ordinary UI or SSR')

    stage = 'retry and stale response'
    await op.route(origin + endpoint(alpha.id) + '?*', route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":{"message":"隔离验证中的临时不可用，请重试。"}}' }), { times: 1 })
    await button(section, '刷新已删除工作区').click(); await visible(section.getByText('加载失败', { exact: true }))
    assert.equal(await table.count(), 0); await button(section, '重试').click(); await visible(table.getByText(alphaRows[0].name, { exact: true }))
    const held = Promise.withResolvers(), release = Promise.withResolvers()
    const hold = async route => {
      const response = await route.fetch({ maxRetries: 0 }); held.resolve(); await release.promise
      await route.fulfill({ response }).catch(() => {}); await response.dispose()
    }
    await op.route(origin + endpoint(alpha.id) + '?*', hold)
    await button(section, '刷新已删除工作区').click(); await held.promise
    await button(op, `查看 ${beta.name} 的详情`).click(); await visible(button(section, '查看已删除工作区'))
    release.resolve(); await op.unroute(origin + endpoint(alpha.id) + '?*', hold)
    await button(section, '查看已删除工作区').click(); await visible(table.getByText('归档乙方工作区', { exact: true }))
    assert.equal(await table.locator('tbody tr').count(), 1); assert.doesNotMatch(await table.innerText(), /归档甲方/u)
    await button(op, `查看 ${empty.name} 的详情`).click(); await visible(button(section, '查看已删除工作区'))
    await button(section, '查看已删除工作区').click(); await visible(section.getByText('该组织暂无已删除的工作区。', { exact: true }))
    assert.equal(await button(section, '下一页').isDisabled(), true)
    check('retryable unavailable state, real delayed alpha response discarded after selecting beta, and empty organization remain distinct')

    stage = 'responsive'
    await button(op, `查看 ${alpha.name} 的详情`).click(); await visible(button(section, '查看已删除工作区'))
    await button(section, '查看已删除工作区').click(); await visible(table)
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      await op.setViewportSize({ width, height: width === 390 ? 844 : 1000 }); await op.emulateMedia({ colorScheme })
      await section.scrollIntoViewIfNeeded(); assert.equal(await op.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      const path = join(evidence, `deleted-workspaces-${width}-${colorScheme}.png`); await op.screenshot({ path, fullPage: false }); screenshots.push(path)
    }
    assert.equal(await button(section, '刷新已删除工作区').evaluate(element => { element.focus(); return document.activeElement === element }), true)
    assert.deepEqual(external, []); assert.deepEqual(errors, [])
    check('1440 and 390 widths in light/dark retain scrollable tables, keyboard access, no horizontal page overflow or browser errors')

    stage = 'real revocation'
    await runFixturePlatformOperator(home, databaseFile, 'revoke', userIds.operator)
    await button(section, '刷新已删除工作区').click(); await visible(op.getByText('运营权限不可用', { exact: true }))
    assert.equal(await section.count(), 0); assert.doesNotMatch(await op.locator('.console-page').innerText(), /归档甲方工作区|deleted-alpha/u)
    assert.equal(await op.getByRole('link', { name: '平台组织', exact: true }).count(), 0)
    for (const base of [origin, platformOrigin]) assert.equal((await op.request.get(base + endpoint(alpha.id))).status(), 403)
    const denied = await op.reload(); assert.equal(denied.status(), 403)
    assert.deepEqual(await tombstones(), before)
    assert.ok(requests.every(row => row.method === 'GET'))
    check('actual CLI revocation clears all prior records and operator controls; same-cookie Nitro/direct reads and SSR deny; tombstones unchanged')
    result = { origin, platformOrigin, containerId, checks, requests, screenshots, browserErrors: errors, externalRequests: external,
      browserAvailability: 'Browser plugin not available; repository-style Playwright Chromium fixture', seededDeleted: alphaRows.length + 1,
      limitations: ['Synthetic tombstones inserted only into a disposable database', 'No workspace lifecycle or delete mutation invoked', 'Only local Chromium and production Nitro; not production proxy qualification'] }
  } catch (error) {
    failure = error
    if (activePage) {
      observed = { url: activePage.url(), title: await activePage.title().catch(() => null), body: await activePage.locator('body').innerText({ timeout: 1000 }).catch(() => null) }
      await activePage.screenshot({ path: join(evidence, 'failure.png'), fullPage: false }).catch(() => {})
    }
  }
  try { await browser?.close() } catch (error) { cleanupErrors.push(processError(error)) }
  if (child) {
    try { await child.finish(10_000); child.checkCapture(); assert.ok(child.receipt.exitObserved && child.receipt.closed && !child.receipt.timedOut && !child.receipt.forcedPipeClose); assert.throws(() => process.kill(child.receipt.pid, 0), { code: 'ESRCH' }) }
    catch (error) { cleanupErrors.push(processError(error)) }
    await writeFile(join(evidence, 'nitro.log'), child.output(), { mode: 0o600 })
  }
  for (const server of [reservation, platform]) try { await close(server) } catch (error) { cleanupErrors.push(processError(error)) }
  try { await database?.close() } catch (error) { cleanupErrors.push(processError(error)) }
  const inspectedPorts = []
  for (const port of ports) try { const live = await listening(port); inspectedPorts.push({ port, listening: live }); assert.equal(live, false) } catch (error) { cleanupErrors.push(processError(error)) }
  try {
    const after = await inspectConsole(candidate); assert.deepEqual(after, inventory)
    await writeFile(join(evidence, 'candidate-inventory.json'), JSON.stringify(inventory, null, 2) + '\n', { mode: 0o600 })
  } catch (error) { cleanupErrors.push(processError(error)) }
  if (!cleanupErrors.length) try {
    const stat = await lstat(home, { bigint: true }); assert.ok(stat.isDirectory() && stat.dev === identity.dev && stat.ino === identity.ino)
    assert.equal(await readFile(ownerFile, 'utf8'), owner); await rm(home, { recursive: true }); await assert.rejects(lstat(home), { code: 'ENOENT' }); dataRemoved = true
  } catch (error) { cleanupErrors.push(processError(error)) }
  const report = { ...result, status: !failure && !cleanupErrors.length ? 'passed' : 'failed', stage, evidence, fixtureHome: home, dataRemoved, containerId,
    candidate: { directory: candidate, treeSha256: inventory.treeSha256 }, nitro: child?.receipt ?? null, ports: inspectedPorts, cleanupErrors, checks,
    browserErrors: errors, externalRequests: external, observed, failure: failure ? processError(failure) : null }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  t.diagnostic(JSON.stringify({ evidence, status: report.status, stage, checks: checks.length, dataRemoved, cleanupErrors }))
  if (failure) throw failure
  assert.equal(report.status, 'passed')
})
