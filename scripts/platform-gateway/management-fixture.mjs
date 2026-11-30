import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { fakeUpstream, gpt, claude, pricingModels } from './upstream.mjs'

const execute = promisify(execFile)
const secret = () => randomBytes(32).toString('base64url')

const pricingFixtureIdentities = Object.freeze({
  m5: Object.freeze({ composition: 'm5', binarySha256: 'b239b56f13792c32b80863fe6b97f65fc89d5b0f4982ff6c90cc595e23dd9b07', sourceTree: '7f6c79680ddf5e081aa9627461e70fb11de75090', sourceManifestSha256: '838bb3969917560c6e8e70390c38baaf3a5431adbff1685f408c879564ec1ea2' }),
  'z1-candidate': Object.freeze({ composition: 'z1-candidate', binarySha256: 'b3e0eae808e66abd566b82f37ebf6bbaf235e078c8cd6d7497ab74a7a8128843', sourceTree: 'd56eebdc23c817874855a62b3c3c1bcd062e6f02', sourceManifestSha256: '3cc08aa7001d36cd9fb6da4f80cc19a14397a1a97366d25b5e552fef7a19f7fd' }),
})

function pricingFixtureIdentity(composition = 'm5') {
  if (composition !== 'm5' && composition !== 'z1-candidate') throw new Error('Invalid pricing fixture composition.')
  return pricingFixtureIdentities[composition]
}

export async function verifyPricingFixtureBinary(binary, composition) {
  const identity = pricingFixtureIdentity(composition)
  if (typeof binary !== 'string' || !isAbsolute(binary)) throw new Error('Supply an absolute path to a locally built management gateway binary.')
  if (createHash('sha256').update(await readFile(binary)).digest('hex') !== identity.binarySha256) throw new Error(identity.composition === 'm5' ? 'Pricing fixture requires the exact accepted pricing gateway binary.' : 'Pricing fixture requires the exact candidate pricing gateway binary.')
  return { ...identity }
}

export function assertPricingFixtureIdentity(metadata, expectedComposition) {
  const identity = pricingFixtureIdentity(expectedComposition)
  const fail = () => { throw new Error(`Pricing fixture identity does not match the expected ${identity.composition} composition.`) }
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) fail()
  for (const [field, value] of Object.entries(identity)) {
    if (field === 'binarySha256' || identity.composition === 'z1-candidate' || field in metadata) {
      if (!Object.hasOwn(metadata, field) || metadata[field] !== value) fail()
    }
  }
  return { ...identity }
}

