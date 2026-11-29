import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { createManagementGatewayFixture } from './management-fixture.mjs'
import * as pricingFixture from './management-fixture.mjs'

const binary = process.env.MOMO_VERIFY_GATEWAY_BINARY

function reachable(origin) {
  const url = new URL(origin)
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port: Number(url.port) })
    const finish = result => { socket.destroy(); resolve(result) }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(1000, () => finish(false))
  })
}

async function gone(fixture) {
  await assert.rejects(access(join(fixture.evidence, 'home')), { code: 'ENOENT' })
  assert.equal(await reachable(fixture.managementOrigin), false)
  assert.equal(await reachable(fixture.relayOrigin), false)
  assert.ok(await readFile(join(fixture.evidence, 'gateway.log'), 'utf8'))
}

test('real gateway fixture provisions only its fresh database, seeds native quota, relays and cleans up', { skip: !binary }, async () => {
  const fixture = await createManagementGatewayFixture({ binary })
  try {
    const call = async (path, body) => {
      const response = await fetch(fixture.managementOrigin + '/internal/momo/v1' + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${fixture.serviceCredential}`, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
      })
      assert.equal(response.status, 200)
      return response.json()
    }
    const wallet = await call('/accounts', { operation_id: 'fixture-op', external_account_id: 'fixture-wallet' })
    assert.equal(wallet.quota, '0')
    await fixture.fundWallet('fixture-wallet', '1000000')
    const funded = await call('/accounts/fixture-wallet')
    assert.equal(funded.quota, '1000000')
    await call('/accounts/fixture-wallet/keys', { operation_id: 'fixture-key', creator_id: 'fixture-user', name: 'Fixture key', models: [fixture.modelId], expires_at: Math.floor(Date.now() / 1000) + 300, quota: '100000' })
    const delivered = await call('/operations/fixture-key/delivery', { creator_id: 'fixture-user' })
    const response = await fetch(fixture.relayOrigin + '/v1/chat/completions', { method: 'POST', headers: { Authorization: `Bearer ${delivered.secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: fixture.modelId, messages: [{ role: 'user', content: 'fixture request' }], max_tokens: 32 }) })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).choices[0].message.content, 'synthetic response')
    let used = await call('/accounts/fixture-wallet/usage')
    const deadline = Date.now() + 3000
    while (used.items.length === 0 && Date.now() < deadline) {
      await delay(50)
      used = await call('/accounts/fixture-wallet/usage')
    }
    assert.equal(used.items.length, 1)
    assert.ok(BigInt(used.items[0].quota) > 0n)
    const metadata = await readFile(join(fixture.evidence, 'fixture.json'), 'utf8')
    const logs = await readFile(join(fixture.evidence, 'gateway.log'), 'utf8')
    for (const value of [fixture.serviceCredential, delivered.secret]) {
      assert.equal(metadata.includes(value), false, 'Metadata must not contain credentials')
      assert.equal(logs.includes(value), false, 'Logs must not contain credentials')
    }
  } finally { await fixture.close() }
  await fixture.close()
  await gone(fixture)
})

test('external cancellation stops the owned gateway and removes its data', { skip: !binary }, async () => {
  const controller = new AbortController()
  const fixture = await createManagementGatewayFixture({ binary, signal: controller.signal })
  controller.abort()
  await fixture.close()
  await gone(fixture)
})

test('failed native startup retains a log and removes its temporary data', async () => {
  let failure
  try { await createManagementGatewayFixture({ binary: '/usr/bin/false' }) } catch (error) { failure = error }
  assert.ok(failure instanceof Error)
  const log = /inspect (.+\/gateway\.log)$/.exec(failure.message)?.[1]
  assert.ok(log, 'Startup failure must identify its own evidence')
  await assert.rejects(access(join(dirname(log), 'home')), { code: 'ENOENT' })
  await access(log)
})

