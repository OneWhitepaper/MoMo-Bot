import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, mkdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { ingressServiceClient, runIngressServiceCases } from './ingress-services-cases.mjs'
import { createIngressNativeGateway, runIngressNativeCases } from './ingress-services-models.mjs'
import { ingressServicesVerdict } from './ingress-services-report.ts'

assert.equal(process.platform, 'linux')
assert.equal(process.arch, 'arm64')
assert.equal(process.pid, 1)
assert.equal(process.env.HOME, '/tmp/home')
assert.match(process.env.MOMO_INGRESS_FIXTURE_OWNER ?? '', /^[a-f0-9-]{36}$/u)
const mode = process.argv[2]
assert.ok(mode === 'same' || mode === 'split')
const profile = process.argv[3]
assert.ok(profile === 'routing' || profile === 'native')
const consoleOrigin = 'https://console.fixture.test:9443'
const platformOrigin = mode === 'same' ? consoleOrigin : 'https://platform.fixture.test:9443'
const ca = await readFile('/fixture/tls.crt')
const databasePin = (await readFile('/fixture/postgres-pass','utf8')).trim()
assert.match(databasePin, /^[a-f0-9]{64}$/u)
const secret = () => randomBytes(32).toString('base64url')
const proxySecret = secret(), ingressSecret = secret(), authSecret = secret(), runtimeKey = secret()
const leakChecks = [proxySecret, ingressSecret, authSecret, runtimeKey, databasePin]
const cases = [], processes = [], logs = []
const minimal = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp/home', TMPDIR: '/tmp', NODE_ENV: 'production' }
const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort(new Error('Fixture interrupted')))
let failure, callback, gateway, migrations = []
let cleanupOk = true

function start(label, binary, args, extraEnv, ipc = false) {
  const child = spawn(binary, args, { cwd: '/fixture', env: { ...minimal, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])] })
  const proc = { label, pid: child.pid, child, logged: '', result: null, error: null }
  processes.push(proc)
  const capture = bytes => {
    if (proc.logged.length + bytes.length > 256 * 1024) {
      cleanupOk = false
      controller.abort(new Error(`${label} log limit exceeded`))
      child.kill('SIGTERM')
      return
    }
    proc.logged += bytes.toString('utf8')
  }
  child.stdout.on('data', capture)
  child.stderr.on('data', capture)
  child.once('error', error => { proc.error = error; controller.abort(new Error(`${label} could not start`)) })
  proc.closed = new Promise(resolve => child.once('close', (code, signal) => { proc.result = { code, signal }; resolve() }))
  return proc
}

async function ready(label, check) {
  const deadline = Date.now() + 16_000
  while (Date.now() < deadline) {
    controller.signal.throwIfAborted()
    const dead = processes.find(proc => proc.result || proc.error)
    if (dead) throw new Error(`${dead.label} exited during startup`)
    try { if (await check()) return } catch (error) {
      if (error?.code !== 'ECONNREFUSED' && error?.code !== 'ECONNRESET') throw error
    }
    await delay(100, undefined, { signal: controller.signal })
  }
  throw new Error(`${label} never became ready`)
}

