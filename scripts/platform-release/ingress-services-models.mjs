import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { request } from 'node:https'
import { isDeepStrictEqual } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { chat, claude, events, fakeUpstream, gpt, markers, messages, nextToolTurn, observeRequest, payload, readResult, responses, usage } from './native-upstream.mjs'

const relayOrigin = 'http://127.0.0.1:8803'
const managementOrigin = 'http://127.0.0.1:8804'
const api = '/api/platform/v1'
const billing = `${api}/billing-accounts`
const seed = '1000000'
const controlSeed = '1300000'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const quota = /^(?:0|[1-9]\d*)$/u
const quotaPerUnit = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u
const variants = [
  { id: 'messages', family: 'anthropic', upstreamPath: messages, model: claude, opening: 'message_start', terminal: 'message_stop' },
  { id: 'responses', family: 'openai', upstreamPath: responses, model: gpt, opening: 'response.created', terminal: 'response.completed' },
  { id: 'chat', family: 'openrouter', upstreamPath: chat, model: gpt, opening: 'chat.completion.chunk', terminal: '[DONE]' },
]

async function until(label, signal, read, ms = 8000) {
  const deadline = performance.now() + ms
  do {
    signal.throwIfAborted()
    const value = await read()
    if (value) return value
    if (performance.now() < deadline) await delay(80, undefined, { signal })
  } while (performance.now() < deadline)
  throw new Error(`Native fixture deadline: ${label}`)
}

const bearer = token => ({ authorization: `Bearer ${token}` })
const json = (body, extra = {}) => ({ method: 'POST', rawHeaders: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) })
const bridgePath = ({ family, upstreamPath }) => `/api/desktop/gateway/${family}${upstreamPath}`
const providerHeaders = (token, { id }) => id === 'messages' ? { 'x-api-key': token, 'anthropic-version': '2023-06-01' } : bearer(token)
const pathFor = id => {
  assert.match(id, uuid, 'Expected a synthetic organization billing account ID')
  return `/internal/momo/v1/accounts/${encodeURIComponent(id)}`
}

