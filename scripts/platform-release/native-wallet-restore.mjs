import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { createConnection, createServer as reserveServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { verifyPricingFixtureBinary } from '../platform-gateway/management-fixture.mjs'
import { chat, fakeUpstream, markers, pricingModels } from '../platform-gateway/upstream.mjs'

const execute = promisify(execFile)
const secret = () => randomBytes(32).toString('base64url')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const apiPaths = new Set(['/api/setup', '/api/user/login', '/api/user/manage', '/api/option/', '/api/option/model_pricing', '/api/channel/'])
const timeout = 8_000
const expected = [
  { model: pricingModels.token, marker: 'fixture-price-normal', prompt: 11, completion: 7, quota: 32 },
  { model: pricingModels.token, marker: 'fixture-cache', prompt: 11, completion: 7, quota: 29 },
  { model: pricingModels.fixed, marker: 'fixture-price-fixed', prompt: 11, completion: 7, quota: 617 },
]
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' })
const sidecars = path => ['-wal', '-shm', '-journal'].map(suffix => path + suffix)

async function listen(server) {
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done) })
  return server.address().port
}

async function closeServer(server) {
  if (!server?.listening) return
  await new Promise((done, reject) => { server.close(error => error ? reject(error) : done()); server.closeAllConnections?.() })
}

async function portClosed(port) {
  const result = await new Promise(done => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const finish = value => { socket.destroy(); done(value) }
    socket.once('connect', () => finish('open'))
    socket.once('error', error => finish(error.code))
    socket.setTimeout(1000, () => finish('timeout'))
  })
  assert.equal(result, 'ECONNREFUSED', `Owned fixture port ${port} is not proven closed`)
}

async function gatewayPorts(pid) {
  let output
  try { output = (await execute('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { timeout: 3000 })).stdout }
  catch (error) { if (error.code !== 1 || error.stderr) throw error; return [] }
  const addresses = [...output.matchAll(/^n(.+)$/gmu)].map(match => match[1])
  assert.ok(addresses.every(value => /^127\.0\.0\.1:\d+$/u.test(value)), 'The fixture gateway must listen only on IPv4 loopback')
  return [...new Set(addresses.map(value => Number(value.split(':')[1])))]
}

async function ownsDatabase(pid, path) {
  const { stdout } = await execute('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-Fn', path], { timeout: 3000 })
  assert.ok(stdout.split('\n').includes(`p${pid}`))
}

function native(path, query, callback) {
  const db = new DatabaseSync(path, { readOnly: true })
  try { return callback(db.prepare(query)) } finally { db.close() }
}

function dbState(db, walletId, keyId) {
  const wallet = db.prepare('SELECT quota AS remaining, used_quota AS used, request_count AS requests FROM users WHERE id=?').get(walletId)
  const key = db.prepare('SELECT remain_quota AS remaining, used_quota AS used FROM tokens WHERE user_id=? AND id=?').get(walletId, keyId)
  assert.ok(wallet && key, 'Expected the exact wallet and key created by the fixture')
  const items = db.prepare(`SELECT request_id AS requestId, model_name AS model, quota, prompt_tokens AS prompt, completion_tokens AS completion, token_id AS keyId
    FROM logs WHERE user_id=? AND type=2 ORDER BY id`).all(walletId).map(row => ({ ...row }))
  return { wallet: { ...wallet }, key: { ...key }, items }
}

function readState(path, walletId, keyId) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('BEGIN')
    return dbState(db, walletId, keyId)
  } finally { db.close() }
}

function noPaymentConfigured(path) {
  const options = native(path, 'SELECT key, value FROM options ORDER BY key', statement => statement.all())
  const payment = /(?:payment|topup|top_up|epay|stripe|creem|waffo|payaddress|paysecret|payauth|paymethods|^pid$|^key$)/iu
  const configured = options.filter(({ key, value }) => payment.test(key) && !['', '0', 'false', '[]', '{}', 'null'].includes(value.trim().toLowerCase()))
  assert.equal(configured.length, 0, 'No persisted payment configuration is allowed')
}