const batchRedisPort = Number(process.env.MOMO_VERIFY_MANAGEMENT_REDIS_PORT ?? 0)
test('native batch quota reads track the relay before SQL converges', { skip: !binary || !batchRedisPort, timeout: 45000 }, async t => {
  const fixture = await createManagementGatewayFixture({ binary, batchRedisPort, signal: t.signal })
  t.after(() => fixture.close())
  const call = async (path, body, status = 200) => {
    const response = await fetch(fixture.managementOrigin + '/internal/momo/v1' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Authorization: `Bearer ${fixture.serviceCredential}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    })
    assert.equal(response.status, status)
    return status === 204 ? null : response.json()
  }
  const base = '/accounts/batch-wallet'
  const wallet = await call('/accounts', { operation_id: 'batch-wallet-op', external_account_id: 'batch-wallet' })
  await fixture.fundWallet('batch-wallet', '1000000')
  const intent = { operation_id: 'batch-key', creator_id: 'fixture-user', name: 'Fixture batch key', models: [fixture.modelId], expires_at: Math.floor(Date.now() / 1000) + 300, quota: '100000' }
  const key = await call(`${base}/keys`, intent)
  const delivery = await call('/operations/batch-key/delivery', { creator_id: intent.creator_id })
  await call('/operations/batch-key/acknowledge', { creator_id: intent.creator_id }, 204)
  const persist = () => fixture.persistedQuota(wallet.wallet_id, key.key_id)
  const before = await persist()
  assert.deepEqual(before, { wallet_quota: 1000000, wallet_used: 0, key_quota: 100000, key_used: 0 })
  const relay = await fetch(fixture.relayOrigin + '/v1/chat/completions', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${delivery.secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: fixture.modelId, messages: [{ role: 'user', content: 'batch fixture' }], max_tokens: 32 }),
  })
  assert.equal(relay.status, 200)
  const requestId = relay.headers.get('x-oneapi-request-id')
  assert.ok(requestId)
  assert.equal((await relay.json()).choices[0].message.content, 'synthetic response')
  let charge
  const deadline = Date.now() + 5000
  while (!charge && Date.now() < deadline) {
    charge = (await call(`${base}/usage`)).items.find(item => item.request_id === requestId)
    if (!charge) await delay(25)
  }
  assert.ok(charge && BigInt(charge.quota) > 0n)
  const walletAfter = String(BigInt(before.wallet_quota) - BigInt(charge.quota))
  const keyAfter = String(BigInt(before.key_quota) - BigInt(charge.quota))
  const liveWallet = await call(base)
  const liveKey = (await call(`${base}/keys`)).items.find(item => item.key_id === key.key_id)
  const replay = await call(`${base}/keys`, intent)
  assert.deepEqual(await persist(), before, 'Native SQL must still be unflushed during the management reads')
  assert.equal(liveWallet.quota, walletAfter)
  assert.equal(liveWallet.quota_source, 'native_cache')
  assert.equal(liveWallet.used_quota, '0')
  assert.equal(liveWallet.used_quota_source, 'persisted')
  for (const row of [liveKey, replay]) {
    assert.equal(row.remaining_quota, keyAfter)
    assert.equal(row.used_quota, charge.quota)
    assert.equal(row.quota_source, 'native_cache')
    assert.equal(row.used_quota_source, 'native_cache')
    assert.equal('secret' in row || 'ciphertext' in row, false)
  }
  let flushed = await persist()
  const flushDeadline = Date.now() + 20000
  while ((flushed.wallet_used !== Number(charge.quota) || flushed.key_used !== Number(charge.quota)) && Date.now() < flushDeadline) {
    await delay(100)
    flushed = await persist()
  }
  assert.deepEqual(flushed, { wallet_quota: Number(walletAfter), wallet_used: Number(charge.quota), key_quota: Number(keyAfter), key_used: Number(charge.quota) })
  const finalWallet = await call(base)
  const finalKey = (await call(`${base}/keys`)).items.find(item => item.key_id === key.key_id)
  assert.equal(finalWallet.quota, walletAfter)
  assert.equal(finalWallet.used_quota, charge.quota)
  assert.deepEqual(finalKey, liveKey)
  t.diagnostic(JSON.stringify({ fixture: fixture.evidence, requestId, chargedQuota: charge.quota, walletBeforeFlush: liveWallet, keyBeforeFlush: liveKey, sqlBeforeFlush: before, sqlAfterFlush: flushed }))
  await fixture.close()
  await gone(fixture)
})

const pricingBinary = process.env.MOMO_VERIFY_PRICING_GATEWAY_BINARY
const pricingRequired = process.env.MOMO_VERIFY_PRICING_REQUIRED === '1'
const pricingComposition = process.env.MOMO_VERIFY_PRICING_COMPOSITION ?? 'm5'
assert.ok(['m5', 'z1-candidate'].includes(pricingComposition), 'MOMO_VERIFY_PRICING_COMPOSITION must be m5 or z1-candidate')

test('pricing fixture identity guards require explicit canonical composition', async t => {
  assert.equal(typeof pricingFixture.verifyPricingFixtureBinary, 'function', 'The shared binary admission guard must exist')
  assert.equal(typeof pricingFixture.assertPricingFixtureIdentity, 'function', 'The shared metadata admission guard must exist')
  const { verifyPricingFixtureBinary, assertPricingFixtureIdentity } = pricingFixture
  const m5 = { composition: 'm5', binarySha256: 'b239b56f13792c32b80863fe6b97f65fc89d5b0f4982ff6c90cc595e23dd9b07', sourceTree: '7f6c79680ddf5e081aa9627461e70fb11de75090', sourceManifestSha256: '838bb3969917560c6e8e70390c38baaf3a5431adbff1685f408c879564ec1ea2' }
  const candidate = { composition: 'z1-candidate', binarySha256: 'b3e0eae808e66abd566b82f37ebf6bbaf235e078c8cd6d7497ab74a7a8128843', sourceTree: 'd56eebdc23c817874855a62b3c3c1bcd062e6f02', sourceManifestSha256: '3cc08aa7001d36cd9fb6da4f80cc19a14397a1a97366d25b5e552fef7a19f7fd' }
  await t.test('metadata admits legacy m5 and complete explicitly selected candidate', () => {
    assert.deepEqual(assertPricingFixtureIdentity({ binarySha256: m5.binarySha256 }), m5)
    assert.deepEqual(assertPricingFixtureIdentity(m5), m5)
    assert.deepEqual(assertPricingFixtureIdentity({ ...candidate, models: { token: 'gpt-4' } }, 'z1-candidate'), candidate)
    const supplied = { ...candidate }
    const returned = assertPricingFixtureIdentity(supplied, 'z1-candidate')
    supplied.sourceTree = 'corrupted-input'
    assert.equal(returned.sourceTree, candidate.sourceTree)
    returned.sourceTree = 'corrupted-return'
    assert.equal(assertPricingFixtureIdentity(candidate, 'z1-candidate').sourceTree, candidate.sourceTree)
  })
  await t.test('metadata rejects cross-lane, missing, inherited and corrupted identity fields', () => {
    assert.throws(() => assertPricingFixtureIdentity(candidate), /pricing fixture identity/i)
    assert.throws(() => assertPricingFixtureIdentity(m5, 'z1-candidate'), /pricing fixture identity/i)
    assert.throws(() => assertPricingFixtureIdentity({ binarySha256: candidate.binarySha256 }, 'z1-candidate'), /pricing fixture identity/i)
    for (const [composition, identity] of [['m5', m5], ['z1-candidate', candidate]]) {
      for (const field of Object.keys(identity)) {
        assert.throws(() => assertPricingFixtureIdentity({ ...identity, [field]: 'wrong' }, composition), /pricing fixture identity/i)
        assert.throws(() => assertPricingFixtureIdentity({ ...identity, [field]: undefined }, composition), /pricing fixture identity/i)
        if (composition === 'z1-candidate' || field === 'binarySha256') {
          const missing = { ...identity }
          delete missing[field]
          assert.throws(() => assertPricingFixtureIdentity(missing, composition), /pricing fixture identity/i)
        }
      }
      assert.throws(() => assertPricingFixtureIdentity(Object.create(identity), composition), /pricing fixture identity/i)
    }
    for (const metadata of [undefined, null, false, [], 'm5', { accepted: true, binarySha256: 'arbitrary' }]) assert.throws(() => assertPricingFixtureIdentity(metadata), /pricing fixture identity/i)
    for (const field of ['composition', 'sourceTree', 'sourceManifestSha256']) assert.deepEqual(assertPricingFixtureIdentity({ binarySha256: m5.binarySha256, [field]: m5[field] }), m5)
  })
  await t.test('invalid selector and nonpricing composition reject before allocation', async () => {
    for (const composition of [null, false, 1, {}, [], '', 'candidate', '__proto__', 'constructor', 'toString']) {
      assert.throws(() => assertPricingFixtureIdentity(m5, composition), /Invalid pricing fixture composition/)
      await assert.rejects(verifyPricingFixtureBinary('/usr/bin/false', composition), /Invalid pricing fixture composition/)
      await assert.rejects(createManagementGatewayFixture({ binary: '/usr/bin/false', pricing: true, pricingComposition: composition }), /Invalid pricing fixture composition/)
    }
    for (const composition of ['m5', 'z1-candidate', null, undefined]) await assert.rejects(createManagementGatewayFixture({ binary: '/usr/bin/false', pricingComposition: composition }), /composition requires pricing mode/)
    await assert.rejects(createManagementGatewayFixture({ binary: '/usr/bin/false', pricing: true, batchRedisPort: 6379, pricingComposition: 'z1-candidate' }), /own nonbatch SQLite fixture/)
  })
  await t.test('readable wrong binary and relative paths cannot override the pins', async () => {
    for (const composition of ['m5', 'z1-candidate']) {
      await assert.rejects(verifyPricingFixtureBinary('/usr/bin/false', composition), /exact .*pricing gateway binary/)
      await assert.rejects(verifyPricingFixtureBinary('relative-gateway', composition), /absolute path/)
      await assert.rejects(createManagementGatewayFixture({ binary: '/usr/bin/false', pricing: true, pricingComposition: composition, expectedHash: createHash('sha256').update(await readFile('/usr/bin/false')).digest('hex'), accepted: true }), /exact .*pricing gateway binary/)
    }
    if (pricingBinary && pricingComposition === 'z1-candidate') {
      assert.deepEqual(await verifyPricingFixtureBinary(pricingBinary, 'z1-candidate'), candidate)
      await assert.rejects(verifyPricingFixtureBinary(pricingBinary), /exact accepted pricing gateway binary/)
      const returned = await verifyPricingFixtureBinary(pricingBinary, 'z1-candidate')
      returned.binarySha256 = 'corrupted-return'
      assert.deepEqual(await verifyPricingFixtureBinary(pricingBinary, 'z1-candidate'), candidate)
    }
  })
})

test('pricing fixture qualifies native settlement independently of explanation', { skip: !pricingBinary && !pricingRequired, timeout: 120000 }, async t => {
  assert.ok(pricingBinary, 'Mandatory pricing qualification needs MOMO_VERIFY_PRICING_GATEWAY_BINARY')
  const fixture = await createManagementGatewayFixture({ binary: pricingBinary, pricing: true, pricingComposition, signal: t.signal })
  try {
    assert.equal(fixture.pricing?.models.token, 'gpt-4', 'Pricing mode must seed the exact native allowlisted models')
    assert.deepEqual(pricingFixture.assertPricingFixtureIdentity(fixture.pricing, pricingComposition), pricingFixture.assertPricingFixtureIdentity(JSON.parse(await readFile(join(fixture.evidence, 'fixture.json'), 'utf8')).pricing, pricingComposition))
    const call = async (path, body, status = 200, signal) => {
      const response = await fetch(fixture.managementOrigin + '/internal/momo/v1' + path, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: signal ?? AbortSignal.timeout(5000),
        headers: { Authorization: `Bearer ${fixture.serviceCredential}`, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      assert.equal(response.status, status)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      return status === 204 ? null : response.json()
    }
    for (const name of ['pricing-default', 'pricing-vip']) {
      await call('/accounts', { operation_id: name + '-op', external_account_id: name })
      await fixture.fundWallet(name, '1000000')
    }
    await fixture.assignPricingVip('pricing-vip')
    const defaultModels = (await call('/accounts/pricing-default/models?limit=100')).items.map(item => item.id)
    const vipModels = (await call('/accounts/pricing-vip/models?limit=100')).items.map(item => item.id)
    assert.ok(defaultModels.includes(fixture.pricing.models.defaultOnly) && !defaultModels.includes(fixture.pricing.models.vipOnly))
    assert.ok(vipModels.includes(fixture.pricing.models.vipOnly) && !vipModels.includes(fixture.pricing.models.defaultOnly))
    const beforeDeniedKey = await fixture.pricingState()
    await call('/accounts/pricing-default/keys', { operation_id: 'pricing-hidden-key', creator_id: 'pricing-owner', name: 'Hidden model key', models: [fixture.pricing.models.vipOnly], expires_at: Math.floor(Date.now() / 1000) + 300, quota: '100000' }, 422)
    assert.deepEqual(await fixture.pricingState(), beforeDeniedKey, 'A hidden model cannot create a key or operation')
    const price = (account, model, status = 200) => call(`/accounts/${account}/model-price?model=${encodeURIComponent(model)}`, null, status)
    const first = await price('pricing-default', 'gpt-4')
    assert.equal(first.price.kind, 'fixed_tokens')
    assert.equal(first.price.group_multiplier, '1')
    assert.deepEqual(first.price.rates, [
      { category: 'input', unit: 'per_million_tokens', amount: '2' },
      { category: 'output', unit: 'per_million_tokens', amount: '6' },
      { category: 'cache_read', unit: 'per_million_tokens', amount: '0.25' },
      { category: 'cache_write_12h', unit: 'per_million_tokens', amount: '4' },
    ])
    const vipPrice = await price('pricing-vip', 'gpt-4')
    assert.equal(vipPrice.price.group_multiplier, '2')
    assert.equal(vipPrice.price.rates[0].amount, '4')
    await fixture.setPricingPlugins(true)
    const pluginPrice = await price('pricing-default', 'gpt-4')
    assert.equal(pluginPrice.price.kind, 'dynamic')
    assert.deepEqual(pluginPrice.price.dependencies, ['route'])
    assert.deepEqual(pluginPrice.price.rates, [])
    assert.notEqual(pluginPrice.price.snapshot.version, first.price.snapshot.version)
    await fixture.setPricingPlugins(false)
    assert.equal((await price('pricing-default', 'gpt-4')).price.kind, 'fixed_tokens')
    const fixed = await price('pricing-default', 'gpt-4-0314')
    assert.equal(fixed.price.kind, 'fixed_request')
    assert.deepEqual(fixed.price.rates, [{ category: 'request', unit: 'per_request', amount: '0.00123456' }])
    const tier = await price('pricing-default', 'gpt-4-0613')
    assert.equal(tier.price.kind, 'dynamic')
    assert.deepEqual(tier.price.context_bounds, [{ operator: 'lte', tokens: 1024 }])
    assert.deepEqual(tier.price.rates, [])
    const legacy = await price('pricing-default', 'gpt-3.5-turbo')
    assert.equal(legacy.price.kind, 'fixed_tokens')
    assert.deepEqual(legacy.price.rates.map(row => row.amount), ['4', '12', '1', '5', '10'])
    const unknown = await price('pricing-default', 'fixture-price-unknown')
    assert.equal(unknown.price.kind, 'unknown')
    assert.equal(unknown.price.reason, 'unverified_route')
    assert.deepEqual(unknown.price.rates, [])
    const beforeRead = await fixture.pricingState()
    const reads = await price('pricing-default', 'gpt-4')
    let second = reads
    for (let attempt = 0; attempt < 10 && second.price.snapshot.observed_at === reads.price.snapshot.observed_at; attempt++) second = await price('pricing-default', 'gpt-4')
    assert.equal(reads.price.snapshot.version, second.price.snapshot.version)
    assert.notEqual(reads.price.snapshot.observed_at, second.price.snapshot.observed_at)
    await price('pricing-default', 'fixture-price-unknown')
    const absent = await price('pricing-default', 'fixture-price-absent', 404)
    const hidden = await price('pricing-default', fixture.pricing.models.vipOnly, 404)
    assert.deepEqual(absent, hidden)
    const cancelled = new AbortController()
    cancelled.abort()
    await assert.rejects(call('/accounts/pricing-default/model-price?model=gpt-4', null, 200, cancelled.signal), { name: 'AbortError' })
    const received = await fetch(fixture.managementOrigin + '/internal/momo/v1/accounts/pricing-default/model-price?model=gpt-4', { headers: { Authorization: `Bearer ${fixture.serviceCredential}` }, redirect: 'error', signal: AbortSignal.timeout(5000) })
    assert.equal(received.status, 200)
    await received.body.cancel()
    assert.deepEqual(await fixture.pricingState(), beforeRead, 'Successful, unknown, denied and aborted price reads must not mutate owned native state')
    await fixture.setPricingGroupOverride(false)
    const fallback = await price('pricing-vip', 'gpt-4')
    assert.equal(fallback.price.group_multiplier, '3')
    assert.equal(fallback.price.rates[0].amount, '6')
    assert.notEqual(fallback.price.snapshot.version, vipPrice.price.snapshot.version)
    await fixture.setPricingGroupOverride(true)
    assert.equal((await price('pricing-vip', 'gpt-4')).price.group_multiplier, '2')
    await fixture.setPricingContextBoundary(2048)
    const changedTier = await price('pricing-default', 'gpt-4-0613')
    assert.deepEqual(changedTier.price.context_bounds, [{ operator: 'lte', tokens: 2048 }])
    assert.notEqual(changedTier.price.snapshot.version, tier.price.snapshot.version)
    await fixture.setPricingContextBoundary(1024)
    const cases = [
      { model: 'gpt-4', marker: 'fixture-price-normal', prompt: 11, cached: 0, quota: [32, 64], tier: 'base', unit: 'token' },
      { model: 'gpt-4', marker: 'fixture-cache', prompt: 11, cached: 4, quota: [29, 57], tier: 'base', unit: 'token' },
      { model: 'gpt-4-0314', marker: 'fixture-price-fixed', prompt: 11, cached: 0, quota: [617, 1235], tier: 'request', unit: 'request' },
      { model: 'gpt-4-0613', marker: 'fixture-price-1024', prompt: 1024, cached: 0, quota: [1045, 2090], tier: 'short', unit: 'token' },
      { model: 'gpt-4-0613', marker: 'fixture-price-1025', prompt: 1025, cached: 0, quota: [2082, 4163], tier: 'long', unit: 'token' },
      { model: 'gpt-3.5-turbo', marker: 'fixture-cache', prompt: 11, cached: 4, quota: [58, 116], tier: null, unit: null },
    ]
    const evidence = []
    for (const [groupIndex, account] of ['pricing-default', 'pricing-vip'].entries()) {
      const wallet = await call(`/accounts/${account}`)
      const operation = `${account}-key`
      const key = await call(`/accounts/${account}/keys`, { operation_id: operation, creator_id: 'pricing-owner', name: 'Pricing qualification key', models: [...new Set(cases.map(item => item.model))], expires_at: Math.floor(Date.now() / 1000) + 300, quota: '100000' })
      const delivered = await call(`/operations/${operation}/delivery`, { creator_id: 'pricing-owner' })
      await call(`/operations/${operation}/acknowledge`, { creator_id: 'pricing-owner' }, 204)
      for (const item of cases) {
        const before = await fixture.persistedQuota(wallet.wallet_id, key.key_id)
        const prior = fixture.upstreamCalls().length
        const response = await fetch(fixture.relayOrigin + '/v1/chat/completions', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
          headers: { Authorization: `Bearer ${delivered.secret}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: item.model, messages: [{ role: 'user', content: item.marker }], max_tokens: 32 }),
        })
        assert.equal(response.status, 200)
        const requestId = response.headers.get('x-oneapi-request-id')
        assert.ok(requestId)
        const body = await response.json()
        assert.equal(body.choices[0].message.content, 'synthetic response')
        const deadline = Date.now() + 5000
        let rows = []
        do {
          rows = (await call(`/accounts/${account}/usage?limit=100`)).items.filter(row => row.request_id === requestId)
          if (!rows.length) await delay(25)
        } while (!rows.length && Date.now() < deadline)
        assert.equal(rows.length, 1)
        const expected = item.quota[groupIndex]
        assert.equal(rows[0].model, item.model)
        assert.equal(rows[0].quota, String(expected))
        assert.equal(rows[0].prompt_tokens, item.prompt)
        assert.equal(rows[0].completion_tokens, 7)
        const native = await fixture.pricingSettlement(requestId)
        assert.deepEqual({ model: native.model, quota: native.quota, promptTokens: native.promptTokens, completionTokens: native.completionTokens, cacheTokens: native.cacheTokens, group: native.group }, { model: item.model, quota: expected, promptTokens: item.prompt, completionTokens: 7, cacheTokens: item.cached, group: groupIndex ? 'vip' : 'default' })
        assert.equal(native.groupRatio, groupIndex ? 2 : 1)
        if (item.tier) {
          assert.equal(native.billingMode, 'tiered_expr')
          assert.equal(native.matchedTier, item.tier)
          assert.equal(native.billingUnit, item.unit)
        }
        const after = await fixture.persistedQuota(wallet.wallet_id, key.key_id)
        assert.deepEqual(after, { wallet_quota: before.wallet_quota - expected, wallet_used: before.wallet_used + expected, key_quota: before.key_quota - expected, key_used: before.key_used + expected })
        const upstream = fixture.upstreamCalls().slice(prior)
        assert.equal(upstream.length, 1)
        assert.equal(upstream[0].path, '/v1/chat/completions')
        assert.equal(upstream[0].model, item.model)
        assert.equal(upstream[0].finished, true)
        assert.equal(upstream[0].stream, false)
        assert.equal(upstream[0].semantic.turnCount, 1)
        assert.equal(upstream[0].semantic.truncated, false)
        assert.deepEqual(upstream[0].semantic.turns, [{ role: 'user', blocks: [{ kind: 'text', value: { bytes: Buffer.byteLength(item.marker), sha256: createHash('sha256').update(item.marker).digest('hex') } }] }])
        evidence.push({ account, requestId, expectedQuota: expected, usage: rows[0], native, before, after, upstream: upstream[0] })
      }
      const metadata = await readFile(join(fixture.evidence, 'fixture.json'), 'utf8')
      const logs = await readFile(join(fixture.evidence, 'gateway.log'), 'utf8')
      for (const value of [fixture.serviceCredential, delivered.secret]) {
        assert.equal(metadata.includes(value), false, 'Fixture metadata must omit all live test credentials')
        assert.equal(logs.includes(value), false, 'Fixture logs must omit all live test credentials')
      }
    }
    t.diagnostic(JSON.stringify({ fixture: fixture.evidence, fixtureIdentity: pricingFixture.assertPricingFixtureIdentity(fixture.pricing, pricingComposition), settled: evidence, readOnly: true, versionChanges: ['group_override', 'context_threshold'], dialect: 'sqlite', protocol: 'nonstream-openai-chat' }))
  } finally { await fixture.close() }
  await gone(fixture)
})