try {
  const routes = await readFile('/proc/net/route', 'utf8')
  assert.ok(routes.trim().split('\n').length === 1, 'Network namespace unexpectedly has an IPv4 route')
  const interfaces = (await readFile('/proc/net/dev', 'utf8')).trim().split('\n').slice(2).map(row => row.trim().split(':')[0])
  assert.ok(interfaces.includes('lo'), 'No loopback interface')
  for (const name of interfaces) {
    assert.match(name, /^[A-Za-z0-9_-]+$/u)
    const flags = Number.parseInt(await readFile(`/sys/class/net/${name}/flags`, 'utf8'), 16)
    assert.ok(Number.isFinite(flags) && (flags & 1) === Number(name === 'lo'), 'Network namespace interface is unexpectedly active')
  }
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    assert.ok(name === 'lo' && addresses?.every(address => address.internal), 'Network namespace has a non-loopback address')
  }
  for (const row of (await readFile('/proc/net/ipv6_route', 'utf8')).trim().split('\n')) {
    if (row) assert.equal(row.trim().split(/\s+/u).at(-1), 'lo', 'Network namespace has a non-loopback IPv6 route')
  }
  await mkdir('/tmp/home', { mode: 0o700 })
  await mkdir('/tmp/mail', { mode: 0o700 })
  const call = ingressServiceClient(ca)
  if (profile === 'native') {
    const serviceCredential = (await readFile('/fixture/native-credential', 'utf8')).trim()
    assert.match(serviceCredential, /^[A-Za-z0-9_-]{43}$/u)
    leakChecks.push(serviceCredential)
    gateway = await createIngressNativeGateway({ serviceCredential, leakChecks, signal: controller.signal })
  }
  const platform = start('platform', process.execPath, ['--experimental-strip-types', '/fixture/ingress-services-platform.mjs', profile], {
    MOMO_PLATFORM_HOST: '127.0.0.1', MOMO_PLATFORM_PORT: '8802', MOMO_PLATFORM_ORIGIN: platformOrigin, MOMO_PLATFORM_CONSOLE_ORIGIN: consoleOrigin,
    MOMO_PLATFORM_AUTH_SECRET: authSecret, MOMO_PLATFORM_RUNTIME_KEY: runtimeKey, MOMO_PLATFORM_RUNTIME_SNAPSHOTS: '1',
    MOMO_PLATFORM_DATABASE_URL: `postgresql://momo_fixture:${databasePin}@127.0.0.1:5432/momo_fixture`, MOMO_PLATFORM_SMTP_URL: 'smtp://127.0.0.1:5998',
    MOMO_PLATFORM_EMAIL_FROM: 'momo-fixture@example.test', MOMO_PLATFORM_TRUSTED_PROXY_PEERS: '127.0.0.1', MOMO_PLATFORM_PROXY_SECRET: proxySecret,
    MOMO_PLATFORM_INGRESS_PEERS: '127.0.0.1', MOMO_PLATFORM_INGRESS_SECRET: ingressSecret,
    ...(gateway ? { MOMO_PLATFORM_GATEWAY_ORIGIN: gateway.managementOrigin, MOMO_PLATFORM_GATEWAY_CREDENTIAL: gateway.serviceCredential,
      MOMO_PLATFORM_GATEWAY_RELAY_ORIGIN: gateway.relayOrigin } : {}),
  }, true)
  await ready('platform', async () => (await call(`${platformOrigin}/api/public/config`, { direct: true })).status === 200)
  migrations = JSON.parse(await readFile('/tmp/migrations.json', 'utf8'))
  assert.ok(migrations.length >= 16 && migrations.every(row => /^\d{4}_[a-z0-9_]+\.sql$/u.test(row.version) && /^[a-f0-9]{64}$/u.test(row.checksum)))
  start('nuxt', process.execPath, ['/fixture/console/server/index.mjs'], { NITRO_HOST: '127.0.0.1', NITRO_PORT: '3001', NUXT_PLATFORM_BASE_URL: 'http://127.0.0.1:8802',
    NUXT_PLATFORM_PROXY_SECRET: proxySecret, NUXT_INGRESS_PEERS: '127.0.0.1', NUXT_INGRESS_SECRET: ingressSecret })
  const sites = mode === 'same' ? consoleOrigin : `${consoleOrigin}, ${platformOrigin}`
  if (!gateway) {
    callback = createServer(async (req, res) => {
      try {
        assert.equal(req.method, 'POST')
        assert.equal(req.url, '/api/momo/payments/zpay/notify')
        assert.ok(!Object.keys(req.headers).some(key => /^(?:authorization|cookie|(?:x-)?forwarded(?:-.*)?|x-momo-.*|x-real-ip|cf-connecting-ip)$/u.test(key)))
        let bytes = 0
        for await (const chunk of req) {
          bytes += chunk.length
          if (bytes > 4096) { res.destroy(); return }
        }
        assert.equal(bytes, 4096)
        res.writeHead(204).end()
      } catch { res.destroy() }
    })
    await new Promise((resolve, reject) => { callback.once('error', reject); callback.listen(5999, '127.0.0.1', resolve) })
  }
  start('caddy', '/fixture/caddy', ['run', '--config', '/fixture/Caddyfile', '--adapter', 'caddyfile'], {
    XDG_CONFIG_HOME: '/tmp/home/config', XDG_DATA_HOME: '/tmp/home/data', MOMO_INGRESS_SITE: sites,
    MOMO_CONSOLE_HOST: new URL(consoleOrigin).hostname,
    MOMO_INGRESS_PAYMENT_CALLBACK_ENABLED: gateway ? 'false' : 'true',
    MOMO_INGRESS_TLS_CERT: '/fixture/tls.crt', MOMO_INGRESS_TLS_KEY: '/fixture/tls.key', MOMO_INGRESS_SECRET: ingressSecret,
    MOMO_PLATFORM_UPSTREAM: '127.0.0.1:8802', MOMO_CONSOLE_UPSTREAM: '127.0.0.1:3001', MOMO_GATEWAY_CALLBACK_UPSTREAM: '127.0.0.1:5999',
  })
  await ready('caddy', async () => (await call(`${consoleOrigin}/login`)).status === 200)
  function privatePlatform(kind, fields = {}) {
    return new Promise((resolve, reject) => {
      const { child } = platform
      const id = randomUUID()
      const timer = setTimeout(() => finish(new Error('Private platform fixture operation deadline')), 8000)
      const done = message => {
        if (message?.id === id) finish(message.error ? new Error(message.error) : undefined, message)
      }
      function finish(error, result) {
        clearTimeout(timer)
        child.off('message', done)
        if (error) reject(error)
        else resolve(result)
      }
      child.on('message', done)
      child.send({ id, kind, ...fields }, error => { if (error) finish(new Error('Private platform fixture channel unavailable')) })
    })
  }
  function readBridgeReceipts() {
    return platform.logged.split('\n').slice(0, -1).filter(line => line.startsWith('{"event":"model_relay",')).map(line => JSON.parse(line))
  }
  await runIngressServiceCases({ call, cases, leakChecks, settings: { mode, consoleOrigin, platformOrigin, proxySecret, ingressSecret },
    bindRuntime: async workspaceId => (await privatePlatform('bind', { workspaceId })).binding,
    ...(gateway ? { runModels: context => runIngressNativeCases({ ...context, gateway, ca, consoleOrigin, platformOrigin, leakChecks, privatePlatform, readBridgeReceipts, signal: controller.signal }) } : {}),
  })
  controller.signal.throwIfAborted()
} catch (error) {
  failure = error instanceof Error ? error.message.slice(0, 140) : 'Fixture startup error'
} finally {
  for (const proc of processes.toReversed()) {
    const { child } = proc
    if (!proc.result) {
      child.kill('SIGTERM')
      const escalate = setTimeout(() => { cleanupOk = false; child.kill('SIGKILL') }, 3500)
      await proc.closed
      clearTimeout(escalate)
    }
    if (leakChecks.some(secret => proc.logged.includes(secret))) cleanupOk = false
    let redacted = proc.logged
    for (const secret of leakChecks) redacted = redacted.replaceAll(secret, '[fixture secret redacted]')
    logs.push({ label: proc.label, pid: proc.pid, ...proc.result, text: redacted })
  }
  if (callback?.listening) {
    await new Promise(resolve => { callback.close(resolve); callback.closeAllConnections() })
  }
  try { await gateway?.close() } catch { cleanupOk = false }
  await rm('/tmp/mail', { recursive: true, force: true })
}
const reason = failure ?? (controller.signal.aborted ? 'Fixture stopped before cleanup completed' : null)
const verdict = ingressServicesVerdict({ failure: reason, cleanupOk, cases, logs }, profile)
function redact(value) { return leakChecks.reduce((text, secret) => text.replaceAll(secret, '[fixture secret redacted]'), value) }
process.stdout.write(`${redact(JSON.stringify({ mode, profile, failure: reason, cases, migrations, logs, ...verdict }))}\n`)
if (verdict.status === 'failed') process.exitCode = 1
