import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { createPlatformServer } from '../../apps/platform/src/server.ts'
import { createFixtureDatabase, createMailbox, createTestConfig } from '../../apps/platform/test/fixture.ts'
import { changeMember, createOrganization } from '../../apps/platform/src/organizations.ts'
import { createWorkspace } from '../../apps/platform/src/workspaces.ts'
import { setWorkspaceMember } from '../../apps/platform/src/workspace-access.ts'
import { transaction } from '../../apps/platform/src/database.ts'
import { startConsoleFixture } from '../../apps/console/test/console-fixture.ts'

const listen = server => new Promise((yes, no) => server.once('error', no).listen(0, '127.0.0.1', () => yes(`http://127.0.0.1:${server.address().port}`)))
const close = server => new Promise((yes, no) => { if (!server?.listening) return yes(); server.close(error => error ? no(error) : yes()); server.closeAllConnections() })
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const execute = promisify(execFile)
async function inventory(root) {
  const entries = []
  async function visit(path, name) {
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) {
      const resolved = await realpath(path), inside = relative(root, resolved)
      assert.ok(inside && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
      entries.push({ path: name, type: 'symlink', target: await readlink(path) })
    } else if (stat.isDirectory()) { for (const child of (await readdir(path)).sort()) await visit(join(path, child), `${name}/${child}`) }
    else { assert.ok(stat.isFile() && !stat.isSymbolicLink()); entries.push({ path: name, bytes: stat.size, sha256: hash(await readFile(path)) }) }
  }
  await visit(root, '')
  return { sha256: hash(JSON.stringify(entries)), entries }
}
async function closedPort(port) {
  return new Promise((yes, no) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(1000).once('timeout', () => { socket.destroy(); no(new Error('Port probe timed out')) })
    socket.once('connect', () => { socket.destroy(); yes(false) })
    socket.once('error', error => { socket.destroy(); if (error.code === 'ECONNREFUSED') yes(true); else no(error) })
  })
}

