import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { createPlatformServer } from '../../apps/platform/src/server.ts'
import { createOrganization } from '../../apps/platform/src/organizations.ts'
import { createFixtureDatabase, createMailbox, createTestConfig } from '../../apps/platform/test/fixture.ts'
import { runFixturePlatformOperator } from '../../apps/platform/test/platform-operator-fixture.ts'
import { processError, startNpmFixtureProcess } from '../platform-release/npm-runtime-process.ts'

const exec = promisify(execFile)
const hash = value => createHash('sha256').update(value).digest('hex')
const lookupPage = '/operations/fleet'
const hostPage = `${lookupPage}/hosts`
const endpoint = `/api/platform/v1${hostPage}`
const listen = server => new Promise((yes, no) => {
  server.once('error', no).listen(0, '127.0.0.1', () => { server.off('error', no); yes(`http://127.0.0.1:${server.address().port}`) })
})
const close = server => new Promise((yes, no) => {
  if (!server?.listening) { yes(); return }
  server.close(error => error ? no(error) : yes()); server.closeAllConnections()
})
async function until(read, label) {
  const deadline = Date.now() + 18_000
  do { const value = await read(); if (value) return value; await delay(50) } while (Date.now() < deadline)
  throw new Error(`Fixture did not reach ${label}`)
}
async function assertPortClosed(port) {
  await new Promise((yes, no) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(1000)
    socket.once('connect', () => { socket.destroy(); no(new Error(`Owned port ${port} is still listening`)) })
    socket.once('error', error => error.code === 'ECONNREFUSED' ? yes() : no(error))
    socket.once('timeout', () => { socket.destroy(); no(new Error(`Owned port ${port} inspection timed out`)) })
  })
}

async function inspectConsole(directory) {
  const prefix = join(await realpath('/tmp'), 'momo-fleet-hosts-console-')
  assert.ok(isAbsolute(directory) && resolve(directory) === directory && directory.startsWith(prefix) && directory.endsWith('/apps/console/.output'))
  assert.equal(await realpath(directory), directory)
  const entries = []
  async function visit(path, name) {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) {
      const target = relative(directory, await realpath(path))
      assert.ok(target && target !== '..' && !target.startsWith(`..${sep}`) && !isAbsolute(target), 'Console symlink escaped the private artifact')
      entries.push({ path: name, type: 'symlink', target: await readlink(path) })
    } else if (stat.isDirectory()) {
      entries.push({ path: name, type: 'directory', mode: stat.mode & 0o777 })
      for (const child of (await readdir(path)).sort()) await visit(join(path, child), name ? `${name}/${child}` : child)
    } else {
      assert.ok(stat.isFile() && stat.nlink === 1)
      entries.push({ path: name, type: 'file', mode: stat.mode & 0o777, bytes: stat.size, sha256: hash(await readFile(path)) })
    }
  }
  await visit(directory, '')
  assert.ok(entries.some(entry => entry.path === 'server/index.mjs' && entry.bytes > 0))
  return { treeSha256: hash(JSON.stringify(entries)), entries }
}