export async function createIngressNativeGateway({ serviceCredential, leakChecks, signal }) {
  const upstream = await fakeUpstream()
  leakChecks.push(upstream.key)
  try {
    assert.match(upstream.url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{1,4}$/u, 'Only the isolated provider socket can be registered')
    const bounded = () => AbortSignal.any([signal, AbortSignal.timeout(5000)])
    async function admin(path, { method = 'GET', body, ticket } = {}) {
      const response = await fetch(relayOrigin + path, { method, redirect: 'error', signal: bounded(),
        headers: { 'content-type': 'application/json', ...(ticket ? bearer(ticket) : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const result = await response.json()
      if (!response.ok || result.success !== true) throw new Error(`Private native ${method} ${path} failed (HTTP ${response.status})`)
      return result.data
    }
    const fresh = await until('virgin PostgreSQL setup', signal, async () => {
      try { return await admin('/api/setup') }
      catch (error) { if (error?.cause?.code === 'ECONNREFUSED' || error?.cause?.code === 'ECONNRESET') return false; throw error }
    }, 16000)
    assert.deepEqual(fresh, { status: false, root_init: false, database_type: 'postgres' }, 'Only a virgin PostgreSQL gateway can be set up')
    const password = randomBytes(18).toString('base64url')
    const username = 'fixtureadmin'
    leakChecks.push(password)
    await admin('/api/setup', { method: 'POST', body: { username, password, confirmPassword: password, SelfUseModeEnabled: false, DemoSiteEnabled: false } })
    const login = await admin('/api/user/login', { method: 'POST', body: { username, password } })
    const ticket = login?.access_token
    assert.ok(typeof ticket === 'string' && ticket.length >= 16, 'Expected private synthetic native administrator authentication')
    leakChecks.push(ticket)
    for (const [name, type, model] of [['fixture-openai', 1, gpt], ['fixture-anthropic', 14, claude]]) {
      await admin('/api/channel/', { method: 'POST', ticket, body: { mode: 'single', channel: { name, type, key: upstream.key, models: model, group: 'default', status: 1, base_url: upstream.url } } })
    }
    await admin('/api/option/', { method: 'PUT', ticket, body: { key: 'RetryTimes', value: '0' } })
    await admin('/api/option/', { method: 'PUT', ticket, body: { key: 'LogConsumeEnabled', value: true } })
    async function readPrivate(path) {
      const response = await fetch(managementOrigin + path, { headers: { ...bearer(serviceCredential), accept: 'application/json' }, redirect: 'error', signal: bounded() })
      assert.equal(response.status, 200, 'Synthetic gateway management read must succeed')
      return response.json()
    }
    async function wallet(accountId) {
      const result = await readPrivate(pathFor(accountId))
      assert.ok(result.external_account_id === accountId && /^[1-9]\d*$/u.test(result.wallet_id), 'Native wallet must match its activated synthetic organization')
      assert.ok(result.quota_source === 'persisted' && result.used_quota_source === 'persisted' && quota.test(result.quota) && quota.test(result.used_quota) && quotaPerUnit.test(result.quota_per_unit), 'Native account must return persisted quota and units')
      return result
    }
    return { serviceCredential, relayOrigin, managementOrigin, upstream, wallet, database: fresh.database_type,
      async rows(accountId) {
        const page = await readPrivate(`${pathFor(accountId)}/usage?limit=50`)
        assert.ok(page.next_cursor === '' && Array.isArray(page.items) && page.items.length < 50, 'Expected complete bounded native usage page')
        return page.items
      },
      async fund(accountId, amount) {
        assert.ok(amount === seed || amount === controlSeed)
        const owned = await wallet(accountId)
        assert.ok(owned.quota === '0' && owned.used_quota === '0', 'Expected a newly activated unfunded native wallet')
        const id = Number(owned.wallet_id)
        assert.ok(Number.isSafeInteger(id))
        await admin('/api/user/manage', { method: 'POST', ticket, body: { id, action: 'add_quota', mode: 'override', value: Number(amount) } })
        const funded = await wallet(accountId)
        assert.ok(funded.wallet_id === owned.wallet_id && funded.quota === amount && funded.used_quota === '0', 'Native quota override must affect only the owned wallet')
        return funded
      },
      close: upstream.close,
    }
  } catch (error) {
    await upstream.close()
    throw error
  }
}

async function edgeStream({ platformOrigin, ca, signal, variant, token, body, inspect, onFrame }) {
  const target = new URL(bridgePath(variant), platformOrigin)
  assert.ok(['https://console.fixture.test:9443', 'https://platform.fixture.test:9443'].includes(target.origin))
  const wire = JSON.stringify(body), started = performance.now()
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)])
  const headers = ['Host', target.host, 'Content-Type', 'application/json', 'Content-Length', String(Buffer.byteLength(wire)), ...Object.entries(providerHeaders(token, variant)).flat()]
  let outgoing
  try {
    const incoming = await new Promise((resolve, reject) => {
      outgoing = request({ hostname: '127.0.0.1', port: 9443, localAddress: '127.0.0.4', servername: target.hostname, ca, agent: false,
        path: target.pathname, method: 'POST', headers, signal: timeout }, resolve)
      outgoing.on('error', reject)
      outgoing.end(wire)
    })
    inspect({ status: incoming.statusCode, headers: incoming.headers })
    assert.match(incoming.headers['content-type'] ?? '', /^text\/event-stream\b/u)
    let text = '', pending = '', bytes = 0, frames = 0
    incoming.setEncoding('utf8')
    for await (const chunk of incoming) {
      bytes += Buffer.byteLength(chunk)
      assert.ok(bytes <= 262144, 'Native TLS fixture stream exceeded its expected size')
      text += chunk
      pending += chunk
      let separator
      while ((separator = /\r?\n\r?\n/u.exec(pending))) {
        const section = pending.slice(0, separator.index)
        pending = pending.slice(separator.index + separator[0].length)
        const data = section.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const value = data === '[DONE]' ? data : JSON.parse(data)
        frames++
        if (onFrame?.(value, Math.round(performance.now() - started)) === 'cancel') {
          outgoing.destroy()
          return { frames }
        }
      }
    }
    assert.ok(!pending.trim() && frames > 1, 'Expected complete TLS SSE frames')
    return { text, frames }
  } finally {
    outgoing?.destroy()
  }
}

function requestIds(response) {
  const momo = response.headers['x-momo-request-id'], native = response.headers['x-oneapi-request-id']
  assert.ok(typeof momo === 'string' && uuid.test(momo) && typeof native === 'string' && /^[A-Za-z0-9_-]{1,96}$/u.test(native) && momo !== native, 'Expected distinct sanitized bridge and native request IDs')
  return { momo, native }
}

function terminal(variant, text) {
  if (variant.id === 'chat') {
    const data = text.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim())
    assert.equal(data.at(-1), '[DONE]')
    assert.equal(data.filter(value => value === '[DONE]').length, 1)
  } else {
    const received = events(text)
    assert.equal(received.at(-1)?.type, variant.terminal)
    assert.equal(received.filter(value => value.type === variant.terminal).length, 1)
  }
}