async function launch(binary, home, database, credentials, processes) {
  const reservation = reserveServer(), managementPort = await listen(reservation)
  await closeServer(reservation)
  const child = spawn(binary, ['-log-dir', join(home, 'logs')], {
    cwd: home,
    env: { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', HOST: '127.0.0.1', PORT: '0', GIN_MODE: 'release', DEFAULT_LANGUAGE: 'en',
      SESSION_SECRET: credentials.session, CRYPTO_SECRET: credentials.crypto, SQLITE_PATH: database,
      BATCH_UPDATE_ENABLED: 'false', MEMORY_CACHE_ENABLED: 'false', DATA_EXPORT_ENABLED: 'false', SHUTDOWN_TIMEOUT_SECONDS: '2',
      MOMO_MANAGEMENT_LISTEN: `127.0.0.1:${managementPort}`, MOMO_MANAGEMENT_SERVICE_ID: 'wallet-restore-fixture',
      MOMO_MANAGEMENT_CREDENTIAL: credentials.management, MOMO_MANAGEMENT_DELIVERY_KEY: credentials.delivery,
      MOMO_MANAGEMENT_SCOPES: 'accounts:write,accounts:read,keys:write,keys:read,operations:read,keys:deliver,usage:read' },
    stdio: ['ignore', 'ignore', 'ignore'],
  })
  const receipt = { pid: child.pid, ports: [managementPort], exit: null }
  let spawnError, observed
  child.once('error', error => { spawnError = error })
  const exited = new Promise(done => child.once('close', (code, signal) => { observed = { code, signal }; done(observed) }))
  let closing
  const stop = () => {
    closing ??= (async () => {
      let forced = false
      if (!observed && child.pid) child.kill('SIGTERM')
      let status = await Promise.race([exited, delay(5000, null, { ref: false })])
      if (!status && child.pid) { forced = true; child.kill('SIGKILL'); status = await Promise.race([exited, delay(2000, null, { ref: false })]) }
      assert.ok(status, 'Owned gateway exit was not observed')
      if (child.pid) assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
      await Promise.all(receipt.ports.map(portClosed))
      receipt.exit = { ...status, forced, processAbsent: child.pid ? true : null, portsClosed: true }
      return receipt.exit
    })()
    return closing
  }
  processes.push({ receipt, stop })
  const deadline = Date.now() + 25_000
  let relayPort
  while (relayPort === undefined) {
    if (spawnError || observed || !child.pid) throw new Error('Pinned gateway failed to start')
    assert.ok(Date.now() < deadline, 'Pinned gateway did not expose its two owned loopback listeners')
    const ports = await gatewayPorts(child.pid)
    if (ports.includes(managementPort) && ports.length === 2) relayPort = ports.find(port => port !== managementPort)
    else await delay(75)
  }
  receipt.ports.push(relayPort)
  return { pid: child.pid, stop, relayPort, managementOrigin: `http://127.0.0.1:${managementPort}` }
}

async function relayFence(gateway, remaining, servers) {
  let forwarded = 0
  const server = createServer(async (request, response) => {
    try {
      const origin = `http://127.0.0.1:${gateway.relayPort}`
      const target = new URL(request.url, origin), path = target.pathname
      if (target.origin !== origin || (!apiPaths.has(path) && path !== chat) || (path === chat && request.method !== 'POST')) { response.writeHead(404).end(); return }
      const parts = []
      let size = 0
      for await (const part of request) { size += part.length; assert.ok(size <= 65_536); parts.push(part) }
      if (path === chat) {
        if (forwarded >= remaining) { response.writeHead(404).end(); return }
        forwarded++
      }
      const body = Buffer.concat(parts)
      const result = await fetch(target, { method: request.method, redirect: 'error', signal: AbortSignal.timeout(timeout),
        headers: { 'Content-Type': 'application/json', ...(request.headers.authorization ? { Authorization: request.headers.authorization } : {}) },
        ...(request.method === 'GET' || body.length === 0 ? {} : { body }) })
      const id = result.headers.get('x-oneapi-request-id')
      response.writeHead(result.status, { 'Content-Type': 'application/json', ...(id ? { 'X-Oneapi-Request-Id': id } : {}) }).end(Buffer.from(await result.arrayBuffer()))
    } catch { response.writeHead(502).end() }
  })
  servers.push(server)
  const port = await listen(server)
  return { origin: `http://127.0.0.1:${port}`, port, close: () => closeServer(server), forwarded: () => forwarded }
}

