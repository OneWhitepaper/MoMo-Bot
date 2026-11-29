import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, copyFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { runDocker } from './docker.mjs'

const { values } = parseArgs({ options: { binary: { type: 'string' } } })
const baseline = JSON.parse(await readFile(new URL('../../deploy/gateway/baseline.json', import.meta.url), 'utf8'))
const dir = await mkdtemp(join(tmpdir(), 'momo-gateway-'))
const binary = join(dir, 'new-api')
const name = `momo-gateway-${randomUUID()}`
const owner = randomUUID()
async function inspectOwned(target) {
  const format = '{{.Id}} {{.Name}} {{index .Config.Labels "dev.momo.fixture"}} {{index .Config.Labels "dev.momo.fixture.owner"}}'
  let result
  try {
    result = await runDocker(['container', 'inspect', '--format', format, target], { timeout: 8000 })
  } catch (error) {
    if (/No such (object|container):/i.test(error.stderr ?? '')) return null
    throw Error(`Could not inspect ${target}: ${error.stderr?.trim() || error.message}`, { cause: error })
  }
  const [id, currentName, kind, currentOwner] = result.trim().split(' ')
  if (!/^[a-f0-9]{64}$/.test(id) || currentName !== `/${name}` || kind !== 'gateway' || currentOwner !== owner) {
    throw Error(`Refusing to remove container without this fixture's identity: ${target}`)
  }
  return id
}
async function removeOwnedContainer(interrupted) {
  let id = await inspectOwned(name)
  const deadline = interrupted ? Date.now() + 5000 : Date.now()
  while (id === null && Date.now() < deadline) {
    await delay(200); id = await inspectOwned(name)
  }
  if (id) {
    let failure
    try { await runDocker(['container', 'rm', '-f', id], { timeout: 15000 }) }
    catch (error) { failure = error }
    if (await inspectOwned(id)) throw Error(`Fixture still exists: ${name} (${id}). ${failure?.stderr?.trim() ?? ''}`, { cause: failure })
  }
  console.error(`Fixture container ${name} is absent.`)
}
const probes = fileURLToPath(new URL('./', import.meta.url))
const baselinePath = fileURLToPath(new URL('../../deploy/gateway/baseline.json', import.meta.url))
const stop = new AbortController()
let attempted = false, finishedRun = false
const interrupt = () => stop.abort()
process.on('SIGINT', interrupt)
process.on('SIGTERM', interrupt)
try {
  const machine = (await runDocker(['info', '--format', '{{.OSType}}/{{.Architecture}}'], { signal: stop.signal, timeout: 10_000 })).trim()
  const arch = ({ 'linux/aarch64': 'arm64', 'linux/arm64': 'arm64', 'linux/x86_64': 'amd64', 'linux/amd64': 'amd64' })[machine]
  const asset = baseline.linux[arch]
  if (!asset) throw Error(`No verified Linux gateway binary for Docker daemon ${machine}`)
  if (values.binary) {
    await copyFile(resolve(values.binary), binary)
  } else {
    const url = `https://github.com/${baseline.repository}/releases/download/${baseline.tag}/${asset.file}`
    console.error(`Downloading ${asset.file} (${asset.bytes} bytes)...`)
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15 * 60_000)])
    const response = await fetch(url, { signal })
    if (!response.ok || !response.body) throw Error(`Official release download failed: HTTP ${response.status}`)
    await pipeline(response.body, createWriteStream(binary, { flags: 'wx' }), { signal })
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(binary)) hash.update(chunk)
  if ((await stat(binary)).size !== asset.bytes || hash.digest('hex') !== asset.sha256) {
    throw Error(`Release asset failed size or SHA-256 verification: ${asset.file}`)
  }
  await chmod(binary, 0o555)
  stop.signal.throwIfAborted()
  const args = [ 'run', '--rm', '--init', '--name', name, '--label', 'dev.momo.fixture=gateway', '--label', `dev.momo.fixture.owner=${owner}`,
    '--platform', `linux/${arch}`, '--network', 'none', '--read-only', '--user', '1000:1000', '--cap-drop=ALL',
    '--security-opt', 'no-new-privileges', '--pids-limit', '256', '--tmpfs', '/work:rw,noexec,nosuid,nodev,size=512m,mode=1777',
    '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777', '--workdir', '/work', '--env', 'HOME=/work',
    '--mount', `type=bind,source=${binary},target=/fixture/new-api,readonly`,
    '--mount', `type=bind,source=${probes},target=/probe,readonly`,
    '--mount', `type=bind,source=${baselinePath},target=/fixture/baseline.json,readonly`,
    baseline.fixtureImage, 'node', '/probe/qualify.mjs' ]
  attempted = true
  await runDocker(args, { signal: stop.signal, timeout: 240_000, inherit: true })
  finishedRun = true
} finally {
  if (attempted) {
    try { await removeOwnedContainer(!finishedRun) }
    catch (error) { process.exitCode = 1; console.error(`Could not confirm cleanup for ${name}: ${error.message}`) }
  }
  await rm(dir, { recursive: true, force: true })
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
}
