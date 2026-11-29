import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFile, mkdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { request } from 'node:https'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.platform, 'linux')
assert.equal(process.pid, 1)
assert.match(process.env.MOMO_INGRESS_FIXTURE_OWNER ?? '', /^[0-9a-f-]{36}$/u)
assert.equal(process.env.HOME, '/tmp/home')
await mkdir('/tmp/home', { mode: 0o700 })
const ca = await readFile('/fixture/tls.crt')
const secret = 'synthetic-ingress-fixture-' + 'x'.repeat(32)
const records = []
const receipts = []
let cancelled = false
let resolveStream
const streamClosed = new Promise(resolve => { resolveStream = resolve })

async function backend(kind) {
  const server = createServer(async (req, res) => {
    try {
      let bytes = 0
      for await (const chunk of req) bytes += chunk.length
      const event = { kind, target: req.url, method: req.method, bytes, headers: req.headers }
      records.push(event)
      if (req.headers['x-fixture-receipt'] === '1') res.setHeader('referrer-policy', 'same-origin')
      if (req.headers['x-fixture-stream'] === '1') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"fixture":true}\n\n')
        const tick = setInterval(() => res.write(': keepalive\n\n'), 250)
        res.on('close', () => { clearInterval(tick); cancelled = true; resolveStream() })
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ kind, bytes, address: req.headers['x-momo-ingress-ip'] ?? null,
        proof: req.headers['x-momo-ingress-secret'] === secret, targetDigest: createHash('sha256').update(req.url).digest('hex') }))
    } catch { res.destroy() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, address: `127.0.0.1:${server.address().port}` }
}

const servers = []
let caddy
let exited
let output = ''
let startupFailure
const caddyExits = []
function capture(bytes) {
  if (output.length + bytes.length > 256 * 1024) { startupFailure = new Error('Caddy fixture log limit'); caddy?.kill('SIGTERM'); return }
  output += bytes.toString('utf8')
}

function call(path, { method = 'GET', headers = {}, bytes = 0, source = '127.0.0.2', host = 'console.fixture.test:9443', servername = 'console.fixture.test' } = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = request({ hostname: '127.0.0.1', port: 9443, servername, ca,
      path, method, localAddress: source, agent: false, timeout: 5000,
      headers: { host, ...headers, ...(bytes ? { 'content-length': String(bytes) } : {}) } }, incoming => {
      const chunks = []
      incoming.on('data', chunk => chunks.push(chunk))
      incoming.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: incoming.statusCode, headers: incoming.headers, body: text.startsWith('{') ? JSON.parse(text) : null })
      })
      incoming.on('error', reject)
    })
    outgoing.on('timeout', () => outgoing.destroy(new Error('Fixture request deadline')))
    outgoing.on('error', reject)
    outgoing.end(bytes ? Buffer.alloc(bytes, 0x20) : undefined)
  })
}

async function stopCaddy() {
  if (!caddy) return
  if (caddy.exitCode === null) {
    caddy.kill('SIGTERM')
    if (!await Promise.race([exited.then(() => true), delay(2000, false)])) { caddy.kill('SIGKILL'); await exited }
  }
  caddyExits.push({ pid: caddy.pid, code: caddy.exitCode, signal: caddy.signalCode })
  assert.equal(caddy.exitCode, 0)
  assert.equal(caddy.signalCode, null)
  caddy = undefined
}