test('pricing scope denial and wrong binary fail closed in isolated fixture mode', { skip: !pricingBinary && !pricingRequired, timeout: 30000 }, async t => {
  assert.ok(pricingBinary, 'Mandatory pricing qualification needs MOMO_VERIFY_PRICING_GATEWAY_BINARY')
  await assert.rejects(createManagementGatewayFixture({ binary: '/usr/bin/false', pricing: true }), /exact accepted pricing gateway binary/)
  const fixture = await createManagementGatewayFixture({ binary: pricingBinary, pricing: true, pricingRead: false, pricingComposition, signal: t.signal })
  try {
    const before = await fixture.pricingState()
    const response = await fetch(fixture.managementOrigin + '/internal/momo/v1/accounts/never-activated/model-price?model=gpt-4', { headers: { Authorization: `Bearer ${fixture.serviceCredential}` }, redirect: 'error', signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 403)
    assert.deepEqual(await response.json(), { error: { code: 'forbidden' } })
    assert.deepEqual(await fixture.pricingState(), before)
    t.diagnostic(JSON.stringify({ fixture: fixture.evidence, fixtureIdentity: pricingFixture.assertPricingFixtureIdentity(fixture.pricing, pricingComposition), deniedStatus: response.status, readOnly: true, pricingRead: false }))
  } finally { await fixture.close() }
  await gone(fixture)
})
