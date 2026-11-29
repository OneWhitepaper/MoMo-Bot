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
import { enqueueFleetJob } from '../../apps/platform/src/fleet-jobs.ts'
import { createFixtureDatabase, createMailbox, createTestConfig } from '../../apps/platform/test/fixture.ts'
import { runFixturePlatformOperator } from '../../apps/platform/test/platform-operator-fixture.ts'
import { processError, startNpmFixtureProcess } from '../platform-release/npm-runtime-process.ts'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const apiBase = '/api/platform/v1'
const lookupPage = '/operations/fleet'
const detailPage = id => `${lookupPage}/jobs/${id}`
const jobsEndpoint = `${apiBase}/operations/fleet/jobs`
const endpoint = id => `${jobsEndpoint}/${id}`
const targetEndpoint = id => `${apiBase}/operations/fleet/targets/${id}`
const operationEndpoint = id => `${apiBase}/workspaces/${id}/operation`
const settingsPage = id => `/workspaces/${id}/settings`
const fleetPath = path => path.startsWith(`${apiBase}/operations/fleet/`) || path.startsWith(`${apiBase}/workspaces/`) && path.endsWith('/operation')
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
  assert.ok(isAbsolute(directory) && resolve(directory) === directory && directory.startsWith('/private/tmp/momo-fleet-console-') && directory.endsWith('/apps/console/.output'))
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
} else test('built Fleet pages register jobs, show tenant progress and clear after live operator revocation', { timeout: 240_000 }, async t => {
  const candidate = process.env.MOMO_VERIFY_FLEET_CONSOLE_CANDIDATE
  const expectedTree = process.env.MOMO_VERIFY_FLEET_CONSOLE_TREE
  assert.ok(candidate); assert.match(expectedTree ?? '', /^[a-f0-9]{64}$/u)
  const inventory = await inspectConsole(candidate); assert.equal(inventory.treeSha256, expectedTree)
  const evidence = await mkdtemp(join(tmpdir(), 'momo-fleet-jobs-evidence-'))
  const home = await mkdtemp(join(tmpdir(), 'momo-fleet-jobs-home-'))
  const identity = await lstat(home, { bigint: true }), owner = randomUUID(), ownerFile = join(home, '.fixture-owner')
  await writeFile(ownerFile, owner, { flag: 'wx', mode: 0o600 }); await mkdir(join(home, 'tmp'))
  const checks = [], requests = [], clientRequests = [], external = [], errors = [], ports = new Set(), cleanupErrors = [], screenshots = []
  let database, platform, disabledPlatform, reservation, child, browser, browserServer, browserProcess, browserReceipt, target, failure, activePage, observed, stage = 'startup', dataRemoved = false
  let containerId, result = {}, releaseHeld
  const button = (page, name) => page.getByRole('button', { name, exact: true })
  const visible = locator => locator.waitFor({ state: 'visible', timeout: 12_000 })
  const check = name => { checks.push(name); console.log(`PASS ${name}`) }
  const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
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
    database = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 }); containerId = database.containerId; ports.add(Number(new URL(database.databaseUrl).port))
    const { pool } = database, mailbox = createMailbox(), proxySecret = randomBytes(48).toString('base64url')
    const config = { ...createTestConfig(origin), databaseUrl: database.databaseUrl, trustedProxyPeers: ['127.0.0.1'], proxySecret }
    platform = createPlatformServer({ config, pool, sendMail: mailbox.sendMail, fleetDispatchEnabled: true })
    disabledPlatform = createPlatformServer({ config, pool, sendMail: mailbox.sendMail, startRuntimeJobs: () => {} })
    const disabledOrigin = await listen(disabledPlatform); ports.add(Number(new URL(disabledOrigin).port))
    platform.on('request', (req, res) => {
      if (!req.url || !fleetPath(req.url)) return
      res.once('finish', () => requests.push({ method: req.method, path: req.url, status: res.statusCode, hasAuthorization: req.headers.authorization !== undefined }))
    })
    const platformOrigin = await listen(platform); ports.add(Number(new URL(platformOrigin).port))
    const users = { operator: 'fleet-operator@example.test', owner: 'fleet-owner@example.test', other: 'fleet-other@example.test' }, userIds = {}
    for (const [role, email] of Object.entries(users)) {
      const id = userIds[role] = randomUUID()
      await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,true,clock_timestamp(),clock_timestamp())', [id, role, email])
    }
    const databaseFile = join(home, 'database-url'); await writeFile(databaseFile, database.databaseUrl, { mode: 0o600, flag: 'wx' })
    assert.equal((await runFixturePlatformOperator(home, databaseFile, 'grant', userIds.operator)).changed, true)
    const privateValues = [], seeded = []
    for (const [index, label] of ['甲方', '乙方'].entries()) {
      const organization = await createOrganization(pool, index === 0 ? userIds.owner : userIds.other, `主机任务${label}组织`)
      const workspaceId = randomUUID(), hostId = randomUUID(), generation = randomUUID(), credentialHash = digest(randomBytes(32))
      const requestId = randomUUID(), slug = `fleet-browser-${index}`
      await pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,$3,$4,'running')", [workspaceId, organization.id, `主机任务${label}工作区`, slug])
      await pool.query("INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash) VALUES($1,$2,$3,$4,'arm64',$5)",
        [hostId, generation, `主机任务${label}主机`, `fleet-browser-${index}.example.test`, credentialHash])
      await pool.query('INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)', [workspaceId, organization.id, hostId, slug])
      const job = await enqueueFleetJob(pool, userIds.operator, { requestId, hostId, action: 'suspend', expectedRevision: 1, workspaceIds: [workspaceId] })
      assert.equal(job.status, 'queued'); assert.equal(job.phase, 'queued'); assert.deepEqual(job.workspaceIds, [workspaceId])
      privateValues.push(requestId, generation, credentialHash)
      seeded.push({ job, workspaceId, hostId, organizationId: organization.id })
    }
    const [alpha, beta] = seeded
    const idleId = randomUUID()
    await pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,'待接入工作区','fleet-browser-idle','registered')", [idleId, alpha.organizationId])
    await pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES($1,$2,'member')", [beta.organizationId, userIds.owner])
    await pool.query("UPDATE momo_workspaces SET status='retained' WHERE id=$1", [beta.workspaceId])
    const jobState = async () => {
      const tables = ['momo_fleet_jobs', 'momo_fleet_job_targets', 'momo_fleet_outbox', 'momo_fleet_assignments', 'momo_workspaces', 'momo_fleet_hosts']
      const values = []
      for (const table of tables) values.push({ table, rows: (await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows })
      return digest(JSON.stringify(values))
    }
    const before = await jobState()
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
    browserServer = await chromium.launchServer({ headless: true, host: '127.0.0.1', port: 0, executablePath: process.env.OMB_VERIFY_BROWSER_CHROME || undefined,
      env: { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: join(home, 'tmp') } })
    browserProcess = browserServer.process(); assert.ok(browserProcess.pid)
    const browserEndpoint = new URL(browserServer.wsEndpoint()); assert.equal(browserEndpoint.hostname, '127.0.0.1'); ports.add(Number(browserEndpoint.port))
    browser = await chromium.connect(browserServer.wsEndpoint())
    async function signIn(role, path) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, colorScheme: 'light' })
      await context.route('**/*', route => {
        const url = new URL(route.request().url())
        if (url.origin === origin) return route.continue()
        external.push({ origin: url.origin, path: url.pathname }); return route.abort()
      })
      const page = await context.newPage(); activePage = page; page.setDefaultTimeout(12_000)
      page.on('pageerror', error => errors.push(error.message))
      page.on('request', request => {
        const url = new URL(request.url())
        if (!fleetPath(url.pathname)) return
        clientRequests.push({ method: request.method(), path: url.pathname, hasAuthorization: request.headers().authorization !== undefined, hasBody: request.postData() !== null })
      })
      page.on('console', entry => {
        if (!['error', 'warning'].includes(entry.type())) return
        if (/^Failed to load resource: the server responded with a status of (?:403|404|503) /u.test(entry.text())) return
        errors.push(entry.text())
      })
      await page.goto(origin + path); await page.waitForURL(url => url.pathname === '/login')
      await page.locator('#email').fill(users[role]); await button(page, '获取验证码').click()
      const otpInput = page.locator('#otp'); await visible(otpInput)
      const otp = mailbox.messages.filter(message => message.to === users[role]).at(-1)?.text.match(/\b\d{8}\b/u)?.[0]; assert.ok(otp)
      await otpInput.fill(otp); await button(page, '登录').click(); await page.waitForURL(origin + path)
      return page
    }
    stage = 'queued job lookup'
    const op = await signIn('operator', '/workspaces'), ownerPage = await signIn('owner', '/workspaces'); activePage = op
    assert.equal(await ownerPage.getByRole('link', { name: '主机任务', exact: true }).count(), 0)
    for (const base of [origin, platformOrigin]) assert.equal((await ownerPage.request.get(base + endpoint(alpha.job.id))).status(), 403)
    await op.getByRole('link', { name: '主机任务', exact: true }).click(); await op.waitForURL(origin + lookupPage)
    await visible(op.locator('.console-page').getByRole('heading', { name: '主机任务', exact: true }))
    await until(async () => await op.title() === '主机任务 · MoMo bot' ? true : undefined, 'Fleet lookup page title')
    const lookup = async id => {
      await op.getByLabel('任务 ID', { exact: true }).fill(id)
      await button(op, '查看任务').click(); await op.waitForURL(origin + detailPage(id))
    }
    await lookup(alpha.job.id)
    const detail = op.locator('.console-page')
    await visible(detail.getByRole('heading', { name: '主机任务详情', exact: true }))
    await until(async () => await op.title() === '主机任务详情 · MoMo bot' ? true : undefined, 'Fleet job detail title')
    await visible(detail.getByText('等待执行', { exact: true }).first())
    for (const id of [alpha.job.id, alpha.hostId, alpha.workspaceId]) await visible(detail.getByText(id, { exact: true }).first())
    for (const label of ['任务 ID', '主机 ID', '目标工作区']) await visible(detail.getByText(label, { exact: true }).first())
    assert.doesNotMatch(await detail.innerText(), /NuxtError|Vite Error|Internal Server Error/u)
    for (const value of privateValues) assert.equal((await op.content()).includes(value), false)
    const readJob = async (base, id) => {
      const response = await op.request.get(base + endpoint(id)); assert.equal(response.status(), 200)
      const body = await response.json(); assert.deepEqual(Object.keys(body), ['job'])
      return body.job
    }
    for (const base of [origin, platformOrigin]) assert.deepEqual(await readJob(base, alpha.job.id), alpha.job)
    const waitForRefresh = op.waitForResponse(response => response.url() === origin + endpoint(alpha.job.id) && response.request().method() === 'GET')
    await button(op, '刷新任务').click(); assert.equal((await waitForRefresh).status(), 200)
    await visible(detail.getByText('等待执行', { exact: true }).first())
    const callsBeforeWait = clientRequests.length; await delay(1200); assert.equal(clientRequests.length, callsBeforeWait)
    assert.equal(await op.getByRole('button', { name: /^(?:执行任务|暂停工作区|恢复工作区|删除工作区|升级|重试任务)$/u }).count(), 0)
    check('sidebar lookup reaches normally queued job; public ids/status, explicit refresh, operator-only GET summary and no private fields')

    stage = 'route switching'
    const release = Promise.withResolvers(); releaseHeld = release.resolve
    let held = false
    const hold = async route => {
      const response = await route.fetch({ maxRetries: 0 }); held = true; await release.promise
      await route.fulfill({ response }).catch(() => {}); await response.dispose()
    }
    await op.route(origin + endpoint(alpha.job.id), hold)
    await button(op, '刷新任务').click(); await until(async () => held ? true : undefined, 'held first-job response')
    await op.getByRole('link', { name: '返回任务查询', exact: true }).click(); await op.waitForURL(origin + lookupPage)
    await lookup(beta.job.id); await visible(detail.getByText(beta.job.id, { exact: true }).first())
    release.resolve(); await op.unroute(origin + endpoint(alpha.job.id), hold)
    await visible(detail.getByText('等待执行', { exact: true }).first())
    assert.equal((await detail.innerText()).includes(alpha.job.id), false)
    assert.equal((await detail.innerText()).includes(alpha.hostId), false)
    assert.deepEqual(await readJob(origin, beta.job.id), beta.job)
    check('late first-job response does not replace the separately queued second job after route switching')

    stage = 'missing job'
    await op.getByRole('link', { name: '返回任务查询', exact: true }).click(); await op.waitForURL(origin + lookupPage)
    const missing = randomUUID(); await lookup(missing)
    await visible(detail.getByText('任务不存在', { exact: true }))
    assert.equal((await detail.innerText()).includes(beta.job.id), false)
    assert.equal((await op.request.get(origin + endpoint(missing))).status(), 404)
    await button(op, '刷新任务').click(); await visible(detail.getByText('任务不存在', { exact: true }))
    await op.getByRole('link', { name: '返回任务查询', exact: true }).click(); await op.waitForURL(origin + lookupPage)
    await lookup(alpha.job.id); await visible(detail.getByText(alpha.job.id, { exact: true }).first())
    check('missing id has a distinct 404 state with no stale job data and can return to a real queued job')

    stage = 'responsive'
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      await op.setViewportSize({ width, height: width === 390 ? 844 : 1000 }); await op.emulateMedia({ colorScheme })
      await detail.scrollIntoViewIfNeeded(); assert.equal(await op.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await visible(detail.getByText('等待执行', { exact: true }).first())
      const path = join(evidence, `fleet-job-${width}-${colorScheme}.png`); await op.screenshot({ path, fullPage: false }); screenshots.push(path)
    }
    assert.equal(await button(op, '刷新任务').evaluate(element => { element.focus(); return document.activeElement === element }), true)
    await op.setViewportSize({ width: 1440, height: 1000 }); await op.emulateMedia({ colorScheme: 'light' })
    assert.deepEqual(external, []); assert.deepEqual(errors, [])
    check('1440 and 390 widths in light/dark retain queued status and keyboard access without page overflow or browser errors')

    assert.equal(await jobState(), before)

    stage = 'role boundaries and default-off target'
    const registration = op.getByRole('region', { name: '工作区主机操作' })
    const openRegistration = async () => {
      await op.getByRole('link', { name: '返回任务查询', exact: true }).click()
      await op.waitForURL(origin + lookupPage)
      await visible(registration.getByRole('heading', { name: '工作区主机操作' }))
    }
    const findWorkspace = async id => {
      await registration.getByLabel('工作区 ID', { exact: true }).fill(id)
      await button(registration, '查找工作区').click()
    }
    const alphaTarget = origin + targetEndpoint(alpha.workspaceId)
    const disabledLookup = async route => {
      const response = await op.request.get(disabledOrigin + targetEndpoint(alpha.workspaceId))
      assert.equal(response.status(), 404)
      await route.fulfill({ response })
    }
    for (const base of [origin, platformOrigin]) {
      assert.equal((await ownerPage.request.get(base + targetEndpoint(alpha.workspaceId))).status(), 403)
      assert.equal((await ownerPage.request.post(base + jobsEndpoint, { headers: { origin }, data: {
        requestId: randomUUID(), hostId: alpha.hostId, workspaceIds: [alpha.workspaceId], action: 'suspend', expectedRevision: 1,
      } })).status(), 403)
    }
    assert.equal((await ownerPage.request.get(origin + lookupPage)).status(), 403)
    assert.equal(await ownerPage.getByRole('region', { name: '工作区主机操作' }).count(), 0)
    await openRegistration()
    await op.route(alphaTarget, disabledLookup)
    await findWorkspace(alpha.workspaceId)
    await visible(registration.getByText('找不到可操作的工作区', { exact: true }))
    assert.equal(await registration.getByRole('button', { name: /^(?:暂停工作区…|恢复工作区…|保留工作区数据…|彻底删除工作区…|重试原请求)$/u }).count(), 0)
    await op.unroute(alphaTarget, disabledLookup)
    check('owner cannot open, look up, or register Fleet actions; default-off platform 404 exposes no mutating controls')

    stage = 'purge confirmation'
    await findWorkspace(beta.workspaceId)
    await visible(registration.getByText('主机任务乙方工作区', { exact: true }))
    await visible(registration.getByText('主机任务乙方组织', { exact: true }))
    await visible(registration.getByText('主机任务乙方主机', { exact: true }))
    await visible(registration.getByText('数据已保留', { exact: true }))
    const purge = button(registration, '彻底删除工作区…')
    await purge.click()
    const dialog = op.getByRole('dialog', { name: '彻底删除工作区', exact: true })
    const confirm = button(dialog, '确认登记')
    await visible(dialog)
    await until(async () => await button(dialog, '取消').evaluate(element => document.activeElement === element) ? true : undefined, 'purge safe cancel focus')
    assert.equal(await confirm.isDisabled(), true)
    const workspaceName = dialog.getByLabel('输入完整工作区名称', { exact: false })
    await workspaceName.fill('主机任务乙方工作区 ')
    assert.equal(await confirm.isDisabled(), true)
    await workspaceName.fill('主机任务乙方工作区')
    assert.equal(await confirm.isEnabled(), true)
    await op.setViewportSize({ width: 390, height: 844 }); await op.emulateMedia({ colorScheme: 'dark' })
    assert.equal(await op.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    const purgeImage = join(evidence, 'fleet-purge-390-dark.png'); await op.screenshot({ path: purgeImage, animations: 'disabled' }); screenshots.push(purgeImage)
    await op.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await purge.evaluate(element => document.activeElement === element), true)
    assert.equal(await jobState(), before)
    await op.setViewportSize({ width: 1440, height: 1000 }); await op.emulateMedia({ colorScheme: 'light' })
    check('purge names its target and consequence, focuses Cancel, and only enables confirmation for an exact name')

    stage = 'lost committed registration response and exact retry after host revocation'
    const writes = []
    const loseFirstAck = async route => {
      assert.equal(route.request().method(), 'POST')
      const body = route.request().postData()
      assert.ok(body)
      const response = await route.fetch({ maxRetries: 0 })
      assert.equal(response.status(), 202)
      const { job } = await response.json()
      writes.push({ body, job })
      if (writes.length === 1) {
        await route.fulfill({ status: 503, json: { error: { code: 'fixture_ack_lost' } } })
      } else await route.fulfill({ response })
    }
    await op.route(origin + jobsEndpoint, loseFirstAck)
    await findWorkspace(alpha.workspaceId)
    await visible(registration.getByText('主机任务甲方工作区', { exact: true }))
    await visible(registration.getByText('运行中', { exact: true }))
    await button(registration, '暂停工作区…').click()
    const suspendDialog = op.getByRole('dialog', { name: '暂停工作区', exact: true })
    await visible(suspendDialog)
    assert.equal(writes.length, 0)
    await button(suspendDialog, '确认登记').click()
    await visible(registration.getByText('登记结果尚未确认。重试会核对同一次登记。', { exact: true }))
    assert.equal(await registration.getByRole('link', { name: '查看任务详情' }).count(), 0)
    assert.equal(writes.length, 1)
    const submittedInput = JSON.parse(writes[0].body)
    assert.match(submittedInput.requestId, /^[a-f0-9-]{36}$/u)
    assert.deepEqual(submittedInput, { requestId: submittedInput.requestId, hostId: alpha.hostId, workspaceIds: [alpha.workspaceId], action: 'suspend', expectedRevision: 1 })
    await pool.query('UPDATE momo_fleet_hosts SET revoked_at=clock_timestamp() WHERE id=$1', [alpha.hostId])
    assert.equal((await op.request.get(origin + targetEndpoint(alpha.workspaceId))).status(), 404)
    assert.equal((await op.reload()).status(), 200)
    await visible(registration.getByText('找不到可操作的工作区', { exact: true }))
    await visible(registration.getByText('登记结果尚未确认。重试会核对同一次登记。', { exact: true }))
    assert.equal(await registration.getByRole('button', { name: /^(?:暂停工作区…|恢复工作区…|保留工作区数据…|彻底删除工作区…)$/u }).count(), 0)
    assert.equal(writes.length, 1)
    await button(registration, '重试原请求').click()
    await visible(registration.getByText('已取得登记记录：等待执行。', { exact: true }))
    assert.equal(writes.length, 2)
    assert.deepEqual(writes[1], writes[0])
    await op.unroute(origin + jobsEndpoint, loseFirstAck)
    const { rows: registered } = await pool.query(`SELECT j.id,j.status,j.action,j.host_id,j.input_payload,w.status AS workspace_status,
      (SELECT count(*)::int FROM momo_fleet_outbox WHERE job_id=j.id) AS outbox_count,
      (SELECT array_agg(workspace_id ORDER BY position) FROM momo_fleet_job_targets WHERE job_id=j.id) AS targets
      FROM momo_fleet_jobs j JOIN momo_workspaces w ON w.id=$3 WHERE j.actor_user_id=$1 AND j.request_id=$2`, [userIds.operator, submittedInput.requestId, alpha.workspaceId])
    const jobId = writes[0].job.id
    assert.deepEqual(registered, [{ id: jobId, status: 'queued', action: 'suspend', host_id: alpha.hostId, input_payload: submittedInput,
      workspace_status: 'running', outbox_count: 1, targets: [alpha.workspaceId] }])
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM momo_fleet_jobs')).rows[0].count, seeded.length + 1)
    const receiptImage = join(evidence, 'fleet-registration-1440-light.png'); await op.screenshot({ path: receiptImage }); screenshots.push(receiptImage)
    await pool.query('UPDATE momo_fleet_hosts SET revoked_at=NULL WHERE id=$1', [alpha.hostId])
    await registration.getByRole('link', { name: '查看任务详情', exact: true }).click()
    await op.waitForURL(origin + detailPage(jobId))
    await visible(detail.getByText('等待执行', { exact: true }).first())
    await visible(detail.getByText(jobId, { exact: true }).first())
    const afterRegistration = await jobState()
    check('committed registration with a lost response replays the exact body after reload and real host revocation; target 404 hides new actions and database contains one queued job and outbox')

    stage = 'tenant progress and cross-tenant denial'
    activePage = ownerPage
    const progress = ownerPage.getByRole('region', { name: '工作区操作进度' })
    const selectOrganization = async name => {
      await ownerPage.getByRole('combobox', { name: '当前组织' }).click()
      await ownerPage.getByRole('option', { name, exact: true }).click()
    }
    const openSettings = async (name, id) => {
      await ownerPage.getByRole('link', { name: `${name}的运行设置`, exact: true }).click()
      await ownerPage.waitForURL(origin + settingsPage(id))
    }
    const homeSettings = async () => {
      await ownerPage.getByRole('link', { name: '返回工作区', exact: true }).click()
      await ownerPage.waitForURL(origin + '/workspaces')
    }
    await selectOrganization('主机任务甲方组织')
    await visible(ownerPage.getByRole('row', { name: /主机任务甲方工作区/u }).getByText('运行中', { exact: true }))
    await openSettings('主机任务甲方工作区', alpha.workspaceId)
    await visible(ownerPage.getByRole('heading', { level: 1, name: '工作区设置', exact: true }))
    assert.match(await ownerPage.title(), /^工作区设置/u)
    await visible(progress.getByText('暂停工作区', { exact: true }))
    await visible(progress.getByText('等待执行', { exact: true }))
    await visible(progress.getByText('已登记，等待主机接收', { exact: true }))
    assert.doesNotMatch(await ownerPage.locator('.console-page').innerText(), /NuxtError|Vite Error|Internal Server Error/u)
    assert.equal(await progress.getByRole('link').count(), 0)
    assert.deepEqual(await progress.getByRole('button').allTextContents(), ['刷新进度'])
    for (const id of [jobId, alpha.job.id, alpha.hostId, beta.job.id, beta.hostId, beta.workspaceId, ...privateValues]) {
      assert.equal((await ownerPage.content()).includes(id), false)
    }
    const expectedOperation = { scope: 'workspace', action: 'suspend', status: 'queued', phase: 'queued', errorCode: null, updatedAt: alpha.job.updatedAt }
    for (const base of [origin, platformOrigin]) {
      const own = await ownerPage.request.get(base + operationEndpoint(alpha.workspaceId))
      assert.equal(own.status(), 200); assert.match(own.headers()['cache-control'], /no-store/u)
      assert.deepEqual(await own.json(), { operation: expectedOperation })
      assert.equal((await ownerPage.request.get(base + operationEndpoint(beta.workspaceId))).status(), 404)
      assert.equal((await op.request.get(base + operationEndpoint(alpha.workspaceId))).status(), 404)
    }
    for (const [width, colorScheme] of [[1440, 'light'], [1440, 'dark'], [390, 'light'], [390, 'dark']]) {
      await ownerPage.setViewportSize({ width, height: width === 390 ? 844 : 1000 }); await ownerPage.emulateMedia({ colorScheme })
      await progress.scrollIntoViewIfNeeded(); assert.equal(await ownerPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      await visible(progress.getByText('等待执行', { exact: true }))
      const path = join(evidence, `workspace-operation-${width}-${colorScheme}.png`)
      await ownerPage.screenshot({ path, animations: 'disabled' }); screenshots.push(path)
    }
    await ownerPage.setViewportSize({ width: 1440, height: 1000 }); await ownerPage.emulateMedia({ colorScheme: 'light' })
    check('organization owner sees queued workspace progress separately from lifecycle; operator and other-workspace API reads return 404 without exposing private fields')

    stage = 'tenant progress scope changes'
    const holdProgress = async switchScope => {
      const path = origin + operationEndpoint(alpha.workspaceId)
      const fetched = deferred(), releaseProgress = deferred(), settled = deferred()
      let started = false
      releaseHeld = releaseProgress.resolve
      const handler = async route => {
        started = true
        try {
          const response = await route.fetch({ maxRetries: 0 })
          fetched.resolve(response.status())
          await releaseProgress.promise
          await route.fulfill({ response }).catch(() => {})
          await response.dispose()
        } finally { settled.resolve() }
      }
      await ownerPage.route(path, handler)
      try {
        await button(progress, '刷新进度').click()
        const heldResponse = await Promise.race([fetched.promise, delay(12_000, undefined, { ref: false })])
        assert.equal(heldResponse, 200)
        await switchScope()
      } finally {
        releaseProgress.resolve()
        if (started) await settled.promise
        await ownerPage.unroute(path, handler)
      }
    }
    await holdProgress(async () => {
      await homeSettings()
      await openSettings('待接入工作区', idleId)
      await visible(progress.getByText('还没有操作记录。', { exact: true }))
    })
    await visible(progress.getByText('还没有操作记录。', { exact: true }))
    assert.equal(await progress.getByText('等待执行', { exact: true }).count(), 0)
    await homeSettings()
    await openSettings('主机任务甲方工作区', alpha.workspaceId)
    await visible(progress.getByText('等待执行', { exact: true }))
    const inaccessible = ownerPage.getByText('工作区不存在或不可访问', { exact: true })
    await holdProgress(async () => {
      await selectOrganization('主机任务乙方组织')
      await visible(inaccessible)
      assert.equal(await progress.count(), 0)
    })
    assert.equal(await progress.count(), 0)
    const crossTenant = await ownerPage.goto(origin + settingsPage(beta.workspaceId))
    assert.equal(crossTenant.status(), 404)
    await visible(inaccessible)
    assert.equal(await progress.count(), 0)
    assert.equal((await ownerPage.locator('.console-page').innerText()).includes('主机任务乙方工作区'), false)
    assert.equal(await jobState(), afterRegistration)
    check('held tenant progress cannot render after a workspace or organization switch; unrelated workspace settings and progress are denied')

    stage = 'tenant active, batch and terminal progress'
    await homeSettings()
    await selectOrganization('主机任务甲方组织')
    await openSettings('主机任务甲方工作区', alpha.workspaceId)
    await visible(progress.getByText('等待执行', { exact: true }))
    const updateJob = (id, status, phase, errorCode = null) => pool.query(`UPDATE momo_fleet_jobs
      SET status=$2,phase=$3,error_code=$4,updated_at=clock_timestamp() WHERE id=$1`, [id, status, phase, errorCode])
    await updateJob(jobId, 'running', 'claimed')
    await button(progress, '刷新进度').click()
    await visible(progress.getByText('等待主机报告', { exact: true }))
    await updateJob(jobId, 'recovering', 'host_confirmed')
    await button(progress, '刷新进度').click()
    await visible(progress.getByText('等待平台确认', { exact: true }))
    await visible(progress.getByText('已收到主机的执行结果。工作区的最终状态尚未确认。', { exact: true }))
    assert.equal((await pool.query('SELECT status FROM momo_workspaces WHERE id=$1', [alpha.workspaceId])).rows[0].status, 'running')
    await updateJob(jobId, 'cancelled', 'dispatch_refused', 'operator_required')
    await button(progress, '刷新进度').click()
    await visible(progress.getByText('等待执行', { exact: true }))

    const peerId = randomUUID()
    await pool.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,'批次另一方工作区','fleet-browser-peer','running')", [peerId, beta.organizationId])
    await pool.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,'fleet-browser-peer')", [peerId, beta.organizationId, alpha.hostId])
    const batch = await enqueueFleetJob(pool, userIds.operator, { requestId: randomUUID(), hostId: alpha.hostId, expectedRevision: 1,
      action: 'upgrade', workspaceIds: [alpha.workspaceId, peerId], release: { version: '1.2.3', sourceCommit: 'a'.repeat(40), buildId: 'fleet-browser-fixture',
        architecture: 'arm64', url: 'https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz',
        sha256: 'b'.repeat(64), bytes: 10, dataSchema: 1, readableSchemas: [1] } })
    await pool.query(`UPDATE momo_fleet_jobs SET status='running',phase='host_in_progress',current_workspace_id=$2,error_code='health_failed',
      updated_at=clock_timestamp() WHERE id=$1`, [batch.id, peerId])
    await button(progress, '刷新进度').click()
    await visible(progress.getByText('升级工作区', { exact: true }))
    await visible(progress.getByText('执行中', { exact: true }))
    await visible(progress.getByText('这是批量操作的整体进度。', { exact: true }))
    assert.equal(await progress.getByText('最近记录的阶段', { exact: true }).count(), 0)
    const batchText = await progress.innerText()
    for (const hidden of [batch.id, peerId, alpha.hostId, '批次另一方工作区', 'health_failed', '主机已报告进展']) assert.equal(batchText.includes(hidden), false)
    const batchImage = join(evidence, 'workspace-operation-batch-1440-light.png')
    await ownerPage.screenshot({ path: batchImage, animations: 'disabled' }); screenshots.push(batchImage)
    await updateJob(batch.id, 'succeeded', 'complete')
    await updateJob(alpha.job.id, 'cancelled', 'dispatch_refused', 'operator_required')
    await button(progress, '刷新进度').click()
    await visible(progress.getByText('已完成', { exact: true }))
    await visible(progress.getByText('这是批量操作的整体进度。', { exact: true }))
    await homeSettings()
    await visible(ownerPage.getByRole('row', { name: /主机任务甲方工作区/u }).getByText('运行中', { exact: true }))
    const beforeOperatorRevocation = await jobState()
    check('explicit tenant refresh shows the active job, distinguishes host receipt from completion, then shows queued and terminal progress; a batch hides peer details and leaves lifecycle running')

    stage = 'operator revocation during registration'
    activePage = op
    await openRegistration()
    await findWorkspace(alpha.workspaceId)
    await button(registration, '暂停工作区…').click()
    const releaseWrite = deferred(), writeSeen = deferred(), writeSettled = deferred()
    releaseHeld = releaseWrite.resolve
    const heldWrite = async route => {
      writeSeen.resolve()
      await releaseWrite.promise
      try { await route.fulfill({ status: 202, json: { job: { ...writes[0].job, id: randomUUID() } } }) }
      catch {} finally { writeSettled.resolve() }
    }
    await op.route(origin + jobsEndpoint, heldWrite)
    await button(suspendDialog, '确认登记').click()
    await writeSeen.promise
    await visible(registration.getByText('正在登记…', { exact: true }))
    const tab = await op.context().newPage()
    await tab.goto(origin + detailPage(alpha.job.id))
    await visible(tab.getByText(alpha.job.id, { exact: true }).first())
    assert.equal((await runFixturePlatformOperator(home, databaseFile, 'revoke', userIds.operator)).changed, true)
    await button(tab, '刷新任务').click()
    await visible(tab.getByText('运营权限不可用，请重新登录或联系平台管理员。', { exact: true }))
    for (const id of [alpha.job.id, alpha.hostId, alpha.workspaceId]) assert.equal((await tab.locator('.console-page').innerText()).includes(id), false)
    for (const base of [origin, platformOrigin]) assert.equal((await tab.request.get(base + endpoint(alpha.job.id))).status(), 403)
    assert.equal((await tab.request.get(origin + detailPage(alpha.job.id))).status(), 403)
    await tab.close()
    await op.getByRole('link', { name: '工作区', exact: true }).click()
    await op.waitForURL(origin + '/workspaces')
    assert.equal(await op.getByRole('link', { name: '主机任务', exact: true }).count(), 0)
    assert.equal(await registration.count(), 0)
    releaseWrite.resolve()
    await writeSettled.promise
    await op.unroute(origin + jobsEndpoint, heldWrite)
    assert.equal(await op.getByRole('link', { name: '查看任务详情', exact: true }).count(), 0)
    assert.equal(await op.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('momo:fleet-registration:'))), false)
    assert.equal(await jobState(), beforeOperatorRevocation)
    assert.ok(requests.length > 0 && requests.every(row => ['GET', 'POST'].includes(row.method) && row.hasAuthorization === false))
    assert.ok(clientRequests.length > 0 && clientRequests.every(row => row.hasAuthorization === false && (row.method === 'POST' ? row.path === jobsEndpoint && row.hasBody : row.method === 'GET' && !row.hasBody)))
    assert.deepEqual(external, []); assert.deepEqual(errors, [])
    check('operator revocation clears job ids, in-flight registration and persisted retry; the late reply cannot reach the next page')
    result = { origin, platformOrigin, containerId, checks, requests, clientRequests, screenshots, browserErrors: errors, externalRequests: external,
      browserAvailability: 'Browser plugin not available; repository-style Playwright Chromium fixture', seededJobs: seeded,
      stateBeforeSha256: before, stateAfterSha256: await jobState(), registration: { jobId, exactRetry: true, acceptedJobs: registered.length },
      limitations: ['Queued jobs registered only in disposable PostgreSQL; active and terminal progress states are seeded database records; no host claim, dispatch or lifecycle mutation', 'Synthetic accounts and local mail sink; real operator CLI grant/revoke', 'Only local Chromium and production Nitro; not production proxy qualification', '1200 ms no-poll observation is bounded and not a long-duration timer qualification'] }
  } catch (error) {
    failure = error
    if (activePage) {
      observed = { url: activePage.url(), title: await activePage.title().catch(() => null), body: await activePage.locator('body').innerText({ timeout: 1000 }).catch(() => null) }
      await activePage.screenshot({ path: join(evidence, 'failure.png'), fullPage: false }).catch(() => {})
    }
  }
  releaseHeld?.()
  try { await browser?.close() } catch (error) { cleanupErrors.push(processError(error)) }
  if (browserServer) {
    try { await browserServer.close() }
    catch (error) { cleanupErrors.push(processError(error)); try { await browserServer.kill() } catch (killError) { cleanupErrors.push(processError(killError)) } }
    try {
      assert.ok(browserProcess.exitCode !== null || browserProcess.signalCode !== null)
      assert.throws(() => process.kill(browserProcess.pid, 0), { code: 'ESRCH' })
      browserReceipt = { pid: browserProcess.pid, code: browserProcess.exitCode, signal: browserProcess.signalCode, absent: true }
    } catch (error) { cleanupErrors.push(processError(error)) }
  }
  if (child) {
    try { await child.finish(10_000); child.checkCapture(); assert.ok(child.receipt.exitObserved && child.receipt.closed && !child.receipt.timedOut && !child.receipt.forcedPipeClose); assert.throws(() => process.kill(child.receipt.pid, 0), { code: 'ESRCH' }) }
    catch (error) { cleanupErrors.push(processError(error)) }
    await writeFile(join(evidence, 'nitro.log'), child.output(), { mode: 0o600 })
  }
  for (const server of [reservation, platform, disabledPlatform]) try { await close(server) } catch (error) { cleanupErrors.push(processError(error)) }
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
    candidate: { directory: candidate, treeSha256: inventory.treeSha256 }, nitro: child?.receipt ?? null, browser: browserReceipt ?? null, ports: inspectedPorts, cleanupErrors, checks,
    browserErrors: errors, externalRequests: external, requests, clientRequests, observed, failure: failure ? processError(failure) : null }
  await writeFile(join(evidence, 'report.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  t.diagnostic(JSON.stringify({ evidence, status: report.status, stage, checks: checks.length, dataRemoved, cleanupErrors }))
  if (failure) throw failure
  assert.equal(report.status, 'passed')
})
