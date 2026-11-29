import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { fakeUpstream, chat, responses, messages, gpt, claude, markers, usage, payload, events, readResult } from './upstream.mjs'

const binary = '/fixture/new-api'
const baseline = JSON.parse(await readFile('/fixture/baseline.json', 'utf8'))
assert.equal(execFileSync(binary, ['-version'], { encoding: 'utf8' }).trim(), baseline.tag)
const base = 'http://127.0.0.1:8300'
const gateway = spawn(binary, ['-port', '8300', '-log-dir', '/work/logs'], {
  cwd: '/work', stdio: ['ignore', 'ignore', 'pipe'], env: { HOME: '/work', PATH: '/usr/bin:/bin', GIN_MODE: 'release', DEFAULT_LANGUAGE: 'en', SESSION_SECRET: randomBytes(32).toString('hex'), CRYPTO_SECRET: randomBytes(32).toString('hex'), SQLITE_PATH: '/work/fixture.db', BATCH_UPDATE_ENABLED: 'false', MEMORY_CACHE_ENABLED: 'false' }
})
gateway.stderr.resume()
const stopped = once(gateway, 'exit')
const upstream = await fakeUpstream()
const checks = []
const checked = (name) => { checks.push(name); console.error(`ok ${name}`) }
const seed = 1_000_000

async function until(check, label, millis = 10_000) {
  const untilTime = Date.now() + millis
  while (Date.now() < untilTime) {
    if (gateway.exitCode !== null || gateway.signalCode) throw Error(`Gateway exited during ${label}`)
    const result = await check()
    if (result) return result
    await sleep(100)
  }
  throw Error(`Timed out: ${label}`)
}

async function api(path, { method = 'GET', body, session } = {}, mustSucceed = true) {
  const headers = { 'Accept-Language': 'en', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(session ? { Authorization: `Bearer ${session.ticket}` } : {}) }
  const reply = await fetch(base + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(8_000), redirect: 'error' })
  const result = await reply.json()
  if (!mustSucceed) return result
  if (!reply.ok || result.success !== true) throw Error(`${method} ${path}: HTTP ${reply.status}: ${String(result.message).slice(0, 220)}`)
  return result.data
}

const secret = () => randomBytes(18).toString('base64url')
async function login(username, password) {
  const result = await api('/api/user/login', { method: 'POST', body: { username, password } })
  assert.ok(typeof result.access_token === 'string' && Number.isInteger(result.user.id), 'Expected browser session and user id')
  return { ticket: result.access_token, id: result.user.id }
}
async function makeWallet(root, username) {
  const password = secret()
  await api('/api/user/', { method: 'POST', session: root, body: { username, password, role: 1 } })
  const session = await login(username, password)
  await api('/api/user/manage', { method: 'POST', session: root, body: { id: session.id, action: 'add_quota', mode: 'override', value: seed } })
  return { session, userId: session.id }
}
async function addKey(wallet, name, limits = {}) {
  const session = wallet.session
  await api('/api/token/', { method: 'POST', session, body: { name, group: 'default', unlimited_quota: true, expired_time: -1, ...limits } })
  const tokens = (await api('/api/token/', { session })).items.filter(t => t.name === name)
  assert.equal(tokens.length, 1, `Expected exactly one ${name} key`)
  const id = tokens[0].id
  const { key } = await api(`/api/token/${id}/key`, { method: 'POST', session })
  assert.ok(typeof key === 'string' && key.length > 20, 'No relay credential returned')
  return { name, id, secret: key.startsWith('sk-') ? key : `sk-${key}` }
}
async function channel(root, name, type, model) {
  await api('/api/channel/', { method: 'POST', session: root, body: { mode: 'single', channel: { name, type, key: upstream.key, models: model, group: 'default', status: 1, base_url: upstream.url } } })
}
async function snapshot(wallet) {
  const session = wallet.session
  const [self, records] = await Promise.all([api('/api/user/self', { session }), api('/api/log/self?type=2&page_size=100', { session })])
  assert.equal(self.id, wallet.userId)
  assert.equal(self.role, 1, 'Fixture wallets must be ordinary gateway users')
  assert.equal(records.total, records.items.length, 'All fixture consumption rows must fit on one page')
  assert.ok(records.items.every(row => row.user_id === wallet.userId && row.type === 2 && Number.isSafeInteger(row.quota) && row.quota >= 0), 'Ledger contains wrong user, type or quota')
  return { balance: self.quota, used: self.used_quota, records: records.items, charged: records.items.reduce((sum, row) => sum + row.quota, 0) }
}