function observeOpening(variant, value) {
  assert.ok(value && (value.type ?? value.object) === variant.opening, 'Expected an opening application SSE frame before the terminal event')
  if (variant.id === 'chat') assert.ok(value.choices?.some(choice => choice.delta?.role === 'assistant' && choice.finish_reason === null), 'Expected Chat opening choice')
  return variant.opening
}

export async function runIngressNativeCases({ cookie, deviceToken, organizationId, consoleCall, machineCall, qualify, gateway, ca, consoleOrigin, platformOrigin, leakChecks, privatePlatform, readBridgeReceipts, signal }) {
  const headers = { cookie, origin: consoleOrigin }
  const get = { rawHeaders: headers }
  const publicAccount = (id, end = '') => consoleCall(`${billing}/${id}${end}`, get)
  const settled = []
  const traces = new Set()
  let walletA, walletB, accountA, accountB, ledgerBefore, modelToken
  const { upstream } = gateway
  function safe(response) {
    const value = `${JSON.stringify(response.headers)}\n${response.text ?? ''}`
    assert.ok(leakChecks.every(secret => !value.includes(secret)) && !response.headers['set-cookie'], 'Private data appeared on a public model response')
  }

  async function setup(check) {
    const otherOrganization = check(await consoleCall(`${api}/organizations`, json({ name: 'Ingress fixture control organization' }, headers)), 201, 'create an independently billed control organization').value?.organization?.id
    assert.ok(uuid.test(otherOrganization) && otherOrganization !== organizationId, 'Expected a separate control organization')
    const { accounts } = check(await consoleCall(billing, get), 200, 'read organization wallet identities via TLS console').value
    const select = org => {
      const found = accounts.filter(account => account.organizationId === org && account.kind === 'organization' && account.canManage)
      assert.ok(found.length === 1 && uuid.test(found[0].id), 'Expected exactly one managed wallet per synthetic organization')
      return found[0].id
    }
    accountA = select(organizationId)
    accountB = select(otherOrganization)
    assert.notEqual(accountA, accountB)
    async function activate(id, name) {
      const response = await consoleCall(`${billing}/${id}/activate`, json({}, headers))
      check(response, response.value?.operation?.status === 'pending' ? 202 : 200, `activate ${name} wallet through TLS`)
      const ready = await until(`${name} public wallet activation`, signal, async () => {
        const state = await publicAccount(id)
        if (state.status !== 200) throw new Error(`Unexpected ${name} wallet activation state (HTTP ${state.status})`)
        return state.value?.status === 'ready' && state
      })
      check(ready, 200, `read activated ${name} wallet through TLS`)
      assert.ok(ready.value.account?.id === id && ready.value.quota?.remaining === '0', 'Expected the activated unfunded public wallet')
      assert.deepEqual(await gateway.rows(id), [], 'Expected an empty native usage ledger before this run')
    }
    await activate(accountA, 'desktop organization')
    await activate(accountB, 'control organization')
    walletA = await gateway.fund(accountA, seed)
    walletB = await gateway.fund(accountB, controlSeed)
    assert.notEqual(walletA.wallet_id, walletB.wallet_id)
    assert.equal((await privatePlatform('assignment', { organizationId })).assignment, true)
    const session = await until('desktop model key provisioned by the real platform worker', signal, async () => {
      const reply = await machineCall('/api/desktop/session', { rawHeaders: bearer(deviceToken) })
      assert.equal(reply.status, 200, 'Expected desktop session while the platform provisions the model key')
      const token = reply.value?.modelAccessToken
      if (typeof token === 'string' && token.startsWith('omg_') && !leakChecks.includes(token)) leakChecks.push(token)
      return reply.value?.providers?.length === 3 && reply
    }, 16000)
    const ready = check(session, 200, 'desktop session provides a model-purpose credential through TLS')
    modelToken = ready.value.modelAccessToken
    assert.ok(/^omg_[A-Za-z0-9_-]{43}$/u.test(modelToken) && modelToken !== deviceToken)
    assert.deepEqual(ready.value.providers, variants.map(({ family, model }) => ({ id: family, configured: true, models: [model] })))
    const denial = check(await machineCall('/api/desktop/session', { rawHeaders: bearer(modelToken) }), 401, 'model credential is invalid for desktop device session')
    safe(denial)
    assert.equal(denial.value?.error?.code, 'invalid_desktop_token')
    ledgerBefore = (await privatePlatform('ledger-before')).ledger
  }

  async function settlement(variant, ids, completed) {
    assert.ok(!traces.has(ids.momo) && !traces.has(ids.native), 'Model receipts must be unique')
    traces.add(ids.momo); traces.add(ids.native)
    const row = await until(`${variant.id} native settlement`, signal, async () => {
      const matches = (await gateway.rows(accountA)).filter(line => line.request_id === ids.native)
      assert.ok(matches.length <= 1, 'Native request settlement must be unique')
      return matches[0]
    })
    assert.ok(row.model === variant.model && quota.test(row.quota) && BigInt(row.quota) > 0n, 'Native request must settle against the assigned model in the desktop organization wallet')
    for (const value of [row.prompt_tokens, row.completion_tokens]) assert.ok(Number.isSafeInteger(value) && value >= 0, 'Native usage must report measured nonnegative tokens')
    if (completed) assert.deepEqual([row.prompt_tokens, row.completion_tokens], [usage.input, usage.output], 'Real settlement tokens must match the provider SSE usage')
    const receipt = await until(`${variant.id} platform relay receipt`, signal, () => {
      const matches = readBridgeReceipts().filter(receipt => receipt.requestId === ids.momo)
      assert.ok(matches.length <= 1, 'Platform relay must log the request exactly once')
      return matches[0]
    })
    assert.ok(receipt.nativeRequestId === ids.native && receipt.status === 200 && receipt.completed === completed && Number.isFinite(receipt.elapsedMs), 'Edge, bridge, and gateway settlement must identify the same completed or canceled request')
    settled.push(row)
    return { ids, quota: row.quota, inputTokens: row.prompt_tokens, outputTokens: row.completion_tokens, bridgeCompleted: receipt.completed }
  }

  for (const variant of variants) {
    await qualify(`native-${variant.id}-through-tls`, async check => {
      if (variant.id === 'messages') await setup(check)
      assert.ok(modelToken && accountA && ledgerBefore, 'Native account, assignment and desktop fixture must be ready')
      const { upstreamPath: path } = variant
      const base = payload(path, { stream: true, long: true, tools: true })
      assert.ok(Buffer.byteLength(JSON.stringify(base)) > 65536 && observeRequest(path, base).turnCount === 35, 'Expected a 35-turn model body above the ordinary Caddy body limit')
      const denies = [
        ['device credential cannot call models', deviceToken, {}, 401, 'invalid_model_bearer', base],
        ['browser session cannot call models', null, { cookie }, 401, 'invalid_model_bearer', base],
        ['unassigned model cannot reach a provider', modelToken, {}, 403, 'model_not_allowed', { ...base, model: 'fixture-unassigned' }],
      ]
      const beforeDenials = upstream.attempts
      for (const [label, token, extra, status, code, body] of denies) {
        const response = check(await machineCall(bridgePath(variant), json(body, { ...(token ? providerHeaders(token, variant) : {}), ...extra })), status, `${variant.id}: ${label}`)
        safe(response)
        assert.ok(!response.headers['x-oneapi-request-id'] && response.value?.error?.code === code, 'Local denial cannot return a native request ID')
      }
      const deniedProviderAttempts = upstream.attempts - beforeDenials
      assert.equal(deniedProviderAttempts, 0, 'Local denials must precede all provider requests')

      async function exchange(label, body, { tools = false, pause = false, cancel = false } = {}) {
        const before = upstream.calls.length, attempts = upstream.attempts
        let ids, firstFrame, firstFrameMs, disconnectAt
        const result = await edgeStream({ platformOrigin, ca, variant, signal, token: modelToken, body,
          inspect(response) { check(response, 200, `${variant.id}: ${label}`); safe(response); ids = requestIds(response) },
          onFrame(value, elapsed) {
            if (firstFrame) return
            firstFrame = observeOpening(variant, value)
            firstFrameMs = elapsed
            assert.equal(upstream.calls.length, before + 1, 'The TLS frame must have come from one provider socket')
            if (pause) {
              assert.equal(upstream.calls[before]?.finished, false, 'TLS opening frame must precede provider completion')
              assert.equal(upstream.releasePausedStreams(), 1, 'Only the expected provider request may be parked')
            }
            if (cancel) { disconnectAt = performance.now(); return 'cancel' }
          },
        })
        const observed = upstream.calls[before]
        assert.ok(observed?.path === path && observed.model === variant.model && observed.channel === 'backup' && observed.stream && observed.status === 200 && !!firstFrame, 'Expected a single authentic native protocol provider call')
        assert.equal(upstream.attempts, attempts + 1, 'No retries or other provider requests may occur')
        const expected = observeRequest(path, body)
        assert.ok(!observed.semantic.truncated && isDeepStrictEqual(observed.semantic, expected), 'Provider did not receive the complete ordered protocol content')
        let cancellation
        if (cancel) {
          await until(`${variant.id} client socket cancellation reaches provider`, signal, () => observed.closed === true)
          assert.ok(observed.cancelled && !observed.finished, 'Only the abandoned provider stream must close without completing')
          cancellation = { providerClosed: true, providerFinished: false, closeMs: Math.round(performance.now() - disconnectAt) }
        } else {
          assert.ok(observed.finished && !observed.cancelled, 'Expected completed native provider stream')
          safe({ headers: {}, text: result.text })
          readResult(path, result.text, true, tools)
          terminal(variant, result.text)
        }
        const receipt = await settlement(variant, ids, !cancel)
        const semanticSha256 = createHash('sha256').update(JSON.stringify(observed.semantic)).digest('hex')
        return { text: result.text, semantic: observed.semantic, evidence: { ...receipt, firstFrame, firstFrameMs, frames: result.frames,
          requestBytes: Buffer.byteLength(JSON.stringify(body)), turnCount: observed.semantic.turnCount, semanticSha256,
          ...(pause ? { firstFrameBeforeRelease: true } : {}), ...(cancel ? { cancellation } : { terminal: variant.terminal }) } }
      }
      const initial = await exchange('long context and native tool arguments', base, { tools: true })
      assert.equal(initial.semantic.turnCount, 35)
      const next = { ...base, ...nextToolTurn(path, base, initial.text) }
      delete next.tools
      const followup = await exchange('correlated tool result and native terminal stream', next)
      const [call, result] = followup.semantic.turns.flatMap(turn => turn.blocks).filter(block => block.kind === 'call' || block.kind === 'result')
      assert.ok(call?.kind === 'call' && result?.kind === 'result' && isDeepStrictEqual(variant.id === 'responses' ? call.callId : call.id, result.callId), 'Provider must receive the tool result correlated to the original call')
      const pauseBody = payload(path, { stream: true })
      pauseBody[path === responses ? 'input' : 'messages'] = [{ role: 'user', content: markers.pause }]
      const paused = await exchange('opening frame precedes provider release through TLS', pauseBody, { pause: true })
      const canceled = await exchange('active TLS client disconnect reaches provider', payload(path, { stream: true, cancelled: true }), { cancel: true })
      return { initial: initial.evidence, toolResult: followup.evidence, toolResultCorrelated: true, paused: paused.evidence, canceled: canceled.evidence, deniedProviderAttempts }
    })
  }

  await qualify('native-wallet-reconciliation', async check => {
    assert.equal(settled.length, variants.length * 4, 'All completed and canceled token reports must settle')
    assert.ok(upstream.calls.length === settled.length && upstream.attempts === settled.length, 'Every provider attempt must have one settled trace')
    const a = await gateway.wallet(accountA), b = await gateway.wallet(accountB), rowsA = await gateway.rows(accountA)
    assert.deepEqual(b, walletB, 'Unrelated control organization wallet must stay unchanged')
    assert.deepEqual(await gateway.rows(accountB), [], 'Unrelated wallet must have no native usage')
    assert.ok(a.wallet_id === walletA.wallet_id && a.quota_per_unit === walletA.quota_per_unit, 'Settled wallet identity and units must stay fixed')
    assert.ok(rowsA.length === settled.length && new Set(rowsA.map(row => row.request_id)).size === rowsA.length, 'Native row set must match the complete TLS request set and contain no duplicates')
    for (const row of settled) assert.deepEqual(rowsA.find(other => other.request_id === row.request_id), row, 'Native settlement must remain stable')
    const debit = rowsA.reduce((sum, row) => sum + BigInt(row.quota), 0n)
    const remainingDelta = BigInt(walletA.quota) - BigInt(a.quota)
    const usedDelta = BigInt(a.used_quota) - BigInt(walletA.used_quota)
    assert.ok(debit > 0n && remainingDelta === debit && usedDelta === debit, 'PostgreSQL quota decrease and used increase must equal the native usage total')
    const publicWallet = check(await publicAccount(accountA), 200, 'read actual MoMo wallet through TLS after settlement').value
    assert.ok(publicWallet.account?.id === accountA && publicWallet.status === 'ready')
    assert.deepEqual(publicWallet.quota, { remaining: a.quota, remainingSource: 'persisted', used: a.used_quota, usedSource: 'persisted', quotaPerUnit: a.quota_per_unit })
    const page = check(await publicAccount(accountA, '/usage?limit=50'), 200, 'read settled MoMo model usage through TLS').value
    assert.ok(page.source === 'gateway_settled' && page.status === 'ready' && page.quotaPerUnit === a.quota_per_unit && page.nextCursor === null && page.items.length === rowsA.length, 'MoMo usage must identify and expose the complete native settled source')
    for (const row of rowsA) {
      const items = page.items.filter(item => item.requestId === row.request_id)
      assert.ok(items.length === 1 && items[0].id === row.id && items[0].quota === row.quota && items[0].model === row.model && items[0].inputTokens === row.prompt_tokens && items[0].outputTokens === row.completion_tokens, 'Public usage must preserve the exact native request and accounting units')
    }
    const publicControl = check(await publicAccount(accountB, '/usage?limit=50'), 200, 'read unrelated funded MoMo wallet usage through TLS').value
    assert.ok(publicControl.source === 'gateway_settled' && publicControl.status === 'ready' && publicControl.nextCursor === null && publicControl.items.length === 0)
    const ledgerAfter = (await privatePlatform('ledger-after')).ledger
    assert.ok(isDeepStrictEqual(ledgerBefore, ledgerAfter), 'MoMo billing tables must not post a second model debit')
    return { database: gateway.database, source: page.source, walletQuotaSource: a.quota_source, usedQuotaSource: a.used_quota_source,
      debit: debit.toString(), remainingDelta: remainingDelta.toString(), usedDelta: usedDelta.toString(), nativeRows: rowsA.length,
      publicRows: page.items.length, unrelatedQuota: b.quota, unrelatedRows: publicControl.items.length, platformLedgerUnchanged: true, platformTablesChecked: ledgerAfter.length }
  })
}