async function startCaddy(platform, console, callback, callbackEnabled) {
  startupFailure = undefined
  caddy = spawn('/fixture/caddy', ['run', '--config', '/fixture/Caddyfile', '--adapter', 'caddyfile'], {
    env: { PATH: '/usr/bin:/bin', HOME: '/tmp/home', XDG_CONFIG_HOME: '/tmp/home/config', XDG_DATA_HOME: '/tmp/home/data',
      MOMO_INGRESS_SITE: 'https://console.fixture.test:9443, https://platform.fixture.test:9443', MOMO_CONSOLE_HOST: 'console.fixture.test', MOMO_INGRESS_TLS_CERT: '/fixture/tls.crt', MOMO_INGRESS_TLS_KEY: '/fixture/tls.key',
      MOMO_PLATFORM_UPSTREAM: platform.address, MOMO_CONSOLE_UPSTREAM: console.address, MOMO_GATEWAY_CALLBACK_UPSTREAM: callback.address,
      MOMO_INGRESS_SECRET: secret, ...(callbackEnabled === undefined ? {} : { MOMO_INGRESS_PAYMENT_CALLBACK_ENABLED: callbackEnabled }) }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  caddy.stdout.on('data', capture); caddy.stderr.on('data', capture)
  caddy.on('error', error => { startupFailure = error })
  exited = once(caddy, 'exit')
  const deadline = Date.now() + 5000
  for (;;) {
    if (startupFailure) throw startupFailure
    try { assert.equal((await call('/')).status, 200); break }
    catch (error) { if (Date.now() >= deadline || caddy.exitCode !== null) throw error; await delay(50) }
  }

}

try {
  const platform = await backend('platform'); servers.push(platform.server)
  const console = await backend('console'); servers.push(console.server)
  const callback = await backend('callback'); servers.push(callback.server)
  for (const enabled of [undefined, 'false', '', 'TRUE', 'invalid']) {
    await startCaddy(platform, console, callback, enabled)
    const count = records.length
    for (const [host, servername] of [['console.fixture.test:9443', 'console.fixture.test'], ['platform.fixture.test:9443', 'platform.fixture.test']]) {
      for (const method of ['GET', 'POST']) assert.equal((await call('/api/momo/payments/zpay/notify?sign=DisabledCallbackSecretSentinel', { host, servername, method, bytes: method === 'POST' ? 4097 : 0 })).status, 404)
    }
    assert.equal(records.length, count)
    await stopCaddy()
  }
  receipts.push({ case: 'callback-is-local-404-unless-explicitly-enabled', passed: true })
  await startCaddy(platform, console, callback, 'true')

  const sentinels = { forwarded: 'for=198.51.100.1', 'x-forwarded-for': '198.51.100.2, 198.51.100.3',
    'x-real-ip': '198.51.100.4', 'cf-connecting-ip': '198.51.100.5', 'x-momo-ingress-ip': '198.51.100.6',
    'x-momo-ingress-secret': 'ForgedIngressSecretSentinel', 'x-momo-client-ip': '198.51.100.7',
    'x-momo-proxy-secret': 'ForgedProxySecretSentinel', 'x-momo-console-authority': 'attacker.invalid' }
  for (const source of ['127.0.0.2', '127.0.0.3']) {
    const reply = await call('/api/public/config', { source, headers: sentinels })
    assert.equal(reply.status, 200); assert.equal(reply.body.kind, 'platform')
    assert.equal(reply.body.address, source); assert.equal(reply.body.proof, true)
    const observed = records.at(-1).headers
    for (const name of Object.keys(sentinels).filter(name => !['x-momo-ingress-ip', 'x-momo-ingress-secret'].includes(name))) assert.equal(observed[name], undefined)
  }
  receipts.push({ case: 'two-real-loopback-socket-sources-and-overwritten-proof', passed: true })

  for (const path of ['/connect', '/enroll', '/people?workspace=fixture', '/slack?workspace=fixture&bot=fixture', '/api/platform/v1/session',
    '/api/desktop/enrollment', '/api/desktop/session', '/api/handoff/consume', '/api/platform/v1/runtime/self', '/api/cloud/momo/v1/self/roster']) {
    const response = await call(path)
    assert.equal(response.status, 200)
    assert.equal(response.body.kind, ['/connect', '/enroll', '/people?workspace=fixture', '/slack?workspace=fixture&bot=fixture', '/api/platform/v1/session'].includes(path) ? 'console' : 'platform')
  }
  for (const path of ['/enroll?code=fixture-code', '/people?workspace=fixture', '/slack?workspace=fixture&bot=fixture']) {
    const response = await call(path, { host: 'platform.fixture.test:9443', servername: 'platform.fixture.test' })
    assert.equal(response.status, 200)
    assert.equal(response.body.kind, 'platform')
    assert.equal(records.at(-1).target, path)
    assert.equal(records.at(-1).headers.host, 'platform.fixture.test:9443')
    assert.equal((await call(path)).body.kind, 'console')
  }
  receipts.push({ case: 'console-pages-and-split-origin-canonical-entries', passed: true })
  for (const path of ['/internal/momo/v1/recharge/cases', '/api/internal/momo/workspace-console', '/api/momo/private', '/api/user/self',
    '/api/subscription/admin', '/api/channel/', '/api/gateway/fixture/openai/v1/unknown']) assert.equal((await call(path)).status, 404)
  assert.equal((await call('/', { headers: { connection: 'Upgrade', upgrade: 'websocket' } })).status, 404)
  assert.equal((await call('/', { host: 'wrong.fixture.test' })).status, 421)
  receipts.push({ case: 'explicit-route-families-and-private-websocket-denial', passed: true })

  const receipt = await call('/billing/recharge/11111111-1111-4111-8111-111111111111?account=22222222-2222-4222-8222-222222222222', { headers: { 'x-fixture-receipt': '1' } })
  assert.equal(receipt.headers['referrer-policy'], 'same-origin')
  receipts.push({ case: 'console-receipt-retains-its-native-form-origin-policy', passed: true })

  const model = '/api/desktop/gateway/openai/v1/responses'
  const settings = '/api/platform/v1/workspaces/11111111-1111-4111-8111-111111111111/settings'
  for (const [path, method, limit] of [['/api/auth/sign-in/email-otp', 'POST', 65536], [settings, 'PATCH', 524288],
    ['/api/platform/v1/operations/brand-templates', 'POST', 524288], [model, 'POST', 33554432]]) {
    const accepted = await call(path, { method, bytes: limit })
    assert.equal(accepted.status, 200); assert.equal(accepted.body.bytes, limit)
    assert.equal((await call(path, { method, bytes: limit + 1 })).status, 413)
  }
  assert.equal((await call(settings, { method: 'POST', bytes: 65537 })).status, 413)
  receipts.push({ case: '64KiB-management-512KiB-specific-settings-32MiB-model-bounds', passed: true })

  await new Promise((resolve, reject) => {
    const outgoing = request({ hostname: '127.0.0.1', port: 9443, servername: 'console.fixture.test', ca,
      path: model, method: 'POST', headers: { host: 'console.fixture.test:9443', 'x-fixture-stream': '1' }, agent: false }, incoming => {
      incoming.once('data', bytes => {
        try { assert.ok(bytes.toString('utf8').includes('data:')); incoming.destroy(); outgoing.destroy(); resolve() }
        catch (error) { reject(error) }
      })
      incoming.on('error', () => {})
    })
    outgoing.setTimeout(3000, () => outgoing.destroy(new Error('SSE first chunk deadline')))
    outgoing.on('error', reject); outgoing.end()
  })
  await Promise.race([streamClosed, delay(3000).then(() => { throw new Error('SSE backend was not cancelled') })])
  assert.equal(cancelled, true)
  receipts.push({ case: 'SSE-first-chunk-and-downstream-disconnect', passed: true })

  const callbackTarget = '/api/momo/payments/zpay/notify?sign=CallbackQuerySecretSentinel&param=%2B%252B+a'
  const reply = await call(callbackTarget, { headers: { ...sentinels, cookie: 'CallbackCookieSentinel', authorization: 'Bearer CallbackAuthorizationSentinel' } })
  assert.equal(reply.status, 200); assert.equal(reply.body.kind, 'callback')
  assert.equal(records.at(-1).target, callbackTarget)
  for (const name of ['authorization', 'cookie', ...Object.keys(sentinels)]) assert.equal(records.at(-1).headers[name], undefined)
  callback.server.closeAllConnections(); await new Promise(resolve => callback.server.close(resolve))
  assert.equal((await call(callbackTarget)).status, 502)
  await delay(50)
  for (const value of ['CallbackQuerySecretSentinel', 'CallbackCookieSentinel', 'CallbackAuthorizationSentinel', 'ForgedIngressSecretSentinel', 'ForgedProxySecretSentinel']) assert.ok(!output.includes(value))
  receipts.push({ case: 'raw-callback-query-and-error-log-redaction', passed: true })
} finally {
  for (const server of servers) {
    server.closeAllConnections()
    if (server.listening) await new Promise(resolve => server.close(resolve))
  }
  await stopCaddy()
}
process.stdout.write(JSON.stringify({ status: 'passed', receipts, caddyExits,
  caddyBinarySha256: createHash('sha256').update(await readFile('/fixture/caddy')).digest('hex'),
  caddyfileSha256: createHash('sha256').update(await readFile('/fixture/Caddyfile')).digest('hex'),
  limits: 'Uses isolated echo backends. It does not certify Nuxt, platform authentication, native models or payment settlement.' }) + '\n')