export async function createManagementGatewayFixture(options = {}) {
  const { binary, signal, batchRedisPort, pricing = false, pricingRead = pricing, pricingComposition, identity = false } = options
  if (typeof identity !== 'boolean') throw new Error('Invalid fixture identity mode.')
  if (typeof pricing !== 'boolean') throw new Error('Invalid fixture pricing mode.')
  if (typeof pricingRead !== 'boolean') throw new Error('Invalid fixture pricing scope.')
  if (!pricing && Object.hasOwn(options, 'pricingComposition')) throw new Error('Pricing fixture composition requires pricing mode.')
  if (pricing) pricingFixtureIdentity(pricingComposition)
  if (pricing && batchRedisPort !== undefined) throw new Error('Pricing qualification requires its own nonbatch SQLite fixture.')
  if (batchRedisPort !== undefined && (!Number.isInteger(batchRedisPort) || batchRedisPort <= 1024 || batchRedisPort > 65535)) throw new Error('Supply a fixture-owned Redis port.')
  if (typeof binary !== 'string' || !isAbsolute(binary)) throw new Error('Supply an absolute path to a locally built management gateway binary.')
  await access(binary)
  const pricingIdentity = pricing ? await verifyPricingFixtureBinary(binary, pricingComposition) : undefined
  signal?.throwIfAborted()
  const evidence = await mkdtemp(join(tmpdir(), 'momo-management-fixture-'))
  await chmod(evidence, 0o700)
  const home = join(evidence, 'home')
  await mkdir(home, { mode: 0o700 })
  const controller = new AbortController()
  const stopped = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])])
  const cleanup = [() => rm(home, { recursive: true, force: true })]
  let closing
  async function close() {
    closing ??= (async () => {
      controller.abort()
      const failures = []
      for (const action of cleanup.toReversed()) {
        try { await action() } catch (error) { failures.push(error) }
      }
      if (failures.length) throw new AggregateError(failures, `Fixture cleanup failed: ${evidence}`)
    })()
    return closing
  }
  let ready = false
  const externalAbort = () => { if (ready) void close().catch(() => {}) }
  signal?.addEventListener('abort', externalAbort, { once: true })
  cleanup.push(async () => signal?.removeEventListener('abort', externalAbort))
  try {
    const upstream = await fakeUpstream({ pricing })
    cleanup.push(upstream.close)
    stopped.throwIfAborted()
    const reservation = createServer()
    await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', resolve) })
    const managementPort = reservation.address().port
    await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
    const serviceCredential = secret()
    const deliveryKey = secret()
    const logPath = join(evidence, 'gateway.log')
    const log = createWriteStream(logPath, { flags: 'a', mode: 0o600 })
    let logFailure
    log.on('error', error => { logFailure = error; controller.abort(error) })
    const logClosed = new Promise(resolve => log.once('close', resolve))
    cleanup.push(async () => {
      if (!log.destroyed && !log.writableEnded) log.end()
      await logClosed
      if (logFailure) throw logFailure
    })
    const databasePath = join(home, 'gateway.sqlite')
    const child = spawn(binary, ['-log-dir', join(home, 'logs')], {
      cwd: home,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: home,
        HOST: '127.0.0.1',
        PORT: '0',
        GIN_MODE: 'release',
        DEFAULT_LANGUAGE: 'en',
        SESSION_SECRET: secret(),
        CRYPTO_SECRET: secret(),
        SQLITE_PATH: databasePath,
        BATCH_UPDATE_ENABLED: batchRedisPort ? 'true' : 'false',
        ...(batchRedisPort ? { REDIS_CONN_STRING: `redis://127.0.0.1:${batchRedisPort}`, BATCH_UPDATE_INTERVAL: '15' } : {}),
        MEMORY_CACHE_ENABLED: 'false',
        DATA_EXPORT_ENABLED: 'false',
        SHUTDOWN_TIMEOUT_SECONDS: '2',
        MOMO_MANAGEMENT_LISTEN: `127.0.0.1:${managementPort}`,
        MOMO_MANAGEMENT_SERVICE_ID: 'momo-fixture',
        MOMO_MANAGEMENT_CREDENTIAL: serviceCredential,
        MOMO_MANAGEMENT_DELIVERY_KEY: deliveryKey,
        MOMO_MANAGEMENT_SCOPES: 'accounts:write,accounts:read,models:read,keys:write,keys:read,operations:read,keys:deliver,usage:read' + (pricingRead ? ',pricing:read' : '') + (identity ? ',identity:read,identity:write' : ''),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let childFailure
    child.once('error', error => { childFailure = error; controller.abort(error) })
    child.stdout.pipe(log, { end: false })
    child.stderr.pipe(log, { end: false })
    const exited = new Promise(resolve => child.once('close', (code, termination) => {
      if (!controller.signal.aborted) {
        childFailure = new Error(`Fixture gateway exited (${termination ?? code}); inspect ${logPath}`)
        controller.abort(childFailure)
      }
      resolve()
    }))
    cleanup.push(async () => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      const finished = await Promise.race([exited.then(() => true), delay(5000, false, { ref: false })])
      if (!finished) {
        child.kill('SIGKILL')
        const killed = await Promise.race([exited.then(() => true), delay(2000, false, { ref: false })])
        if (!killed) throw new Error(`Could not confirm fixture child ${child.pid} stopped.`)
      }
    })
    const startup = AbortSignal.any([stopped, AbortSignal.timeout(30000)])
    let relayOrigin
    while (!relayOrigin) {
      startup.throwIfAborted()
      if (childFailure) throw childFailure
      let output = ''
      try {
        output = (await execute('lsof', ['-nP', '-a', '-p', String(child.pid), '-iTCP', '-sTCP:LISTEN', '-Fn'], { timeout: 3000, signal: startup })).stdout
      } catch (error) {
        if (childFailure) throw childFailure
        if (error.code !== 1) throw error
      }
      const ports = [...new Set([...output.matchAll(/^n127\.0\.0\.1:(\d+)$/gm)].map(match => Number(match[1])))]
      if (ports.includes(managementPort) && ports.length === 2) relayOrigin = `http://127.0.0.1:${ports.find(port => port !== managementPort)}`
      else await delay(100, undefined, { signal: startup })
    }
    const managementOrigin = `http://127.0.0.1:${managementPort}`
    async function api(path, { method = 'GET', body, ticket } = {}) {
      stopped.throwIfAborted()
      const response = await fetch(relayOrigin + path, {
        method,
        headers: { 'Content-Type': 'application/json', ...(ticket ? { Authorization: `Bearer ${ticket}` } : {}) },
        ...(method === 'GET' || body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.any([stopped, AbortSignal.timeout(8000)]),
      })
      const result = await response.json()
      if (!response.ok || result.success !== true) throw new Error(`Fixture native API ${method} ${path} failed (${response.status}).`)
      return result.data
    }
    const fresh = await api('/api/setup')
    assert.equal(fresh.status, false, 'Fixture must start with an unused database')
    assert.equal(fresh.root_init, false, 'Fixture must not have a previous administrator')
    assert.equal(fresh.database_type, 'sqlite')
    const password = secret()
    await api('/api/setup', { method: 'POST', body: { username: 'fixtureadmin', password, confirmPassword: password, SelfUseModeEnabled: false, DemoSiteEnabled: false } })
    const login = await api('/api/user/login', { method: 'POST', body: { username: 'fixtureadmin', password } })
    if (typeof login?.access_token !== 'string') throw new Error('Fixture administrator sign-in failed.')
    const ticket = login.access_token
    const pricingChannels = new Map()
    const setOption = (key, value) => api('/api/option/', { method: 'PUT', ticket, body: { key, value } })
    async function setModelPricing(model, values) {
      const snapshot = await api(`/api/option/model_pricing?model=${encodeURIComponent(model)}`, { ticket })
      const current = snapshot.entries.find(entry => entry.model_name === model)
      assert.ok(current?.version, 'Expected the owned model pricing draft version')
      await api('/api/option/model_pricing', { method: 'PATCH', ticket, body: { changes: [{ model_name: model, expected_version: current.version, pricing: values }] } })
      const updated = await api(`/api/option/model_pricing?model=${encodeURIComponent(model)}`, { ticket })
      const readback = updated.entries.find(entry => entry.model_name === model)?.configured
      assert.ok(readback, 'Expected the persisted model pricing draft')
      for (const [key, value] of Object.entries(values)) assert.equal(readback[key], value, 'Synthetic pricing seed must be read back through the native API')
      if (model === pricingModels.legacy) assert.equal(Object.hasOwn(readback, 'ModelPrice'), false)
    }
    const contextPrice = boundary => `len <= ${boundary} ? tier("short", p * 2 + c * 6) : tier("long", p * 4 + c * 9)`
    if (pricing) {
      await setOption('channel_affinity_setting.enabled', false)
      await setOption('TaskPluginEnabled', false)
      await setOption('GroupRatio', JSON.stringify({ default: 1, vip: 3, svip: 1 }))
      await setOption('GroupGroupRatio', JSON.stringify({ vip: { vip: 2 } }))
      await setOption('QuotaPerUnit', '500000')
      for (const [model, expression] of [[pricingModels.token, 'tier("base", p * 2 + c * 6 + cr * 0.25)'], [pricingModels.fixed, 'tier("request", fixed(0.00123456))'], [pricingModels.tier, contextPrice(1024)], [pricingModels.defaultOnly, 'tier("group", p * 2 + c * 6)'], [pricingModels.vipOnly, 'tier("group", p * 2 + c * 6)']]) {
        await setModelPricing(model, { 'billing_setting.billing_mode': 'tiered_expr', 'billing_setting.billing_expr': expression })
      }
      await setModelPricing(pricingModels.legacy, { 'billing_setting.billing_mode': 'ratio', ModelRatio: 2, CompletionRatio: 3, CacheRatio: 0.25, CreateCacheRatio: 1.25 })
      for (const [role, model] of Object.entries(pricingModels)) {
        const group = role === 'defaultOnly' ? 'default' : role === 'vipOnly' ? 'vip' : 'default,vip'
        const created = await api('/api/channel/', { method: 'POST', ticket, body: { mode: 'single', channel: { name: `fixture-pricing-${role}`, type: 1, key: upstream.key, models: model, group, status: 1, base_url: upstream.url } } })
        assert.ok(Number.isSafeInteger(created?.id) && created.id > 0)
        pricingChannels.set(model, created.id)
      }
      const fillers = Array.from({ length: 105 }, (_, index) => `zz-fixture-catalog-${String(index).padStart(3, '0')}`)
      await api('/api/channel/', { method: 'POST', ticket, body: { mode: 'single', channel: { name: 'fixture-pricing-catalog', type: 1, key: upstream.key, models: fillers.join(','), group: 'default,vip', status: 1, base_url: upstream.url } } })
    }
    for (const [name, type, model] of [['fixture-openai', 1, gpt], ['fixture-anthropic', 14, claude]]) {
      await api('/api/channel/', { method: 'POST', ticket, body: { mode: 'single', channel: { name, type, key: upstream.key, models: model, group: pricing ? 'default,vip' : 'default', status: 1, base_url: upstream.url, ...(batchRedisPort ? { tag: 'fixture-models' } : {}) } } })
    }
    if (batchRedisPort) await api('/api/channel/tag/enabled', { method: 'POST', ticket, body: { tag: 'fixture-models' } })
    const failoverChannels = []
    await writeFile(join(evidence, 'fixture.json'), JSON.stringify({ fixtureKind: 'momo-management-gateway', relayOrigin, managementOrigin, upstreamOrigin: upstream.url, pid: child.pid, modelId: gpt, logPath, ...(pricing ? { pricing: { ...pricingIdentity, models: pricingModels } } : {}) }, null, 2), { mode: 0o600 })
    const requirePricing = () => { if (!pricing) throw new Error('This fixture did not opt into pricing controls.'); stopped.throwIfAborted() }
    async function ownedWallet(externalAccountId) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(externalAccountId)) throw new Error('Invalid synthetic wallet identity.')
      const response = await fetch(`${managementOrigin}/internal/momo/v1/accounts/${encodeURIComponent(externalAccountId)}`, { headers: { Authorization: `Bearer ${serviceCredential}` }, redirect: 'error', signal: AbortSignal.any([stopped, AbortSignal.timeout(5000)]) })
      assert.equal(response.status, 200, 'Fixture wallet must already be explicitly registered')
      const wallet = await response.json()
      assert.equal(wallet.external_account_id, externalAccountId)
      assert.match(wallet.wallet_id, /^[1-9]\d*$/)
      assert.ok(BigInt(wallet.wallet_id) <= BigInt(Number.MAX_SAFE_INTEGER))
      return wallet
    }
    async function sqlite(query) {
      const { stdout } = await execute('sqlite3', ['-readonly', '-json', databasePath, query], { timeout: 3000, signal: stopped })
      return stdout.trim() ? JSON.parse(stdout) : []
    }
    ready = true
    stopped.throwIfAborted()
    return {
      fixtureKind: 'momo-management-gateway', relayOrigin, managementOrigin, serviceCredential, modelId: gpt, evidence,
      ...(pricing ? { pricing: { ...pricingIdentity, models: pricingModels } } : {}),
      async assignPricingVip(externalAccountId) {
        requirePricing()
        const wallet = await ownedWallet(externalAccountId)
        const user = await api(`/api/user/${wallet.wallet_id}`, { ticket })
        assert.equal(String(user.id), wallet.wallet_id)
        await api('/api/user/', { method: 'PUT', ticket, body: { id: user.id, username: user.username, display_name: user.display_name, remark: user.remark, group: 'vip' } })
      },
      async setPricingChannel(model, enabled) {
        requirePricing()
        if (typeof enabled !== 'boolean' || !pricingChannels.has(model)) throw new Error('Invalid owned pricing channel control.')
        await api(`/api/channel/${pricingChannels.get(model)}/status`, { method: 'POST', ticket, body: { status: enabled ? 1 : 2 } })
      },
      async setPricingGroupOverride(enabled) {
        requirePricing()
        if (typeof enabled !== 'boolean') throw new Error('Invalid pricing group override control.')
        await setOption('GroupGroupRatio', JSON.stringify(enabled ? { vip: { vip: 2 } } : {}))
      },
      async setPricingPlugins(enabled) {
        requirePricing()
        if (typeof enabled !== 'boolean') throw new Error('Invalid synthetic plugin control.')
        await setOption('TaskPluginEnabled', enabled)
      },
      async setPricingContextBoundary(boundary) {
        requirePricing()
        if (![1024, 2048].includes(boundary)) throw new Error('Invalid synthetic context boundary.')
        await setModelPricing(pricingModels.tier, { 'billing_setting.billing_mode': 'tiered_expr', 'billing_setting.billing_expr': contextPrice(boundary) })
      },
      async setPricingFixedZero(zero) {
        requirePricing()
        if (typeof zero !== 'boolean') throw new Error('Invalid synthetic fixed rate.')
        await setModelPricing(pricingModels.fixed, { 'billing_setting.billing_mode': 'tiered_expr', 'billing_setting.billing_expr': `tier("request", fixed(${zero ? '0' : '0.00123456'}))` })
      },
      async pricingState() {
        requirePricing()
        const rows = await sqlite('SELECT id, quota, used_quota, request_count FROM users ORDER BY id;')
        const keys = await sqlite('SELECT id, user_id, remain_quota, used_quota, status FROM tokens ORDER BY id;')
        const tables = await sqlite("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('mo_mo_operations','mo_mo_wallets','mo_mo_keys');")
        assert.equal(tables.length, 3)
        const counts = await sqlite('SELECT (SELECT COUNT(*) FROM options) AS options, (SELECT COUNT(*) FROM mo_mo_operations) AS operations, (SELECT COUNT(*) FROM mo_mo_wallets) AS wallets, (SELECT COUNT(*) FROM mo_mo_keys) AS managed_keys, (SELECT COUNT(*) FROM logs) AS logs, (SELECT COUNT(*) FROM abilities) AS abilities;')
        const options = await sqlite('SELECT key, value FROM options ORDER BY key;')
        return { wallets: rows, keys, counts: counts[0], optionDigest: createHash('sha256').update(JSON.stringify(options)).digest('hex'), upstreamCalls: upstream.calls.length }
      },
      async pricingSettlement(requestId) {
        requirePricing()
        if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(requestId)) throw new Error('Invalid synthetic request identity.')
        const result = await api(`/api/log/?type=2&request_id=${encodeURIComponent(requestId)}`, { ticket })
        const rows = result.items.filter(row => row.request_id === requestId && row.type === 2)
        assert.equal(rows.length, 1, 'Expected exactly one owned native consume row')
        const row = rows[0]
        const other = JSON.parse(row.other)
        return { requestId, model: row.model_name, quota: row.quota, promptTokens: row.prompt_tokens, completionTokens: row.completion_tokens, group: row.group, cacheTokens: other.cache_tokens, groupRatio: other.group_ratio, userGroupRatio: other.user_group_ratio, billingMode: other.billing_mode ?? null, matchedTier: other.matched_tier ?? null, billingUnit: other.billing_unit ?? null }
      },
      async persistedQuota(walletId, keyId) {
        if ((!batchRedisPort && !pricing) || ![walletId, keyId].every(id => typeof id === 'string' && /^[1-9]\d*$/.test(id))) throw new Error('Invalid fixture quota lookup.')
        stopped.throwIfAborted()
        const { stdout } = await execute('sqlite3', ['-readonly', '-json', databasePath, `SELECT users.quota AS wallet_quota, users.used_quota AS wallet_used, tokens.remain_quota AS key_quota, tokens.used_quota AS key_used FROM users JOIN tokens ON tokens.user_id = users.id WHERE users.id = ${walletId} AND tokens.id = ${keyId}`], { timeout: 3000, signal: stopped })
        const [row] = JSON.parse(stdout)
        assert.ok(row, 'Expected the managed wallet and key in the disposable SQLite database')
        return row
      },
      upstreamCalls: () => upstream.calls.slice(-256).map(({ path, model, stream, channel, status, semantic, cancelled, closed, finished }) => ({ path, model, stream, channel, status, semantic, cancelled, closed, finished })),
      releasePausedStreams: () => upstream.releasePausedStreams(),
      async setNativeFailover(enabled) {
        if (typeof enabled !== 'boolean') throw new Error('Invalid synthetic failover state.')
        if (enabled && failoverChannels.length === 0) {
          for (const [name, type, model] of [['fixture-primary-openai', 1, gpt], ['fixture-primary-anthropic', 14, claude]]) {
            const created = await api('/api/channel/', { method: 'POST', ticket, body: { mode: 'single', channel: { name, type, key: upstream.key, models: model, group: 'default', status: 2, priority: 1, auto_ban: 0, tag: 'fixture-failover', base_url: upstream.url + '/failover' } } })
            assert.ok(Number.isSafeInteger(created?.id) && created.id > 0, 'Expected one owned synthetic primary channel')
            failoverChannels.push(created.id)
          }
        }
        await api('/api/option/', { method: 'PUT', ticket, body: { key: 'RetryTimes', value: enabled ? '1' : '0' } })
        if (failoverChannels.length) await api(`/api/channel/tag/${enabled ? 'enabled' : 'disabled'}`, { method: 'POST', ticket, body: { tag: 'fixture-failover' } })
        for (const id of failoverChannels) {
          const channel = await api(`/api/channel/${id}`, { ticket })
          assert.equal(channel.status, enabled ? 1 : 2)
          assert.equal(channel.priority, 1)
        }
      },
      async setConsumeLogging(enabled) {
        if (typeof enabled !== 'boolean') throw new Error('Invalid synthetic consume logging state.')
        await api('/api/option/', { method: 'PUT', ticket, body: { key: 'LogConsumeEnabled', value: enabled } })
      },
      async fundWallet(externalAccountId, quota = '1000000') {
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(externalAccountId) || !/^(0|[1-9]\d*)$/.test(quota) || BigInt(quota) > 1_000_000_000n) throw new Error('Invalid synthetic wallet allocation.')
        stopped.throwIfAborted()
        const response = await fetch(`${managementOrigin}/internal/momo/v1/accounts/${encodeURIComponent(externalAccountId)}`, {
          headers: { Authorization: `Bearer ${serviceCredential}` }, redirect: 'error', signal: AbortSignal.any([stopped, AbortSignal.timeout(5000)]),
        })
        if (!response.ok) throw new Error('Fixture wallet is not registered.')
        const wallet = await response.json()
        assert.equal(wallet.external_account_id, externalAccountId)
        assert.match(wallet.wallet_id, /^[1-9]\d*$/)
        if (BigInt(wallet.wallet_id) > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Fixture wallet ID exceeds native admin JSON precision.')
        await api('/api/user/manage', { method: 'POST', ticket, body: { id: Number(wallet.wallet_id), action: 'add_quota', mode: 'override', value: Number(quota) } })
      },
      close,
    }
  } catch (error) {
    try { await close() } catch (cleanupError) { throw new AggregateError([error, cleanupError], `Fixture setup failed; cleanup requires attention: ${evidence}`) }
    throw error
  }
}