test('built workspace member page completes role changes and retries the exact historical operation', { timeout: 180_000 }, async t => {
  const evidence = process.env.MOMO_MEMBER_CONSOLE_EVIDENCE
  assert.ok(evidence?.startsWith('/') && await realpath(evidence) === evidence)
  const home = await realpath(await mkdtemp(join(tmpdir(), 'momo-member-console-'))), ports = new Set(), checks = [], requests = [], errors = [], expectedNetworkErrors = [], requestFailures = []
  let expectedAbortedUrl
  let database, reservation, platform, consoleFixture, browser, browserServer, browserPid, candidateInventory, target, containerId, failure, userIds, workspace, activePage
  const after = {}, sourceHashes = {}, screenshots = []
  const sourceFiles = ['apps/console/app/components/WorkspaceMemberManager.vue', 'apps/console/app/utils/workspace-member-intent.ts',
    'apps/console/app/pages/workspaces/[id]/members.vue', 'apps/console/app/composables/usePlatform.ts',
    'apps/console/server/api/[...path].ts', 'apps/console/server/utils/workspace-member-proxy.ts',
    'apps/platform/src/workspace-member-routes.ts', 'apps/platform/src/workspace-access.ts', 'apps/platform/src/server.ts',
    'packages/platform-contracts/src/workspace-members.ts', 'apps/platform/migrations/0024_workspace_member_operations.sql']
  const recorded = name => { checks.push(name); console.log(`PASS ${name}`) }
  try {
    for (const path of sourceFiles) sourceHashes[path] = hash(await readFile(path))
    const candidate = join(home, 'candidate')
    await cp('apps/console/.output', candidate, { recursive: true, verbatimSymlinks: true })
    candidateInventory = await inventory(candidate)
    reservation = createServer((req, res) => {
      if (!target) return res.writeHead(503).end()
      const upstream = httpRequest({ hostname: '127.0.0.1', port: target, method: req.method, path: req.url, headers: req.headers, timeout: 15000 }, response => {
        res.writeHead(response.statusCode, response.headers); response.pipe(res)
      })
      upstream.once('timeout', () => upstream.destroy(new Error('Fixture proxy deadline')))
      upstream.once('error', () => { if (!res.headersSent) res.writeHead(503); res.end() })
      req.pipe(upstream)
    })
    const origin = await listen(reservation); ports.add(Number(new URL(origin).port))
    database = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30000 }); containerId = database.containerId
    ports.add(Number(new URL(database.databaseUrl).port))
    const mailbox = createMailbox(), proxySecret = randomBytes(32).toString('base64url')
    platform = createPlatformServer({ config: { ...createTestConfig(origin), consoleOrigin: origin, databaseUrl: database.databaseUrl,
      trustedProxyPeers: ['127.0.0.1'], proxySecret }, pool: database.pool, sendMail: mailbox.sendMail })
    platform.on('request', (req, res) => {
      if (/\/members(?:\/|$)/u.test(req.url ?? '')) res.once('finish', () => requests.push({ method: req.method, path: req.url, status: res.statusCode }))
    })
    const platformOrigin = await listen(platform); ports.add(Number(new URL(platformOrigin).port))
    const users = { owner: 'member-console-owner@example.test', target: 'member-console-target@example.test', viewer: 'member-console-viewer@example.test', other: 'member-console-other@example.test' }
    userIds = {}
    for (const [role, email] of Object.entries(users)) {
      const id = userIds[role] = randomUUID()
      await database.pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,clock_timestamp(),clock_timestamp())', [id, `fixture-${role}`, email])
    }
    const org = await createOrganization(database.pool, userIds.owner, '成员管理验证组织')
    await createOrganization(database.pool, userIds.other, '另一个验证组织')
    workspace = await createWorkspace(database.pool, userIds.owner, { organizationId: org.id, name: '成员管理验证工作区', slug: 'member-console-fixture' })
    for (const role of ['target', 'viewer']) await database.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES($1,$2,'member')", [org.id, userIds[role]])
    await transaction(database.pool, async db => {
      await setWorkspaceMember(db, { kind: 'user', userId: userIds.owner }, workspace.id, userIds.owner, 'admin')
      await setWorkspaceMember(db, { kind: 'user', userId: userIds.owner }, workspace.id, userIds.viewer, 'admin')
    })
    consoleFixture = await startConsoleFixture(join(candidate, 'server/index.mjs'), platformOrigin, proxySecret)
    target = Number(new URL(consoleFixture.origin).port); ports.add(target)
    const { chromium } = await import(process.env.OMB_VERIFY_PLAYWRIGHT || 'playwright')
    await mkdir(join(home, 'browser-tmp'))
    browserServer = await chromium.launchServer({ headless: true, host: '127.0.0.1', port: 0,
      executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined,
      env: { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: join(home, 'browser-tmp') } })
    browserPid = browserServer.process().pid; assert.ok(browserPid)
    const browserEndpoint = new URL(browserServer.wsEndpoint()); assert.equal(browserEndpoint.hostname, '127.0.0.1'); ports.add(Number(browserEndpoint.port))
    browser = await chromium.connect(browserServer.wsEndpoint())
    const contexts = [], visible = locator => locator.waitFor({ state: 'visible' })
    const pageFor = async role => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } }); contexts.push(context)
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
      const page = await context.newPage(); activePage = page; page.setDefaultTimeout(12000)
      page.on('requestfailed', failed => requestFailures.push({ role, method: failed.method(), url: failed.url(), error: failed.failure()?.errorText }))
      page.on('pageerror', error => errors.push({ role, message: error.message }))
      page.on('console', message => {
        if (message.type() !== 'error') return
        const entry = { role, console: message.text(), url: message.location().url }
        if (role === 'owner' && entry.console === 'Failed to load resource: net::ERR_FAILED' && entry.url === expectedAbortedUrl) expectedNetworkErrors.push(entry)
        else if (!/Failed to load resource.*status of (4|5)\d\d/u.test(entry.console)) errors.push(entry)
      })
      await page.goto(`${origin}/workspaces/${workspace.id}/members`)
      await page.getByRole('textbox', { name: '邮箱' }).fill(users[role])
      await page.getByRole('button', { name: '获取验证码', exact: true }).click()
      await visible(page.getByRole('textbox', { name: '邮箱验证码' }))
      const otp = mailbox.messages.filter(item => item.to === users[role]).at(-1)?.text.match(/\b\d{8}\b/u)?.[0]
      assert.ok(otp); await page.getByRole('textbox', { name: '邮箱验证码' }).fill(otp)
      await page.getByRole('button', { name: '登录', exact: true }).click()
      await page.waitForURL(`${origin}/workspaces/${workspace.id}/members`)
      return page
    }
    const owner = await pageFor('owner')
    await visible(owner.getByRole('heading', { name: '工作区成员', exact: true }))
    assert.match(await owner.title(), /工作区成员/u)
    const section = owner.getByRole('region', { name: '管理工作区成员' })
    await visible(section)
    await section.getByRole('combobox', { name: '组织成员', exact: true }).click()
    await owner.getByRole('option', { name: `fixture-target · ${users.target}`, exact: true }).click()
    await section.getByRole('button', { name: '添加成员', exact: true }).click()
    const row = () => owner.getByRole('row').filter({ has: owner.getByRole('cell', { name: users.target, exact: true }) })
    await visible(row())
    const roleSelect = () => row().getByRole('combobox', { name: `${users.target} 的工作区角色`, exact: true })
    assert.equal(await roleSelect().textContent(), '成员')
    recorded('owner adds an existing organization member through the real built console and platform')
    await roleSelect().click(); await owner.getByRole('option', { name: '管理员', exact: true }).click()
    await owner.waitForFunction(({ id }) => document.querySelector(`[aria-label="${id} 的工作区角色"]`)?.textContent === '管理员', { id: users.target })
    recorded('workspace member promotion renders the current admin role')
    let intercepted
    await owner.route(`**/api/platform/v1/workspaces/${workspace.id}/members/${userIds.target}`, async route => {
      if (route.request().method() !== 'PATCH') return route.continue()
      intercepted = route.request().postDataJSON()
      const response = await route.fetch()
      assert.equal(response.status(), 200)
      expectedAbortedUrl = route.request().url()
      await route.abort('failed')
    }, { times: 1 })
    await roleSelect().click(); await owner.getByRole('option', { name: '成员', exact: true }).click()
    await visible(owner.getByRole('button', { name: '重试原操作', exact: true }))
    assert.ok(intercepted)
    const later = { requestId: randomUUID(), expectedRole: 'member', role: 'admin' }
    const laterResult = await owner.evaluate(async ({ path, body }) => {
      const response = await fetch(path, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return response.status
    }, { path: `/api/platform/v1/workspaces/${workspace.id}/members/${userIds.target}`, body: later })
    assert.equal(laterResult, 200)
    await owner.reload()
    await visible(owner.getByRole('button', { name: '重试原操作', exact: true }))
    await owner.getByRole('button', { name: '重试原操作', exact: true }).click()
    await owner.getByRole('button', { name: '重试原操作', exact: true }).waitFor({ state: 'detached' })
    await owner.waitForFunction(({ id }) => document.querySelector(`[aria-label="${id} 的工作区角色"]`)?.textContent === '管理员', { id: users.target })
    assert.equal(await owner.getByRole('button', { name: '重试原操作', exact: true }).count(), 0)
    const state = await database.pool.query('SELECT role FROM momo_workspace_members WHERE workspace_id=$1 AND user_id=$2', [workspace.id, userIds.target])
    assert.equal(state.rows[0].role, 'admin')
    const operations = await database.pool.query('SELECT request_id,expected_role,role FROM momo_workspace_member_operations WHERE workspace_id=$1 AND user_id=$2 ORDER BY recorded_at', [workspace.id, userIds.target])
    assert.equal(operations.rowCount, 4); assert.equal(operations.rows.filter(item => item.request_id === intercepted.requestId).length, 1)
    recorded('lost response survives reload; exact historical replay does not revert a later distinct role update')
    await owner.emulateMedia({ colorScheme: 'dark' })
    await owner.setViewportSize({ width: 390, height: 844 })
    assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    const screenshot = join(evidence, 'members-mobile-dark.png'); await owner.screenshot({ path: screenshot, fullPage: true }); screenshots.push(screenshot)
    await row().getByRole('button', { name: `移除 ${users.target}`, exact: true }).click()
    await row().waitFor({ state: 'detached' })
    recorded('member removal completes at mobile width without document overflow')
    const viewer = await pageFor('viewer')
    await visible(viewer.getByRole('cell', { name: users.viewer, exact: true }))
    assert.equal(await viewer.getByRole('button', { name: '添加成员', exact: true }).count(), 0)
    const other = await pageFor('other')
    await visible(other.getByText('工作区不可访问', { exact: true }))
    assert.equal(await other.getByText(users.owner, { exact: true }).count(), 0)
    recorded('workspace-only admin remains a reader; another tenant sees no member data')
    await transaction(database.pool, db => setWorkspaceMember(db, { kind: 'user', userId: userIds.owner }, workspace.id, userIds.viewer, null))
    await owner.setViewportSize({ width: 1440, height: 900 }); await owner.emulateMedia({ colorScheme: 'light' }); await owner.reload()
    const ownerRow = owner.getByRole('row').filter({ has: owner.getByRole('cell', { name: users.owner, exact: true }) })
    await visible(ownerRow)
    await ownerRow.getByRole('button', { name: `移除 ${users.owner}`, exact: true }).click()
    await visible(owner.getByText('请先指定另一位工作区管理员。', { exact: true }))
    assert.equal((await database.pool.query("SELECT role FROM momo_workspace_members WHERE workspace_id=$1 AND user_id=$2", [workspace.id, userIds.owner])).rows[0].role, 'admin')
    const shot = join(evidence, 'members-desktop-light-last-admin.png'); await owner.screenshot({ path: shot, fullPage: true }); screenshots.push(shot)
    recorded('last-admin removal is rejected and the current membership remains intact')
    await transaction(database.pool, db => setWorkspaceMember(db, { kind: 'user', userId: userIds.owner }, workspace.id, userIds.viewer, 'admin'))
    await changeMember(database.pool, userIds.owner, org.id, userIds.viewer, 'admin')
    await viewer.reload()
    await visible(viewer.getByRole('region', { name: '管理工作区成员' }))
    await changeMember(database.pool, userIds.owner, org.id, userIds.viewer, 'member')
    const previousOperationCount = (await database.pool.query('SELECT count(*)::int AS count FROM momo_workspace_member_operations')).rows[0].count
    await viewer.getByRole('combobox', { name: `${users.owner} 的工作区角色`, exact: true }).click()
    await viewer.getByRole('option', { name: '成员', exact: true }).click()
    await viewer.getByRole('region', { name: '管理工作区成员' }).waitFor({ state: 'detached' })
    await visible(viewer.getByRole('cell', { name: users.viewer, exact: true }))
    assert.equal(await viewer.getByRole('button', { name: '添加成员', exact: true }).count(), 0)
    assert.equal((await database.pool.query('SELECT count(*)::int AS count FROM momo_workspace_member_operations')).rows[0].count, previousOperationCount)
    recorded('organization admin demotion refreshes cached authority and replaces rejected controls with the read-only member list')
    await transaction(database.pool, async db => {
      for (let number = 0; number < 51; number++) {
        const id = `page_${String(number).padStart(3, '0')}`, email = `${id}@example.test`
        await db.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,clock_timestamp(),clock_timestamp())', [id, email])
        await db.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES($1,$2,'member')", [org.id, id])
        await setWorkspaceMember(db, { kind: 'user', userId: userIds.owner }, workspace.id, id, 'member')
      }
    })
    await owner.reload()
    const directorySelect = owner.getByRole('combobox', { name: '组织成员', exact: true })
    await owner.waitForFunction(() => document.querySelector('[aria-label="组织成员"]')?.getAttribute('disabled') === null)
    await directorySelect.click()
    assert.equal(await owner.getByRole('option', { name: 'page_050 · page_050@example.test', exact: true }).count(), 0)
    await owner.keyboard.press('Escape')
    await owner.getByRole('button', { name: '下一页', exact: true }).click()
    await visible(owner.getByRole('cell', { name: 'page_050@example.test', exact: true }))
    recorded('existing members on later pages are excluded from the add directory and remain reachable through pagination')
    after.operations = (await database.pool.query('SELECT request_id,workspace_id,user_id,expected_role,role FROM momo_workspace_member_operations ORDER BY recorded_at')).rows
    after.members = (await database.pool.query('SELECT user_id,role FROM momo_workspace_members WHERE workspace_id=$1 ORDER BY user_id', [workspace.id])).rows
    assert.deepEqual(errors, [])
    assert.equal(expectedNetworkErrors.length, 1)
    assert.deepEqual(requestFailures, [{ role: 'owner', method: 'PATCH', url: expectedAbortedUrl, error: 'net::ERR_FAILED' }])
    for (const [path, digest] of Object.entries(sourceHashes)) assert.equal(hash(await readFile(path)), digest)
    assert.equal((await inventory(candidate)).sha256, candidateInventory.sha256)
  } catch (error) {
    failure = error; console.error(error)
    if (activePage) {
      await writeFile(join(evidence, 'failure.html'), await activePage.content()).catch(() => {})
      await writeFile(join(evidence, 'failure-url.txt'), activePage.url()).catch(() => {})
      await activePage.screenshot({ path: join(evidence, 'failure.png'), fullPage: true }).catch(() => {})
    }
  }
  finally {
    const cleanupErrors = [], cleanup = { containerId, browserPid, consolePid: consoleFixture?.pid, consoleHome: consoleFixture?.home, home, ports: [] }
    const attempt = async (resource, action) => { try { await action() } catch (error) { cleanupErrors.push({ resource, message: error.message }) } }
    await attempt('browser-client', () => browser?.close())
    await attempt('browser-server', async () => {
      if (!browserServer) return
      try { await browserServer.close() } catch (error) { await browserServer.kill(); throw error }
      assert.throws(() => process.kill(browserPid, 0), { code: 'ESRCH' }); cleanup.browserAbsent = true
    })
    await attempt('console', async () => {
      if (!consoleFixture) return
      await consoleFixture.stop()
      assert.throws(() => process.kill(consoleFixture.pid, 0), { code: 'ESRCH' })
      await assert.rejects(lstat(consoleFixture.home), { code: 'ENOENT' }); cleanup.consoleAbsent = true
    })
    await attempt('platform', () => close(platform)); await attempt('proxy', () => close(reservation))
    await attempt('database', async () => {
      await database?.close()
      if (containerId) { await assert.rejects(execute('docker', ['inspect', '--type', 'container', containerId], { timeout: 5000 }), error => /No such (object|container)/iu.test(error.stderr)); cleanup.containerAbsent = true }
    })
    for (const port of ports) await attempt(`port-${port}`, async () => { const closed = await closedPort(port); cleanup.ports.push({ port, closed }); assert.ok(closed) })
    await attempt('home', async () => { await rm(home, { recursive: true, force: true }); await assert.rejects(lstat(home), { code: 'ENOENT' }); cleanup.homeAbsent = true })
    if (cleanupErrors.length) failure = new AggregateError([...(failure ? [failure] : []), ...cleanupErrors.map(item => new Error(`${item.resource}: ${item.message}`))], 'Fixture cleanup failed')
    await writeFile(join(evidence, 'browser-verification.json'), JSON.stringify({ passed: !failure, checks, requests, errors, expectedNetworkErrors, requestFailures, screenshots, sourceHashes,
      candidateInventory, after, cleanup, cleanupErrors, limits: ['Browser plugin not available; repository Playwright workflow used', 'Explicit platform grants only; local host allow-list synchronization and actual hosted sessions remain open'] }, null, 2))
  }
  if (failure) throw failure
})
