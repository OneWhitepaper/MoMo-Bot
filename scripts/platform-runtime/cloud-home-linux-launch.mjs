import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { readlink, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { lookup } from 'node:dns/promises'
import { networkInterfaces } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { watchOwnedRuntimeInput } from './cloud-home-linux-launch-input.mjs'

assert.equal(process.platform, 'linux')
const input = watchOwnedRuntimeInput(process.stdin)
const { signal } = input
for (const event of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(event, input.cancel)
const config = await input.configuration
assert.match(config.directory, /^\/opt\/momo-h5-[a-f0-9-]+\/(?:home|team)$/u)
assert.equal(config.env.OMB_DATA_DIR, config.directory)
assert.equal(config.env.OMB_CLOUD_SECRETS_FD, '3')

let child, closed, stopWork, onAbort
function stop() {
  return stopWork ??= (async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }, 8000)
      try { await closed } finally { clearTimeout(timer) }
    }
    console.log(JSON.stringify({ stopped: true, pid: child?.pid ?? null, launcherPid: process.pid }))
    input.close()
  })()
}

try {
  signal.throwIfAborted()
  const privateValues = Object.values(config.secrets)
  const relay = new URL(config.env.MOMO_CLOUD_HOME_PLATFORM_ORIGIN)
  const resolved = await lookup(relay.hostname, { all: true })
  const { boxRefusal } = await import(join(config.package, 'dist-server/bot-box/egress-gate.js'))
  assert.deepEqual(resolved, [{ address: '11.77.0.2', family: 4 }]); assert.equal(await boxRefusal({ host: relay.hostname, port: Number(relay.port) }, resolved), null)
  const runtimeAddresses = Object.values(networkInterfaces()).flat().map(value => value.address).sort(); assert.equal(runtimeAddresses.includes('11.77.0.2'), false)
  const redact = bytes => privateValues.reduce((value, key) => value.replaceAll(key, '[fixture credential]'), String(bytes)).replace(/\b(?:mch_|mchm_|omb_sess_|sk-)[A-Za-z0-9_-]{20,}/gu, '[fixture credential]')
  for (const path of Object.values(config.env)) if (typeof path === 'string' && path.startsWith(config.directory + '/')) {
    signal.throwIfAborted(); await mkdir(path, { recursive: true, mode: 0o700 })
  }
  signal.throwIfAborted()
  await writeFile(join(config.directory, 'config.json'), '{"features":{"smartSetupChoices":false},"instances":{}}', { mode: 0o600 })
  const observer = 'data:text/javascript,' + encodeURIComponent("const original=globalThis.fetch;globalThis.fetch=async(input,init)=>{const u=new URL(typeof input==='string'?input:input.url??input);try{const r=await original(input,init);if(u.pathname.startsWith('/api/cloud/'))console.error(JSON.stringify({event:'fixture-cloud-fetch',path:u.pathname,status:r.status}));return r}catch(e){console.error(JSON.stringify({event:'fixture-fetch-error',host:u.hostname,path:u.pathname,code:e.cause?.code??'error'}));throw e}}")
  signal.throwIfAborted()
  child = spawn(process.execPath, ['--import', observer, join(config.package, 'dist-server/index.js')], { env: config.env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] })
  let spawnFailed = false
  closed = new Promise(done => child.once('close', done))
  child.once('error', () => { spawnFailed = true })
  onAbort = addAbortListener(signal, () => { void stop().catch(() => {}) })
  assert.ok(child.pid)
  console.log(JSON.stringify({ spawned: true, pid: child.pid, launcherPid: process.pid }))
  child.stdio[3].on('error', () => {})
  child.stdio[3].end(JSON.stringify(config.secrets))
  child.stdout.on('data', value => process.stderr.write(redact(value)))
  child.stderr.on('data', value => process.stderr.write(redact(value)))
  const deadline = Date.now() + 30_000
  for (;;) {
    signal.throwIfAborted()
    if (spawnFailed || child.exitCode !== null || child.signalCode !== null) throw new Error('Packaged Cloud runtime exited before health')
    const health = await fetch(`http://127.0.0.1:${config.env.OMB_PORT}/api/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]) })
      .then(response => response.json()).catch(() => null)
    signal.throwIfAborted()
    if (health?.pid === child.pid) {
      const launcherNetworkNamespace = await readlink('/proc/self/ns/net'), runtimeNetworkNamespace = await readlink(`/proc/${child.pid}/ns/net`)
      signal.throwIfAborted()
      console.log(JSON.stringify({ ready: true, pid: child.pid, launcherPid: process.pid, launcherNetworkNamespace, runtimeNetworkNamespace,
        resolved, runtimeAddresses, unmodifiedEgressRefusal: null })); break
    }
    assert.ok(Date.now() < deadline, 'Packaged Cloud health timeout')
    await delay(100, undefined, { signal })
  }
  await closed
} catch (error) {
  if (!signal.aborted) throw error
} finally {
  onAbort?.[Symbol.dispose]()
  await stop()
}