async function relay(path, key, request, signal = AbortSignal.timeout(10_000)) {
  return fetch(base + path, { method: 'POST', body: JSON.stringify(request), redirect: 'error', signal, headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en', ...(path === messages ? { 'x-api-key': key.secret, 'anthropic-version': '2023-06-01' } : { Authorization: `Bearer ${key.secret}` }) } })
}
async function sendAndCheck(wallet, key, path, opts) {
  const before = upstream.calls.length, attempts = upstream.attempts
  const request = payload(path, opts)
  const r = await relay(path, key, request)
  const text = await r.text()
  assert.equal(r.status, 200, `${path} ${r.status}: ${text.slice(0, 500)}`)
  assert.match(r.headers.get('content-type') ?? '', opts.stream ? /text\/event-stream/ : /application\/json/)
  readResult(path, text, opts.stream === true, opts.tools === true)
  const call = upstream.calls[before]
  assert.equal(upstream.attempts, attempts + 1); assert.equal(upstream.calls.length, before + 1); assert.equal(call.path, path); assert.equal(call.model, path === messages ? claude : gpt)
  assert.equal(call.stream, opts.stream === true); assert.equal(call.tool, opts.tools === true)
  if (opts.history) {
    assert.equal(call.turns.length, 35)
    assert.deepEqual(call.turns, path === responses ? request.input : request.messages, 'Forward all 35 roles and their complete text in order')
  }
  const id = r.headers.get('x-oneapi-request-id'); assert.ok(id, 'No gateway request ID')
  const row = await until(async () => (await snapshot(wallet)).records.find(v => v.request_id === id), 'request in wallet ledger')
  assert.equal(row.token_id, key.id); assert.equal(row.model_name, call.model); assert.deepEqual([row.prompt_tokens, row.completion_tokens], [usage.input, usage.output]); assert.ok(row.quota > 0)
  return row.quota
}
async function rejectedRelay(key, path, status, message) {
  const before = upstream.attempts
  const reply = await relay(path, key, payload(path))
  assert.equal(reply.status, status)
  const requestId = reply.headers.get('x-oneapi-request-id'); assert.ok(requestId)
  const { error } = await reply.json()
  assert.deepEqual(error, { type: 'new_api_error', code: '', message: `${message} (request id: ${requestId})` })
  assert.equal(upstream.attempts, before, 'Refused request must not reach the provider, even with invalid provider credentials')
  return reply.status
}
async function firstChatText(reader) {
  const decoder = new TextDecoder()
  let pending = ''
  for (;;) {
    const { done, value } = await reader.read()
    assert.ok(!done, 'Gateway closed the response without forwarding a content delta')
    pending += decoder.decode(value, { stream: true })
    assert.ok(pending.length < 65536, 'Expected a complete SSE frame')
    const frames = pending.split(/\r?\n\r?\n/)
    pending = frames.pop()
    for (const frame of frames) {
      for (const event of events(frame)) {
        if (event.object === 'chat.completion.chunk' && event.choices?.some(choice => choice.delta?.content === markers.reply)) return
      }
    }
  }
}
async function reconciled(wallet, minRows) {
  return until(async () => { const s = await snapshot(wallet); return s.records.length >= minRows && seed - s.balance === s.charged && s.used === s.charged ? s : false }, 'wallet balance vs consumption rows')
}

try {
  const virgin = await until(async () => {
    try { return await api('/api/setup') } catch (err) { if (err.cause?.code === 'ECONNREFUSED') return false; throw err }
  }, 'private gateway startup', 30_000)
  assert.equal(virgin.status, false); assert.equal(virgin.root_init, false); assert.equal(virgin.database_type, 'sqlite')
  const password = secret()
  await api('/api/setup', { method: 'POST', body: { username: 'fixtureadmin', password, confirmPassword: password, SelfUseModeEnabled: false, DemoSiteEnabled: false } })
  const root = await login('fixtureadmin', password)
  const a = await makeWallet(root, 'walleta'); const b = await makeWallet(root, 'walletb')
  assert.notEqual(a.userId, b.userId)
  const keyA = await addKey(a, 'alpha'), keyB = await addKey(b, 'beta', { model_limits_enabled: true, model_limits: gpt })
  assert.notEqual(keyA.id, keyB.id)
  assert.equal((await reconciled(a, 0)).balance, seed); assert.equal((await reconciled(b, 0)).balance, seed)
  checked('Fresh SQLite, two ordinary users, independent seeded wallets and user-owned keys')
  const foreign = await api(`/api/token/${keyB.id}/key`, { method: 'POST', session: a.session }, false)
  assert.equal(foreign.success, false); assert.ok(!JSON.stringify(foreign).includes(keyB.secret.replace(/^sk-/, '')))
  assert.equal((await api(`/api/token/${keyA.id}`, { method: 'DELETE', session: b.session }, false)).success, false)
  checked('Cross-wallet key disclosure and deletion refused')
  await channel(root, 'local-openai', 1, gpt); await channel(root, 'local-anthropic', 14, claude)
  const totals = {}
  for (const path of [chat, responses, messages]) {
    const json = await sendAndCheck(a, keyA, path, { history: true })
    const stream = await sendAndCheck(a, keyA, path, { stream: true, tools: true })
    totals[path] = { json, stream }; checked(`${path}: native JSON conversation, SSE tool arguments, reported usage and charged request ID`)
  }
  const aBefore = await reconciled(a, 6); assert.equal(aBefore.records.length, 6)
  const bBefore = await reconciled(b, 0); assert.equal(bBefore.balance, seed); assert.equal(bBefore.records.length, 0)
  const modelDenied = await rejectedRelay(keyB, messages, 403, `This token has no access to model ${claude}`)
  const zeroKey = await addKey(b, 'no-quota', { unlimited_quota: false, remain_quota: 0 })
  const zeroBefore = await api(`/api/token/${zeroKey.id}`, { session: b.session })
  assert.equal(zeroBefore.unlimited_quota, false); assert.equal(zeroBefore.remain_quota, 0)
  const quotaDenied = await rejectedRelay(zeroKey, chat, 401, 'Invalid token')
  assert.equal((await api(`/api/token/${zeroKey.id}`, { session: b.session })).status, 4, 'New API must mark the zero-quota key exhausted')
  checked('Model allowlist and zero key quota both refused before forwarding')
  const cancel = new AbortController()
  const attemptsBeforeCancel = upstream.attempts, indexBeforeCancel = upstream.calls.length
  const reply = await relay(chat, keyB, payload(chat, { stream: true, cancelled: true }), AbortSignal.any([cancel.signal, AbortSignal.timeout(12_000)]))
  assert.equal(reply.status, 200)
  const cancelRequestId = reply.headers.get('x-oneapi-request-id'); assert.ok(cancelRequestId)
  const reader = reply.body.getReader()
  await firstChatText(reader)
  assert.equal(upstream.attempts, attemptsBeforeCancel + 1); assert.equal(upstream.calls.length, indexBeforeCancel + 1)
  const cancelled = upstream.calls[indexBeforeCancel]
  assert.ok(cancelled.cancelled && !cancelled.finished && !cancelled.closed, 'Provider stream must still be generating when the client aborts')
  cancel.abort(); await reader.cancel().catch(() => {})
  await until(() => cancelled.closed, 'gateway propagates client cancellation to the identified provider request', 5000)
  assert.equal(cancelled.finished, false, 'The provider did not send any terminal frames')
  const cancelLedger = await until(async () => { const s = await reconciled(b, 0); return s.records.find(row => row.request_id === cancelRequestId) }, 'cancelled request consumption record')
  assert.equal(cancelLedger.token_id, keyB.id); assert.equal(cancelLedger.model_name, gpt)
  assert.ok(cancelLedger.prompt_tokens > 0 && cancelLedger.completion_tokens > 0 && cancelLedger.quota > 0, 'Expected a positive debit for the partial response')
  const observedA = await reconciled(a, 6); assert.equal(observedA.balance, aBefore.balance); assert.deepEqual(observedA.records, aBefore.records)
  checked('Aborted client stream produced a request-addressable, reconcilable debit only in its wallet')
  await api(`/api/token/${keyA.id}`, { method: 'DELETE', session: a.session })
  assert.ok(!(await api('/api/token/', { session: a.session })).items.some(key => key.id === keyA.id))
  const revoked = await rejectedRelay(keyA, chat, 401, 'Invalid token')
  const betaCharge = await sendAndCheck(b, keyB, chat, {})
  const finalA = await reconciled(a, 6), finalB = await reconciled(b, 2)
  assert.equal(finalA.balance, aBefore.balance); assert.equal(finalA.records.length, 6); assert.equal(finalB.records.length, 2)
  checked('After revocation A cannot relay; B still can, and both final balances reconcile')
  console.log(JSON.stringify({ gateway: baseline.tag, commit: baseline.commit, environment: 'isolated Docker loopback, ephemeral SQLite, synthetic model and quotas', checks: checks.length, totals, refusedHttp: { modelDenied, quotaDenied, revoked }, cancellation: { upstreamSentTerminal: cancelled.finished, promptTokens: cancelLedger.prompt_tokens, generatedTokens: cancelLedger.completion_tokens, chargedUnits: cancelLedger.quota }, quotaUnits: { seedPerWallet: seed, a: { remaining: finalA.balance, charged: finalA.charged, records: finalA.records.length }, b: { remaining: finalB.balance, charged: finalB.charged, records: finalB.records.length, completedRequest: betaCharge } } }, null, 2))
} finally {
  await upstream.close()
  if (gateway.exitCode === null && !gateway.signalCode) gateway.kill('SIGTERM')
  await Promise.race([stopped, sleep(2000, undefined, { ref: false }).then(() => { if (gateway.exitCode === null && !gateway.signalCode) gateway.kill('SIGKILL') })])
}