async function request(origin, path, { method = 'GET', ticket, body, status = 200, noBody = false } = {}) {
  const response = await fetch(origin + path, { method, redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { 'Content-Type': 'application/json', ...(ticket ? { Authorization: `Bearer ${ticket}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  assert.equal(response.status, status, `Fixture ${method} ${path.split('?')[0]} status`)
  if (noBody) await response.body?.cancel()
  return { result: status === 204 || noBody ? null : await response.json(), requestId: response.headers.get('x-oneapi-request-id') }
}

async function seedNativeAdmin(origin, admin, upstream) {
  const { result: unused } = await request(origin, '/api/setup')
  assert.deepEqual(unused.data, { status: false, root_init: false, database_type: 'sqlite' })
  const { result: setup } = await request(origin, '/api/setup', { method: 'POST', body: { username: 'fixtureadmin', password: admin, confirmPassword: admin, SelfUseModeEnabled: false, DemoSiteEnabled: false } })
  assert.equal(setup.success, true)
  const { result: login } = await request(origin, '/api/user/login', { method: 'POST', body: { username: 'fixtureadmin', password: admin } })
  assert.equal(login.success, true)
  assert.ok(typeof login?.data?.access_token === 'string' && login.data.access_token.length > 20)
  const ticket = login.data.access_token
  const api = async (path, method, body) => {
    const { result } = await request(origin, path, { ticket, method, body })
    assert.equal(result.success, true, `Could not configure synthetic fixture: ${path.split('?')[0]}`)
    return result.data
  }
  for (const [key, value] of [['channel_affinity_setting.enabled', false], ['TaskPluginEnabled', false], ['GroupRatio', '{"default":1}'], ['QuotaPerUnit', '500000']]) await api('/api/option/', 'PUT', { key, value })
  for (const [model, expression] of [[pricingModels.token, 'tier("base", p * 2 + c * 6 + cr * 0.25)'], [pricingModels.fixed, 'tier("request", fixed(0.00123456))']]) {
    const path = `/api/option/model_pricing?model=${encodeURIComponent(model)}`
    const current = (await api(path)).entries.find(entry => entry.model_name === model)
    assert.ok(current?.version)
    const pricing = { 'billing_setting.billing_mode': 'tiered_expr', 'billing_setting.billing_expr': expression }
    await api('/api/option/model_pricing', 'PATCH', { changes: [{ model_name: model, expected_version: current.version, pricing }] })
    const readback = (await api(path)).entries.find(entry => entry.model_name === model)?.configured
    assert.equal(readback?.['billing_setting.billing_expr'], expression)
    const channel = await api('/api/channel/', 'POST', { mode: 'single', channel: { name: `wallet-restore-${model}`, type: 1, key: upstream.key,
      models: model, group: 'default', status: 1, base_url: upstream.url } })
    assert.ok(Number.isSafeInteger(channel?.id) && channel.id > 0)
  }
  return api
}

async function checkApiState(management, account, walletId, state) {
  const wallet = await management(`/accounts/${account}`)
  assert.equal(wallet.wallet_id, String(walletId))
  assert.equal(wallet.external_account_id, account)
  assert.equal(wallet.quota, String(state.wallet.remaining))
  assert.equal(wallet.used_quota, String(state.wallet.used))
  const { items } = await management(`/accounts/${account}/usage?limit=100`)
  const sorted = rows => rows.toSorted((a, b) => a.requestId.localeCompare(b.requestId))
  assert.deepEqual(sorted(items.map(row => ({ requestId: row.request_id, model: row.model, quota: row.quota, prompt: row.prompt_tokens, completion: row.completion_tokens }))),
    sorted(state.items.map(({ keyId: _keyId, quota, ...row }) => ({ ...row, quota: String(quota) }))))
}

async function modelCall(fence, upstream, token, item) {
  const calls = upstream.attempts
  const { result, requestId } = await request(fence.origin, chat, { method: 'POST', ticket: token,
    body: { model: item.model, messages: [{ role: 'user', content: item.marker }], max_tokens: 32 } })
  assert.match(requestId, /^[A-Za-z0-9_-]{1,64}$/u)
  assert.equal(result.choices[0].message.content, markers.reply)
  assert.equal(result.usage.prompt_tokens, item.prompt)
  assert.equal(result.usage.completion_tokens, item.completion)
  assert.equal(upstream.attempts, calls + 1)
  assert.deepEqual(upstream.calls.slice(calls).map(row => [row.path, row.model, row.status, row.finished]), [[chat, item.model, 200, true]])
  return requestId
}

async function settled(path, walletId, keyId, items) {
  const sum = items.reduce((total, row) => total + row.quota, 0)
  const wanted = { wallet: { remaining: 1_000_000 - sum, used: sum, requests: items.length }, key: { remaining: 100_000 - sum, used: sum }, items }
  const deadline = Date.now() + 5000
  for (;;) {
    const state = readState(path, walletId, keyId)
    if (state.items.length >= items.length && state.wallet.requests >= items.length) {
      assert.deepEqual(state, wanted)
      return state
    }
    assert.ok(Date.now() < deadline, 'Native model completion did not settle in SQLite')
    await delay(25)
  }
}

export async function qualifyNativeWalletRestore(acceptedBinary) {
  const identity = await verifyPricingFixtureBinary(acceptedBinary, 'm5')
  const evidence = await mkdtemp(join(tmpdir(), 'momo-native-wallet-recovery-'))
  await chmod(evidence, 0o700)
  const privateRoot = join(evidence, 'private'), source = join(privateRoot, 'source'), destination = join(privateRoot, 'restored'), archives = join(privateRoot, 'archives')
  const processes = [], servers = []
  let upstream, pinReader, failure, result
  try {
    await mkdir(privateRoot, { mode: 0o700 })
    for (const path of [source, destination, archives]) await mkdir(path, { mode: 0o700 })
    const binary = join(privateRoot, 'gateway')
    await copyFile(acceptedBinary, binary, constants.COPYFILE_EXCL)
    await chmod(binary, 0o500)
    assert.deepEqual(await verifyPricingFixtureBinary(binary, 'm5'), identity)
    upstream = await fakeUpstream({ pricing: true })
    const upstreamPort = Number(new URL(upstream.url).port)
    const credentials = { session: secret(), crypto: secret(), management: secret(), delivery: secret(), admin: secret() }
    const sourcePath = join(source, 'gateway.sqlite'), destinationPath = join(destination, 'gateway.sqlite'), archivePath = join(archives, 'wallet.sqlite')
    const original = await launch(binary, source, sourcePath, credentials, processes)
    const originalFence = await relayFence(original, 2, servers)
    const manage = gateway => async (path, body, status) => (await request(gateway.managementOrigin, '/internal/momo/v1' + path,
      { ticket: credentials.management, method: body ? 'POST' : 'GET', body, status })).result
    const admin = await seedNativeAdmin(originalFence.origin, credentials.admin, upstream)
    const account = `recovery-${randomUUID()}`, operation = `key-${randomUUID()}`, creator = 'wallet-fixture-owner'
    const originalMgmt = manage(original), wallet = await originalMgmt('/accounts', { operation_id: `wallet-${randomUUID()}`, external_account_id: account })
    assert.equal(wallet.quota, '0')
    assert.match(wallet.wallet_id, /^[1-9]\d*$/u)
    const walletId = Number(wallet.wallet_id)
    assert.ok(Number.isSafeInteger(walletId))
    await admin('/api/user/manage', 'POST', { id: walletId, action: 'add_quota', mode: 'override', value: 1_000_000 })
    const key = await originalMgmt(`/accounts/${account}/keys`, { operation_id: operation, creator_id: creator, name: 'Model wallet recovery fixture',
      models: [...new Set(expected.map(row => row.model))], expires_at: Math.floor(Date.now() / 1000) + 600, quota: '100000' })
    assert.match(key.key_id, /^[1-9]\d*$/u)
    const keyId = Number(key.key_id)
    assert.ok(Number.isSafeInteger(keyId))
    const { secret: token } = await originalMgmt(`/operations/${operation}/delivery`, { creator_id: creator })
    assert.ok(typeof token === 'string' && token.length > 20)
    await originalMgmt(`/operations/${operation}/acknowledge`, { creator_id: creator }, 204)
    noPaymentConfigured(sourcePath)
    await request(originalFence.origin, '/api/user/topup', { status: 404, noBody: true })
    const initial = { wallet: { remaining: 1_000_000, used: 0, requests: 0 }, key: { remaining: 100_000, used: 0 }, items: [] }
    const checkpoint = new DatabaseSync(sourcePath)
    try {
      const row = checkpoint.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      assert.deepEqual({ ...row }, { busy: 0, log: 0, checkpointed: 0 })
    } finally { checkpoint.close() }
    const sourceMode = native(sourcePath, 'PRAGMA journal_mode', statement => statement.get().journal_mode)
    assert.equal(sourceMode, 'wal')
    const sqliteVersion = native(sourcePath, 'SELECT sqlite_version() AS version', statement => statement.get().version)
    pinReader = new DatabaseSync(sourcePath, { readOnly: true })
    pinReader.exec('BEGIN')
    assert.deepEqual(dbState(pinReader, walletId, keyId), initial)
    const want = []
    for (const item of expected.slice(0, 2)) {
      const { marker: _marker, ...debit } = item
      want.push({ requestId: await modelCall(originalFence, upstream, token, item), ...debit, keyId })
      await settled(sourcePath, walletId, keyId, want)
    }
    const before = await settled(sourcePath, walletId, keyId, want)
    await checkApiState(originalMgmt, account, walletId, before)
    await ownsDatabase(original.pid, sourcePath)
    assert.equal(originalFence.forwarded(), 2)
    assert.equal(upstream.attempts, 2)
    assert.equal(dbState(pinReader, walletId, keyId).items.length, 0)
    await originalFence.close(); await portClosed(originalFence.port)
    const sourceExit = await original.stop()
    assert.equal(sourceExit.forced, false, 'Source must exit without escalation before snapshot')
    assert.ok(sourceExit.code === 0 || sourceExit.signal === 'SIGTERM')
    assert.equal(dbState(pinReader, walletId, keyId).items.length, 0)
    const walBytesAfterSourceExit = (await lstat(sourcePath + '-wal')).size
    assert.ok(walBytesAfterSourceExit > 32, 'Committed model rows must exercise a surviving WAL')
    const mainOnly = join(archives, 'main-only-control.sqlite')
    await copyFile(sourcePath, mainOnly, constants.COPYFILE_EXCL)
    await chmod(mainOnly, 0o600)
    const mainWithoutSidecars = new DatabaseSync(`${pathToFileURL(mainOnly).href}?immutable=1`, { readOnly: true })
    let mainWithoutWal
    try {
      const state = dbState(mainWithoutSidecars, walletId, keyId)
      assert.deepEqual(state, initial, 'A copy omitting the retained WAL must not include settled model debits')
      mainWithoutWal = { persistedRows: state.items.length, walletUsed: state.wallet.used }
    } finally { mainWithoutSidecars.close() }
    await rm(mainOnly)
    const latest = new DatabaseSync(sourcePath, { readOnly: true })
    let copiedPages
    try {
      latest.exec('BEGIN')
      assert.deepEqual(dbState(latest, walletId, keyId), before)
      await absent(archivePath)
      copiedPages = await backup(latest, archivePath, { rate: 32 })
      assert.ok(Number.isSafeInteger(copiedPages) && copiedPages > 0)
    } finally { latest.close() }
    pinReader.close(); pinReader = undefined
    await chmod(archivePath, 0o600)
    let archiveMode
    const archive = new DatabaseSync(archivePath)
    try {
      archiveMode = archive.prepare('PRAGMA journal_mode=DELETE').get().journal_mode
      assert.equal(archiveMode, 'delete')
      assert.deepEqual(archive.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok'])
      assert.deepEqual(dbState(archive, walletId, keyId), before)
    } finally { archive.close() }
    const archiveBytes = await readFile(archivePath), archiveSha256 = hash(archiveBytes)
    await Promise.all(sidecars(archivePath).map(absent))
    await rm(source, { recursive: true, force: false })
    await absent(source)
    await absent(destinationPath)
    await copyFile(archivePath, destinationPath, constants.COPYFILE_EXCL)
    await chmod(destinationPath, 0o600)
    assert.equal(hash(await readFile(destinationPath)), archiveSha256)
    await Promise.all(sidecars(destinationPath).map(absent))
    assert.deepEqual(readState(destinationPath, walletId, keyId), before)
    noPaymentConfigured(destinationPath)
    const restoredGateway = await launch(binary, destination, destinationPath, credentials, processes)
    assert.notEqual(processes[0].receipt.pid, processes[1].receipt.pid)
    const restoredFence = await relayFence(restoredGateway, 1, servers), restoredMgmt = manage(restoredGateway)
    await ownsDatabase(restoredGateway.pid, destinationPath)
    await request(restoredFence.origin, '/api/user/topup', { status: 404, noBody: true })
    await absent(source)
    const { result: restoredSetup } = await request(restoredFence.origin, '/api/setup')
    assert.equal(restoredSetup.data.status, true, 'Restored database must already be initialized')
    const restored = readState(destinationPath, walletId, keyId)
    assert.deepEqual(restored, before)
    await checkApiState(restoredMgmt, account, walletId, restored)
    assert.equal(restoredFence.forwarded(), 0)
    assert.equal(upstream.attempts, 2)
    const continued = expected[2], { marker: _marker, ...debit } = continued
    want.push({ requestId: await modelCall(restoredFence, upstream, token, continued), ...debit, keyId })
    const after = await settled(destinationPath, walletId, keyId, want)
    assert.equal(new Set(after.items.map(row => row.requestId)).size, 3)
    assert.deepEqual(after.items.slice(0, 2), restored.items)
    await checkApiState(restoredMgmt, account, walletId, after)
    noPaymentConfigured(destinationPath)
    const callsAfterRestore = restoredFence.forwarded()
    assert.equal(callsAfterRestore, 1)
    assert.equal(upstream.attempts, 3)
    await restoredFence.close(); await portClosed(restoredFence.port)
    assert.equal((await restoredGateway.stop()).forced, false)
    await upstream.close(); upstream = undefined; await portClosed(upstreamPort)
    assert.equal(hash(await readFile(archivePath)), archiveSha256)
    result = { status: 'passed', identity, engine: { node: process.version, sqliteVersion },
      before, restored, after, callsAfterRestore, paymentConfigured: false,
      network: { scope: 'loopback_fixture_only', upstreamPort, relayFencePorts: [originalFence.port, restoredFence.port], originalCalls: 2, restoredCalls: 1, paymentRoutesForwarded: false },
      database: { sourceMode, walBytesAfterSourceExit, mainWithoutWal, method: 'sqlite_backup_api_after_observed_exit', archiveMode,
        copiedPages, archiveSha256, archiveBytes: archiveBytes.length, sourceAbsentBeforeRestore: true, ownedDatabaseDescriptorsObserved: true, sidecarFreeArchive: true, integrity: 'ok' } }
  } catch (error) { failure = error }
  const cleanup = []
  for (const action of [...servers.map(server => () => closeServer(server)), ...processes.toReversed().map(item => item.stop), () => pinReader?.close(), () => upstream?.close()]) {
    try { await action() } catch (error) { cleanup.push(error) }
  }
  if (!cleanup.length) try { await rm(privateRoot, { recursive: true, force: true }); await absent(privateRoot) } catch (error) { cleanup.push(error) }
  const cleanupConfirmed = cleanup.length === 0
  const receipts = processes.map(({ receipt }) => receipt)
  await writeFile(join(evidence, 'cleanup.json'), JSON.stringify({ cleanupConfirmed, privateRootAbsent: cleanupConfirmed, processes: receipts }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  if (failure || !cleanupConfirmed) {
    await writeFile(join(evidence, 'report.json'), JSON.stringify({ status: 'failed', identity, cleanupConfirmed }) + '\n', { mode: 0o600, flag: 'wx' })
    throw new AggregateError([...(failure ? [failure] : []), ...cleanup], `Native wallet recovery fixture failed; evidence ${evidence}`)
  }
  await writeFile(join(evidence, 'report.json'), JSON.stringify({ ...result, cleanupConfirmed }, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  process.stdout.write(`Native wallet recovery evidence: ${evidence}\n`)
  return { ...result, cleanupConfirmed, evidence }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 2, 'This isolated fixture accepts only the pinned binary via MOMO_VERIFY_PRICING_GATEWAY_BINARY')
  await qualifyNativeWalletRestore(process.env.MOMO_VERIFY_PRICING_GATEWAY_BINARY)
}

export { launch as launchNativeRecovery, readState as readNativeRecoveryState, seedNativeAdmin, ownsDatabase, noPaymentConfigured, portClosed };