async function seedHosts(pool, ownerId) {
  const observedAt = new Date().toISOString()
  const hosts = []
  for (let index = 0; index < 26; index++) {
    const id = randomUUID(), name = `列表夹具主机 ${String(index + 1).padStart(2, '0')}`
    await pool.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash,created_at,last_seen_at,revoked_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9 THEN clock_timestamp() END)`, [id, randomUUID(), name, `list-host-${index}.example.test`,
      index === 25 ? 'x64' : 'arm64', hash(randomBytes(32)), new Date(Date.UTC(2026, 10, 20, 12, 0, 0) - index * 1000), index === 0 ? observedAt : null, index === 25])
    hosts.push({ id, name })
  }
  const organization = await createOrganization(pool, ownerId, '主机列表浏览器夹具')
  for (const [index, status] of ['running', 'retained', 'deleted'].entries()) {
    const id = randomUUID(), slug = `host-list-fixture-${index}`
    await pool.query(`INSERT INTO momo_workspaces(id,organization_id,slug,name,status,deleted_at)
      VALUES($1,$2,$3,$3,$4,CASE WHEN $4='deleted' THEN clock_timestamp() END)`, [id, organization.id, slug, status])
    await pool.query('INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)', [id, organization.id, hosts[0].id, slug])
  }
  return { first: hosts[0], last: hosts[25], observedAt }
}

async function fleetState(pool) {
  const tables = ['momo_fleet_hosts', 'momo_fleet_assignments', 'momo_fleet_jobs', 'momo_fleet_job_targets', 'momo_fleet_outbox', 'momo_workspaces']
  const state = await Promise.all(tables.map(async table => (await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows))
  return hash(JSON.stringify(state))
}

if (process.argv[2] === '--inspect-console') {
  const inventory = await inspectConsole(process.argv[3])
  await writeFile(process.argv[4], JSON.stringify(inventory, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log(inventory.treeSha256)
} else test('built operator Fleet hosts page reads isolated inventory and clears it after revocation', { timeout: 180_000 }, async t => {
  const candidate = process.env.MOMO_VERIFY_FLEET_HOSTS_CANDIDATE
  const treeSha256 = process.env.MOMO_VERIFY_FLEET_HOSTS_TREE
  assert.ok(candidate); assert.match(treeSha256 ?? '', /^[a-f0-9]{64}$/u)
  const inventory = await inspectConsole(candidate); assert.equal(inventory.treeSha256, treeSha256)
  const evidence = await mkdtemp(join(tmpdir(), 'momo-fleet-hosts-evidence-'))
  const home = await mkdtemp(join(tmpdir(), 'momo-fleet-hosts-home-'))
  const identity = await lstat(home, { bigint: true }), owner = randomUUID(), ownerFile = join(home, '.fixture-owner')
  await writeFile(ownerFile, owner, { flag: 'wx', mode: 0o600 }); await mkdir(join(home, 'tmp'))
  const checks = [], requests = [], browserErrors = [], expectedDenialDiagnostics = [], external = [], images = [], ports = new Set(), cleanupErrors = []
  const deniedPages = new Set()
  let database, platform, proxy, target, nitro, browserServer, browser, activePage, intercept, releaseHeld, failure
  let stage = 'startup', containerId, browserPid, origin, platformOrigin, before, after, dataRemoved = false, containerRemoved = false
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const visible = locator => locator.waitFor({ state: 'visible', timeout: 8000 })
  const check = name => { checks.push(name); console.log(`PASS ${name}`) }
  try {
    proxy = createServer((incoming, outgoing) => {
      if (!target) { outgoing.writeHead(503).end(); return }
      const fault = intercept?.matches(new URL(incoming.url, origin)) ? intercept : null
      if (fault) intercept = undefined
      if (fault?.fail) { outgoing.writeHead(503, { 'content-type': 'application/json' }).end('{}'); return }
      const upstream = httpRequest({ hostname: '127.0.0.1', port: target.port, method: incoming.method, path: incoming.url,
        headers: incoming.headers, timeout: 15_000 }, response => {
        response.once('error', error => { fault?.ready.resolve(processError(error)); outgoing.destroy() })
        if (!fault) { outgoing.writeHead(response.statusCode, response.headers); response.pipe(outgoing); return }
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.once('end', async () => {
          fault.ready.resolve(response.statusCode)
          await fault.release.promise
          if (!outgoing.destroyed) outgoing.writeHead(response.statusCode, response.headers).end(Buffer.concat(chunks))
          fault.finished.resolve({ aborted: outgoing.destroyed })
        })
      })
      upstream.once('timeout', () => upstream.destroy(new Error('Fixture proxy timed out')))
      upstream.once('error', () => { if (!outgoing.headersSent) outgoing.writeHead(503); outgoing.end() })
      outgoing.once('close', () => { if (!outgoing.writableFinished) upstream.destroy() }); incoming.once('error', () => upstream.destroy()); incoming.pipe(upstream)
    })
    origin = await listen(proxy); ports.add(Number(new URL(origin).port))
    database = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 }); containerId = database.containerId
    ports.add(Number(new URL(database.databaseUrl).port))
    const { pool } = database, mailbox = createMailbox(), proxySecret = randomBytes(48).toString('base64url')
    platform = createPlatformServer({ pool, sendMail: mailbox.sendMail,
      config: { ...createTestConfig(origin), databaseUrl: database.databaseUrl, trustedProxyPeers: ['127.0.0.1'], proxySecret } })
    platform.on('request', (req, res) => {
      if (req.url?.split('?')[0] !== endpoint) return
      res.once('finish', () => requests.push({ method: req.method, path: req.url, status: res.statusCode, hasAuthorization: req.headers.authorization !== undefined }))
    })
    platformOrigin = await listen(platform); ports.add(Number(new URL(platformOrigin).port))
    const users = { operator: { id: randomUUID(), email: 'host-list-operator@example.test' }, owner: { id: randomUUID(), email: 'host-list-owner@example.test' } }
    for (const [role, { id, email }] of Object.entries(users)) {
      await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,clock_timestamp(),clock_timestamp())', [id, role, email])
    }
    const databaseFile = join(home, 'database-url'); await writeFile(databaseFile, database.databaseUrl, { mode: 0o600, flag: 'wx' })
    assert.equal((await runFixturePlatformOperator(home, databaseFile, 'grant', users.operator.id)).changed, true)
    nitro = startNpmFixtureProcess(process.execPath, [join(candidate, 'server/index.mjs')], home, {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: join(home, 'tmp'), NODE_ENV: 'production',
      HOST: '127.0.0.1', PORT: '0', NITRO_HOST: '127.0.0.1', NITRO_PORT: '0', NUXT_PLATFORM_BASE_URL: platformOrigin, NUXT_PLATFORM_PROXY_SECRET: proxySecret,
    })
    target = await until(async () => {
      assert.equal(nitro.receipt.exitObserved, false, nitro.tail(1000))
      const match = /Listening on http:\/\/127\.0\.0\.1:(\d+)/u.exec(nitro.tail(4000))
      return match && new URL(`http://127.0.0.1:${match[1]}`)
    }, 'Nitro listener'); ports.add(Number(target.port))
    const playwright = process.env.OMB_VERIFY_PLAYWRIGHT; assert.ok(playwright && isAbsolute(playwright))
    const { chromium } = await import(playwright)
    browserServer = await chromium.launchServer({ headless: true, host: '127.0.0.1', port: 0, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined,
      env: { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: join(home, 'tmp') } })
    browserPid = browserServer.process().pid; assert.ok(browserPid)
    const ws = new URL(browserServer.wsEndpoint()); assert.equal(ws.hostname, '127.0.0.1'); ports.add(Number(ws.port))
    browser = await chromium.connect(browserServer.wsEndpoint())

    async function signIn(user) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' })
      await context.route('**/*', route => {
        const url = new URL(route.request().url())
        if (url.origin === origin) return route.continue()
        external.push({ origin: url.origin, path: url.pathname }); return route.abort()
      })
      const page = await context.newPage(); activePage = page; page.setDefaultTimeout(8000)
      page.on('pageerror', error => browserErrors.push(error.message))
      page.on('console', entry => {
        if (!['error', 'warning'].includes(entry.type())) return
        if (/^Failed to load resource: the server responded with a status of (?:403|503) /u.test(entry.text())) return
        if (entry.text() === '[NUXT_E1005]' && deniedPages.has(page) && new URL(page.url()).pathname === hostPage) {
          expectedDenialDiagnostics.push({ path: hostPage, message: entry.text() }); return
        }
        browserErrors.push(entry.text())
      })
      await page.goto(origin + '/workspaces'); await page.waitForURL(url => url.pathname === '/login')
      await page.locator('#email').fill(user.email); await button(page, '获取验证码').click()
      await visible(page.locator('#otp'))
      const otp = mailbox.messages.filter(message => message.to === user.email).at(-1)?.text.match(/\b\d{8}\b/u)?.[0]; assert.ok(otp)
      await page.locator('#otp').fill(otp); await button(page, '登录').click(); await page.waitForURL(origin + '/workspaces')
      return page
    }
    function holdResponse(matches) {
      assert.equal(intercept, undefined)
      const ready = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers()
      let response
      void ready.promise.then(value => { response = value })
      intercept = { matches, ready, release, finished }
      releaseHeld = release.resolve
      return { wait: () => until(() => response, 'held real API response'),
        async release() { release.resolve(); const outcome = await finished.promise; releaseHeld = undefined; return outcome } }
    }

    stage = 'operator host entry and initial load'
    const op = await signIn(users.operator)
    const consolePage = op.locator('.console-page')
    const table = consolePage.getByRole('table', { name: '已登记的主机' })
    const hostRequest = url => url.origin === origin && url.pathname === endpoint
    const firstRequest = url => hostRequest(url) && !url.searchParams.has('cursor')
    const openLookup = () => op.getByRole('link', { name: '主机任务', exact: true }).click()
    await openLookup(); await op.waitForURL(origin + lookupPage)
    await visible(consolePage.getByRole('heading', { name: '主机任务', exact: true }))
    const hostsLink = consolePage.getByRole('link', { name: '查看主机', exact: true })
    await visible(hostsLink)
    const initial = holdResponse(firstRequest)
    await hostsLink.click(); await op.waitForURL(origin + hostPage)
    assert.equal(await initial.wait(), 200)
    await visible(consolePage.getByRole('heading', { name: '主机列表', exact: true }))
    await visible(consolePage.getByText('正在加载…', { exact: true }))
    assert.equal(await table.count(), 0)
    await initial.release()
    await visible(consolePage.getByText('尚无已登记的主机', { exact: true }))
    assert.equal(await button(op, '上一页').isDisabled(), true)
    assert.equal(await button(op, '下一页').isDisabled(), true)
    await until(async () => await op.title() === '主机列表 · MoMo bot', 'host page document title')
    check('existing Fleet entry opens the operator host list; real loading resolves to an empty state')

    stage = 'populated list and layout'
    const { first, last, observedAt } = await seedHosts(pool, users.owner.id)
    before = await fleetState(pool)
    await button(op, '刷新主机').click(); await visible(table.getByText(first.name, { exact: true }))
    assert.equal(await table.getByRole('row').count(), 26)
    const firstRow = table.getByRole('row').filter({ hasText: first.name })
    await visible(firstRow.getByText(first.id, { exact: true })); await visible(firstRow.getByText('arm64', { exact: true }))
    await visible(firstRow.getByText('不可用', { exact: true })); await visible(firstRow.getByRole('cell', { name: '2', exact: true }))
    assert.equal(await firstRow.locator('time').getAttribute('datetime'), observedAt)
    assert.match(await firstRow.locator('time').innerText(), / UTC$/u)
    assert.equal((await table.innerText()).includes('在线'), false)
    assert.equal((await consolePage.innerText()).includes('list-host-0.example.test'), false)
    const scroller = consolePage.getByRole('region', { name: '主机列表' })
    for (const [width, height, colorScheme] of [[1440, 1000, 'light'], [1440, 1000, 'dark'], [390, 844, 'light'], [390, 844, 'dark']]) {
      await op.setViewportSize({ width, height }); await op.emulateMedia({ colorScheme })
      await until(() => op.evaluate(theme => document.documentElement.classList.contains(theme), colorScheme), `${colorScheme} theme`)
      assert.equal(await op.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      if (width === 390) {
        assert.equal(await scroller.evaluate(el => el.scrollWidth > el.clientWidth), true)
        const statusBox = await firstRow.getByText('不可用', { exact: true }).boundingBox()
        const scrollerBox = await scroller.boundingBox()
        assert.ok(statusBox && scrollerBox && statusBox.x + statusBox.width <= scrollerBox.x + scrollerBox.width,
          'Host state must be readable without horizontal scrolling on mobile')
        for (const [label, lines] of [[first.name, 2], [first.id, 3]]) {
          const lineCount = await firstRow.getByText(label, { exact: true }).evaluate(el => el.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(el).lineHeight))
          assert.ok(lineCount <= lines, `Expected ${label} to occupy at most ${lines} lines on mobile, got ${lineCount}`)
        }
        await button(op, '下一页').focus(); await op.keyboard.press('Tab')
        const focus = await scroller.evaluate(el => ({ focused: el === document.activeElement,
          style: getComputedStyle(el).outlineStyle, width: getComputedStyle(el).outlineWidth }))
        assert.deepEqual(focus, { focused: true, style: 'solid', width: '2px' })
        await op.keyboard.press('ArrowRight')
        await until(() => scroller.evaluate(el => el.scrollLeft > 0), 'keyboard table scroll')
        await scroller.evaluate(el => { el.scrollLeft = 0; el.blur() })
        await consolePage.getByRole('heading', { name: '主机列表', exact: true }).scrollIntoViewIfNeeded()
      }
      const path = join(evidence, `hosts-${width}-${colorScheme}.png`); await op.screenshot({ path, fullPage: false }); images.push(path)
    }
    await op.setViewportSize({ width: 1440, height: 1000 }); await op.emulateMedia({ colorScheme: 'light' })
    check('real host architecture, historical UTC time, unavailable status and retained-workspace count render in both themes and sizes')

    stage = 'cursor navigation and stale response'
    await button(op, '下一页').click(); await visible(table.getByText(last.name, { exact: true }))
    const lastRow = table.getByRole('row').filter({ hasText: last.name })
    await visible(lastRow.getByText('已撤销', { exact: true })); await visible(lastRow.getByText('x64', { exact: true }))
    await visible(lastRow.getByText('尚无记录', { exact: true })); await visible(lastRow.getByRole('cell', { name: '0', exact: true }))
    await visible(consolePage.getByText('第 2 页', { exact: true })); assert.equal(await button(op, '下一页').isDisabled(), true)
    await button(op, '上一页').click(); await visible(table.getByText(first.name, { exact: true }))
    const delayed = holdResponse(url => hostRequest(url) && url.searchParams.has('cursor'))
    await button(op, '下一页').click(); assert.equal(await delayed.wait(), 200)
    await visible(consolePage.getByText('正在加载…', { exact: true })); assert.equal(await table.count(), 0)
    await button(op, '上一页').click(); await visible(table.getByText(first.name, { exact: true }))
    assert.equal((await delayed.release()).aborted, true); await visible(consolePage.getByText('第 1 页', { exact: true }))
    assert.equal(await table.getByText(last.name, { exact: true }).count(), 0)
    check('cursor advances and returns, and a delayed second page cannot restore stale rows')

    stage = 'failed request and retry'
    intercept = { matches: firstRequest, fail: true }
    await button(op, '刷新主机').click(); await visible(consolePage.getByText('加载失败', { exact: true }))
    assert.equal(await table.count(), 0)
    const failed = join(evidence, 'hosts-error.png'); await op.screenshot({ path: failed, fullPage: false }); images.push(failed)
    await button(op, '重试').click(); await visible(table.getByText(first.name, { exact: true }))
    await consolePage.getByRole('link', { name: '返回任务查询', exact: true }).click(); await op.waitForURL(origin + lookupPage)
    await op.getByLabel('任务 ID', { exact: true }).fill('invalid'); await button(op, '查看任务').click()
    await visible(consolePage.getByText('请输入有效的任务 ID。', { exact: true }))
    await hostsLink.click(); await op.waitForURL(origin + hostPage); await visible(table.getByText(first.name, { exact: true }))
    check('load error clears the list, retry reaches the real API, and existing task lookup still works')

    stage = 'owner denial and live operator revocation'
    const ownerPage = await signIn(users.owner)
    assert.equal(await ownerPage.getByRole('link', { name: '主机任务', exact: true }).count(), 0)
    for (const base of [origin, platformOrigin]) assert.equal((await ownerPage.request.get(base + endpoint)).status(), 403)
    async function assertDeniedPage(page, navigate) {
      deniedPages.add(page)
      try {
        const response = await navigate()
        assert.equal(response.status(), 403)
        await visible(page.getByRole('heading', { name: '服务暂时不可用', exact: true }))
        assert.equal((await response.text()).includes(first.id), false)
        assert.equal((await response.text()).includes(last.id), false)
        assert.equal(await page.getByRole('table', { name: '已登记的主机' }).count(), 0)
      } finally {
        deniedPages.delete(page)
      }
    }
    await assertDeniedPage(ownerPage, () => ownerPage.goto(origin + hostPage, { waitUntil: 'networkidle' }))
    activePage = op
    await button(op, '下一页').click(); await visible(table.getByText(last.name, { exact: true }))
    assert.equal((await runFixturePlatformOperator(home, databaseFile, 'revoke', users.operator.id)).changed, true)
    await button(op, '刷新主机').click(); await visible(consolePage.getByText('运营权限不可用', { exact: true }))
    assert.equal(await table.count(), 0); assert.equal(await button(op, '上一页').count(), 0)
    assert.equal((await consolePage.innerText()).includes(last.id), false)
    assert.equal(await op.getByRole('link', { name: '主机任务', exact: true }).count(), 0)
    for (const base of [origin, platformOrigin]) assert.equal((await op.request.get(base + endpoint)).status(), 403)
    await assertDeniedPage(op, () => op.reload({ waitUntil: 'networkidle' }))
    after = await fleetState(pool); assert.equal(after, before)
    assert.ok(requests.length > 0 && requests.every(request => request.method === 'GET' && !request.hasAuthorization))
    assert.deepEqual(external, []); assert.deepEqual(browserErrors, [])
    check('ordinary account and revoked operator receive API/SSR denial; revocation clears rows and controls; GET requests leave Fleet data unchanged')
  } catch (error) {
    failure = error
    if (activePage) await activePage.screenshot({ path: join(evidence, 'failure.png'), fullPage: false }).catch(() => {})
  }
  releaseHeld?.()
  const cleanup = async action => { try { await action() } catch (error) { cleanupErrors.push(processError(error)) } }
  await cleanup(() => browser?.close())
  await cleanup(async () => {
    if (!browserServer) return
    try { await browserServer.close() } catch (error) { await browserServer.kill(); throw error }
    assert.throws(() => process.kill(browserPid, 0), { code: 'ESRCH' })
  })
  await cleanup(async () => {
    if (!nitro) return
    await nitro.finish(10_000); nitro.checkCapture()
    assert.ok(nitro.receipt.exitObserved && nitro.receipt.closed && !nitro.receipt.timedOut && !nitro.receipt.forcedPipeClose)
    assert.throws(() => process.kill(nitro.receipt.pid, 0), { code: 'ESRCH' })
    await writeFile(join(evidence, 'nitro.log'), nitro.output(), { mode: 0o600 })
  })
  for (const server of [proxy, platform]) await cleanup(() => close(server))
  await cleanup(async () => {
    if (!database) return
    await database.close()
    await assert.rejects(exec('docker', ['inspect', '--type', 'container', containerId], { timeout: 5000 }), error => /No such (object|container)/iu.test(error.stderr))
    containerRemoved = true
  })
  await cleanup(async () => { for (const port of ports) await assertPortClosed(port) })
  await cleanup(async () => {
    assert.deepEqual(await inspectConsole(candidate), inventory)
    await writeFile(join(evidence, 'candidate-inventory.json'), JSON.stringify(inventory, null, 2) + '\n', { mode: 0o600 })
  })
  if (!cleanupErrors.length) await cleanup(async () => {
    const stat = await lstat(home, { bigint: true }); assert.ok(stat.isDirectory() && stat.dev === identity.dev && stat.ino === identity.ino)
    assert.equal(await readFile(ownerFile, 'utf8'), owner); await rm(home, { recursive: true })
    await assert.rejects(lstat(home), { code: 'ENOENT' }); dataRemoved = true
  })
  const report = { status: !failure && !cleanupErrors.length ? 'passed' : 'failed', stage, evidence, checks, images, origin, platformOrigin,
    candidate, treeSha256, fixtureHome: home, dataRemoved, containerId, containerRemoved, nitro: nitro?.receipt ?? null, browserPid,
    ports: [...ports], cleanupErrors, requests, browserErrors, expectedDenialDiagnostics, external, before, after, failure: failure ? processError(failure) : null }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  t.diagnostic(JSON.stringify({ status: report.status, stage, evidence, checks: checks.length, dataRemoved, containerRemoved, cleanupErrors }))
  if (failure) throw failure
  assert.equal(report.status, 'passed')
})
