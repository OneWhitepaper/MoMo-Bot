import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertPublic, validateMetadata } from './fixture.ts'
import { createManagedDesktopClient, createManagedDesktopRelay, createManagedDesktopStore } from '../../electron/managed-desktop.mjs'

let metadataPath, metadata, base
export async function requireDeletedStore(store, file) {
  assert.equal((await store.read()) === null, true, 'Disconnected credential store must read null')
  await assert.rejects(stat(file), { code: 'ENOENT' }, 'Disconnected credential file must be absent')
  return { storeReadNull: true, grantFileAbsent: true }
}
export function assertBrowserProof(proof, expected) {
  assert.equal(proof.ownerId, expected.ownerId, 'Browser proof owner changed')
  assert.equal(proof.sourceSha256, expected.sourceSha256, 'Browser harness changed')
  assert.equal(proof.receiptSha256, expected.receiptSha256, 'Browser receipt changed')
  assert.deepEqual(proof.inputBinding, expected.inputBinding, 'Browser proof producer or served build changed; rerun in a fresh fixture')
}
export function osStageEvidence(receipt, identity) {
  if (!receipt || receipt.ownerId !== identity.ownerId || receipt.attemptId !== identity.attemptId || receipt.pid !== identity.pid || !Array.isArray(receipt.stages)) return { lastObservedStage: 'unknown', availabilityReturned: null }
  return { lastObservedStage: receipt.stages.at(-1) ?? 'unknown', availabilityReturned: receipt.stages.includes('availability-returned'), ...(typeof receipt.available === 'boolean' ? { available: receipt.available } : {}) }
}
export async function writeOsStage(file, identity, stages, available) {
  const temporary = `${file}.${identity.pid}.tmp`
  const value = { ...identity, stages, ...(typeof available === 'boolean' ? { available } : {}) }
  assertPublic(value)
  await writeFile(temporary, JSON.stringify(value), { mode: 0o600 })
  await rename(temporary, file)
}
export async function control(action, input, method = 'POST') {
  const response = await fetch(`${base}/${action}`, { method, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(input ?? {}) } : {}), signal: AbortSignal.timeout(100_000) })
  assert.equal(response.status, 200, `Owned fixture action ${action}`)
  const result = await response.json()
  assertPublic(result)
  if (result?.error) throw new Error(result.error)
  return result
}
const record = async (file, value) => { assertPublic(value); await writeFile(join(metadata.evidenceDirectory, file), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 }) }
async function until(check, label, timeout = 30_000) {
  const end = Date.now() + timeout
  do { const result = await check(); if (result) return result; await delay(100) } while (Date.now() < end)
  throw new Error(`Timed out waiting for ${label}`)
}

async function electronMain(osOnly = false) {
  const { app, BrowserWindow, safeStorage, utilityProcess } = await import('electron')
  const profile = join(metadata.evidenceDirectory, 'home', osOnly ? 'electron-os' : 'electron-synthetic')
  await mkdir(profile, { recursive: true, mode: 0o700 })
  app.setName(`MoMo A5 ${osOnly ? 'OS' : 'Synthetic'} ${metadata.ownerId}`)
  app.setPath('userData', profile)
  app.commandLine.appendSwitch('disable-background-networking')
  const attemptId = osOnly ? process.argv[4] : null
  if (osOnly) assert.match(attemptId ?? '', /^[a-f0-9-]{36}$/)
  const osIdentity = { ownerId: metadata.ownerId, attemptId, pid: process.pid }
  const stageFile = join(metadata.evidenceDirectory, `os-storage-stage-${attemptId}.json`), stages = []
  const milestone = async (stage, available) => { stages.push(stage); await writeOsStage(stageFile, osIdentity, stages, available) }
  if (osOnly) await milestone('electron-starting')
  await app.whenReady()
  if (osOnly) {
    await milestone('electron-ready')
    await milestone('availability-started')
    const available = await safeStorage.isAsyncEncryptionAvailable()
    await milestone('availability-returned', available)
    const backend = process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : process.platform
    assert.equal(available && backend !== 'basic_text', true, 'OS encryption unavailable: synthetic encryption is not OS evidence')
    const encryption = { available: async () => available, encrypt: value => safeStorage.encryptStringAsync(value), decrypt: value => safeStorage.decryptStringAsync(value) }
    const file = join(profile, 'company-connection.bin')
    const store = createManagedDesktopStore({ file, encryption })
    const token = `omd_${randomBytes(32).toString('base64url')}`
    await milestone('encryption-started', available)
    await store.write({ token })
    await milestone('encryption-completed', available)
    assert.equal((await readFile(file)).includes(Buffer.from(token)), false)
    await milestone('decryption-started', available)
    assert.deepEqual(await store.read(), { token })
    await milestone('decryption-completed', available)
    const fileMode = (await stat(file)).mode & 0o777
    await milestone('deletion-started', available)
    await store.write(null)
    const deletion = await requireDeletedStore(store, file)
    await milestone('deletion-observed', available)
    await record('os-storage.json', { accepted: true, ...osIdentity, ...deletion, stages, lane: 'actual-disposable-electron-os-safeStorage', available, backend, fileMode, encryptedRoundTrip: true, plaintextAbsent: true, forgotten: true, pid: process.pid, versions: process.versions, profile })
    app.quit(); return
  }
  const keyFile = join(profile, 'synthetic-key')
  const key = await readFile(keyFile).catch(async error => { if (error.code !== 'ENOENT') throw error; const generated = randomBytes(32); await writeFile(keyFile, generated, { mode: 0o600 }); return generated })
  const encryption = {
    available: async () => true,
    encrypt: async value => { const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, nonce); return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]) },
    decrypt: async value => { const cipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12)); cipher.setAuthTag(value.subarray(-16)); return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()]).toString('utf8') },
  }
  const file = join(profile, 'company-connection.bin'), store = createManagedDesktopStore({ file, encryption })
  const relay = createManagedDesktopRelay()
  const utility = utilityProcess.fork(join(metadata.evidenceDirectory, 'home', 'utility.mjs'), [], { serviceName: 'MoMo A5 isolated runtime', env: { PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.HOME, TMPDIR: process.env.HOME, OMB_DATA_DIR: join(metadata.evidenceDirectory, 'home', 'runtime'), OMB_DISABLE_MODEL_MANIFEST_FETCH: '1', OMB_DISABLE_ANNOUNCEMENTS: '1' }, stdio: 'pipe' })
  const utilityPending = new Map()
  let utilityReady
  const ready = new Promise(resolve => { utilityReady = resolve })
  const logs = []
  for (const stream of [utility.stdout, utility.stderr]) stream?.on('data', chunk => { assertPublic(String(chunk)); logs.push(String(chunk)) })
  utility.on('message', message => {
    if (relay.receive(utility, message)) return
    if (message.type === 'acceptance:ready') utilityReady(message)
    if (message.type === 'acceptance:result') { const pending = utilityPending.get(message.requestId); utilityPending.delete(message.requestId); if (message.error) pending?.reject(new Error(message.error)); else pending?.resolve(message.result) }
    if (message.type === 'acceptance:first-frame') void control('release-streams').then(result => { assert.equal(result.released, 1) })
  })
  utility.on('exit', () => { relay.rejectProcess(utility); for (const pending of utilityPending.values()) pending.reject(new Error('Owned utility exited')); utilityPending.clear() })
  const utilityCall = (type, input = {}) => new Promise((resolve, reject) => { const requestId = randomUUID(); utilityPending.set(requestId, { resolve, reject }); utility.postMessage({ type: `acceptance:${type}`, requestId, ...input }) })
  const utilityInfo = await Promise.race([ready, delay(15_000).then(() => { throw new Error('Real utility process did not initialize') })])
  const preload = join(profile, 'preload.cjs'), html = join(profile, 'renderer.html')
  await writeFile(preload, `const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('desktopFixture',{onState:callback=>ipcRenderer.on('fixture:state',(_event,state)=>callback(state))});\n`, { mode: 0o600 })
  await writeFile(html, `<!doctype html><meta charset="utf-8"><title>MoMo A5 isolated renderer</title><body><p id="state">signed-out</p><script>window.fixtureFrames=[];window.desktopFixture.onState(state=>{window.fixtureFrames.push(state);localStorage.setItem('fixture-state',JSON.stringify(state));document.getElementById('state').textContent=state.status})</script>`, { mode: 0o600 })
  const window = new BrowserWindow({ show: false, webPreferences: { preload, contextIsolation: true, sandbox: true } })
  await window.loadFile(html)
  const frames = [], network = []
  let client
  const makeClient = () => createManagedDesktopClient({ store, platform: process.platform, deviceName: '验证工作站', appVersion: '1.2.3',
    applyConnection: connection => relay.send(utility, connection), applyPolicy: policy => relay.sendPolicy(utility, policy), migrateIdentity: identity => relay.sendIdentity(utility, identity),
    openBrowser: async url => { assert.equal(new URL(url).origin, metadata.platformOrigin) },
    fetch: async (url, input) => { assert.equal(new URL(url).origin, metadata.platformOrigin); const response = await fetch(url, input); network.push({ path: new URL(url).pathname, method: input.method, status: response.status }); return response },
    onState: state => { assertPublic(state); frames.push(state); window.webContents.send('fixture:state', state) },
  })
  client = makeClient(); await client.start()
  await control('desktop/ready', { pid: process.pid, utility: utilityInfo, profile, versions: process.versions })
  let ended = false
  try {
    while (!ended) {
      const command = await control('desktop/next', undefined, 'GET')
      if (!command) { await delay(75); continue }
      let result
      try {
        const input = command.input ?? {}
        if (command.action === 'begin') result = await client.begin({ portalOrigin: metadata.platformOrigin })
        else if (command.action === 'state') result = client.state()
        else if (command.action === 'refresh') result = await client.refresh()
        else if (command.action === 'disconnect') {
          const state = await client.disconnect(); assert.equal(state.status, 'signed-out')
          result = { ...state, ...await requireDeletedStore(store, file) }
        }
        else if (command.action === 'restart-client') { client.close(); await relay.send(utility, null); client = makeClient(); result = await client.start() }
        else if (command.action === 'probe') result = await utilityCall('probe', input)
        else if (command.action === 'backup') result = await utilityCall('backup')
        else if (command.action === 'inspect') {
          const receipt = await utilityCall('inspect')
          const renderer = await window.webContents.executeJavaScript('({frames:window.fixtureFrames,storage:{...localStorage}})')
          assertPublic(renderer); assertPublic(frames); assertPublic(logs); assertPublic(network)
          let encryptedStore = false, fileMode = null
          if (client.connection()) { const saved = await store.read(); const bytes = await readFile(file); assert.equal(bytes.includes(Buffer.from(saved.token)), false); assert.equal(bytes.includes(Buffer.from(client.connection().token)), false); encryptedStore = true; fileMode = (await stat(file)).mode & 0o777 }
          result = { ...receipt, encryptedStore, fileMode, rendererFrameCount: renderer.frames.length, rendererStorageHasNoSecret: true, mainFrameCount: frames.length, utilityLogsHaveNoSecret: true }
        } else if (command.action === 'boundaries') {
          const saved = await store.read(), connection = client.connection(); assert.ok(saved && connection)
          const statuses = {}
          for (const [name, token, path, method] of [['desktop-on-model', saved.token, '/api/desktop/gateway/openai/v1/responses', 'POST'], ['model-on-session', connection.token, '/api/desktop/session', 'GET'], ['desktop-on-account', saved.token, '/api/platform/v1/session', 'GET'], ['model-on-account', connection.token, '/api/platform/v1/session', 'GET']]) {
            const response = await fetch(metadata.platformOrigin + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify({ model: 'gpt-4o', input: 'synthetic' }) } : {}) }); statuses[name] = response.status; await response.body?.cancel(); assert.equal(response.status, 401)
          }
          result = statuses
        } else if (command.action === 'close') { ended = true; result = { closed: true } }
        else throw new Error('Unknown acceptance command')
        assertPublic(result)
        await control('desktop/result', { id: command.id, result })
      } catch (error) { const message = error instanceof Error ? error.message : 'Desktop command failed'; assertPublic(message); await control('desktop/result', { id: command.id, error: message }) }
    }
  } finally {
    client.close(); await control('desktop/stopped').catch(() => {}); await relay.send(utility, null).catch(() => {}); await utilityCall('close').catch(() => {}); utility.kill(); window.destroy()
    await record(`electron-${process.pid}.json`, { frames, network, utilityLogs: logs, utilityPid: utilityInfo.pid, pid: process.pid, versions: process.versions, profile, encryptionLane: 'synthetic-aes-256-gcm', realUtilityRelay: true })
    app.quit()
  }
}

async function orchestrate() {
  assert.equal(process.argv.length, 3)
  const { default: electron } = await import('electron')
  const env = { PATH: process.env.PATH, HOME: join(metadata.evidenceDirectory, 'home'), USERPROFILE: join(metadata.evidenceDirectory, 'home'), TMPDIR: join(metadata.evidenceDirectory, 'home') }
  const commands = [], receipts = []
  const call = async (action, input) => { const reply = await control('desktop/call', { action, input }); if (reply.error) throw new Error(reply.error); return reply.result }
  const start = (command, args, childEnv) => {
    commands.push({ command, args }); const child = spawn(command, args, { cwd: fileURLToPath(new URL('../..', import.meta.url)), env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    const output = []; child.stdout.on('data', chunk => { assertPublic(String(chunk)); output.push(String(chunk)); process.stdout.write(String(chunk)) }); child.stderr.on('data', chunk => { assertPublic(String(chunk)); output.push(String(chunk)); process.stdout.write(String(chunk)) })
    return { child, exited: once(child, 'exit'), output }
  }
  let desktop = start(electron, [fileURLToPath(import.meta.url), '--electron', metadataPath], env)
  try {
    await until(async () => (await control('desktop/ready', undefined, 'GET')).ready, 'actual Electron utility/client startup')
    const browserScript = fileURLToPath(new URL('./browser-qa.mjs', import.meta.url))
    const browserSha = createHash('sha256').update(await readFile(browserScript)).digest('hex')
    const receiptFile = join(metadata.evidenceDirectory, 'browser.json'), proofFile = join(metadata.evidenceDirectory, 'browser-proof.json')
    const inputBinding = await control('input-binding', undefined, 'GET')
    assert.deepEqual(inputBinding, metadata.inputBinding)
    const proof = await readFile(proofFile, 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error })
    const restoredState = await call('state')
    let browser = { output: [] }
    if (proof && proof.sourceSha256 === browserSha) {
      assertBrowserProof(proof, { ownerId: metadata.ownerId, sourceSha256: browserSha, receiptSha256: createHash('sha256').update(await readFile(receiptFile)).digest('hex'), inputBinding })
      assert.equal(JSON.parse(await readFile(receiptFile, 'utf8')).status, 'passed')
      if (restoredState.status !== 'connected' || proof.deviceId !== restoredState.deviceId) {
        await call('disconnect'); assert.equal((await call('begin')).status, 'connecting')
        browser = start(process.execPath, [browserScript, metadataPath], { ...env, OMB_A5_APPROVE_ONLY: '1', ...(process.env.OMB_VERIFY_PLAYWRIGHT ? { OMB_VERIFY_PLAYWRIGHT: process.env.OMB_VERIFY_PLAYWRIGHT } : {}), ...(process.env.OMB_VERIFY_BROWSER_CHROME ? { OMB_VERIFY_BROWSER_CHROME: process.env.OMB_VERIFY_BROWSER_CHROME } : {}) })
        const [browserCode] = await browser.exited; assert.equal(browserCode, 0, browser.output.join(''))
        receipts.push({ case: 'real-new-device-reapproval-with-unchanged-browser-source', previousDeviceId: proof.deviceId, deviceId: (await call('state')).deviceId })
      }
      receipts.push({ case: 'unchanged-browser-receipt-reused', ...proof })
    } else {
      browser = start(process.execPath, [browserScript, metadataPath], { ...env, ...(process.env.OMB_VERIFY_PLAYWRIGHT ? { OMB_VERIFY_PLAYWRIGHT: process.env.OMB_VERIFY_PLAYWRIGHT } : {}), ...(process.env.OMB_VERIFY_BROWSER_CHROME ? { OMB_VERIFY_BROWSER_CHROME: process.env.OMB_VERIFY_BROWSER_CHROME } : {}) })
      const [browserCode] = await browser.exited; assert.equal(browserCode, 0, browser.output.join(''))
      assert.deepEqual(await control('input-binding', undefined, 'GET'), inputBinding)
      await record('browser-proof.json', { ownerId: metadata.ownerId, sourceSha256: browserSha, inputBinding, receiptSha256: createHash('sha256').update(await readFile(receiptFile)).digest('hex'), deviceId: (await call('state')).deviceId })
    }
    await until(async () => { const value = await call('refresh'); return value.status === 'connected' && value.providers.filter(provider => provider.configured).length === 3 }, 'actual provisioned company model catalog')
    const osAttemptId = randomUUID()
    const os = start(electron, [fileURLToPath(import.meta.url), '--os-storage', metadataPath, osAttemptId], env)
    const osIdentity = { ownerId: metadata.ownerId, attemptId: osAttemptId, pid: os.child.pid }
    const readOsStage = async () => osStageEvidence(await readFile(join(metadata.evidenceDirectory, `os-storage-stage-${osAttemptId}.json`), 'utf8').then(JSON.parse).catch(error => { if (error.code === 'ENOENT') return null; throw error }), osIdentity)
    const osExit = await Promise.race([os.exited, delay(15_000, null)])
    const osStorageAccepted = osExit?.[0] === 0
    if (osStorageAccepted) {
      const osReceipt = JSON.parse(await readFile(join(metadata.evidenceDirectory, 'os-storage.json'), 'utf8'))
      assert.equal(osReceipt.accepted, true); assert.equal(osReceipt.pid, osIdentity.pid); assert.equal(osReceipt.attemptId, osIdentity.attemptId); assert.equal(osReceipt.ownerId, osIdentity.ownerId)
      assert.equal(osReceipt.storeReadNull, true); assert.equal(osReceipt.grantFileAbsent, true); assert.equal(osReceipt.encryptedRoundTrip, true)
    }
    if (osExit && !osStorageAccepted) await record('os-storage.json', { lane: 'actual-disposable-electron-os-safeStorage', accepted: false, ...osIdentity, ...await readOsStage(), exitCode: osExit[0], reason: 'Actual OS safeStorage process failed; see this exact isolated Electron process output', output: os.output, processStopped: true, syntheticEvidenceSeparate: true })
    if (!osExit) {
      os.child.kill('SIGTERM')
      if (!await Promise.race([os.exited.then(() => true), delay(5000, false)])) { os.child.kill('SIGKILL'); await os.exited }
      await record('os-storage.json', { lane: 'actual-disposable-electron-os-safeStorage', accepted: false, ...osIdentity, ...await readOsStage(), reason: 'Actual OS safeStorage subprocess exceeded the 15 second fixture deadline', processStopped: true, syntheticEvidenceSeparate: true })
      console.log('OS safeStorage subprocess deadline reached; its independent lane remains unaccepted')
    }
    let state = await call('state'); assert.equal(state.status, 'connected'); const originalDevice = state.deviceId
    const inspect = await call('inspect'); assert.equal(inspect.ids.length, 5); assert.equal(inspect.fileMode, 0o600); receipts.push({ case: 'real-relay-registry-secrecy', ...inspect }, { case: 'actual-encrypted-workspace-backup', ...await call('backup') })
    await call('close'); await desktop.exited;
    desktop = start(electron, [fileURLToPath(import.meta.url), '--electron', metadataPath], env);
    await until(async () => (await control('desktop/ready', undefined, 'GET')).ready, 'replacement Electron process startup');
    const restarted = await call('state'); assert.equal(restarted.deviceId, originalDevice); assert.equal(restarted.status, 'connected'); receipts.push({ case: 'encrypted-process-restart', deviceId: originalDevice, replacementPid: desktop.child.pid })
    receipts.push({ case: 'purpose-boundaries-main', statuses: await call('boundaries') }, { case: 'purpose-boundaries-platform', ...await control('boundaries') })
    const { messages, responses, chat, payload, nextToolTurn, readResult, cacheUsage, markers, observeRequest } = await import('../platform-gateway/upstream.mjs')
    const paths = { anthropic: messages, openai: responses, openrouter: chat }
    const beforeLedger = await control('ledger')
    const nativeBefore = await control('usage')
    const probe = async (provider, body, mode) => {
      const reply = await call('probe', { provider, body, mode })
      const observation = (await control('usage')).calls.at(-1)
      assert.deepEqual(observation.semantic, observeRequest(paths[provider], body), 'Full request must arrive at the actual native provider socket')
      return { ...reply, semantic: observation.semantic, firstFrameBeforeRelease: mode === 'pause' }
    }
    const completed = []
    for (const [provider, path] of Object.entries(paths)) {
      let body = payload(path, { stream: true, tools: true })
      for (let round = 0; round < 2; round++) {
        const reply = await probe(provider, body); readResult(path, reply.text, true, true); completed.push({ provider, case: `tool-round-${round + 1}`, ...reply, text: undefined }); body = { ...body, ...nextToolTurn(path, body, reply.text, `synthetic output ${round + 1}`) }
      }
      delete body.tools
      let reply = await probe(provider, body); readResult(path, reply.text, true); completed.push({ provider, case: 'tool-results-complete', ...reply, text: undefined })
      body = payload(path, { stream: true, long: true }); reply = await probe(provider, body); readResult(path, reply.text, true); assert.ok(reply.requestBytes > 65536); completed.push({ provider, case: '35-turn-long-history', ...reply, text: undefined })
      body = payload(path, { stream: true }); body[provider === 'openai' ? 'input' : 'messages'] = [{ role: 'user', content: markers.cache }]
      reply = await probe(provider, body); assert.equal(cacheUsage(path, reply.text), 4); completed.push({ provider, case: 'cache-token-4', ...reply, text: undefined })
      body[provider === 'openai' ? 'input' : 'messages'] = [{ role: 'user', content: markers.pause }]
      reply = await probe(provider, body, 'pause'); readResult(path, reply.text, true); completed.push({ provider, case: 'first-frame-before-release', ...reply, text: undefined })
      for (const mode of ['stop', 'disconnect']) {
        body[provider === 'openai' ? 'input' : 'messages'] = [{ role: 'user', content: markers.cancel }]
        reply = await probe(provider, body, mode); assert.equal(reply.cancelled, true)
        await until(async () => (await control('usage')).calls.at(-1)?.closed, 'cancellation reaches actual provider')
        completed.push({ provider, case: mode, ...reply, text: undefined })
      }
      await control('failover', { enabled: true })
      const beforeAttempts = (await control('usage')).calls.length
      try { body[provider === 'openai' ? 'input' : 'messages'] = [{ role: 'user', content: markers.failover }]; reply = await probe(provider, body); const attempts = (await control('usage')).calls.slice(beforeAttempts); assert.deepEqual(attempts.map(({ channel, status }) => ({ channel, status })), [{ channel: 'primary', status: 503 }, { channel: 'backup', status: 200 }]); completed.push({ provider, case: 'native-failover', ...reply, attempts, text: undefined }) } finally { await control('failover', { enabled: false }) }
    }
    const usage = await until(async () => { const value = await control('usage'); return completed.every(reply => value.usage.items.some(row => row.requestId === reply.nativeRequestId)) ? value : false }, 'actual native usage linkage')
    for (const reply of completed) { const row = usage.usage.items.find(row => row.requestId === reply.nativeRequestId); assert.ok(BigInt(row.quota) >= 0n); if (!reply.cancelled) assert.ok(BigInt(row.quota) > 0n); receipts.push({ ...reply, usage: row }) }
    const charged = completed.reduce((sum, reply) => sum + BigInt(usage.usage.items.find(row => row.requestId === reply.nativeRequestId).quota), 0n)
    assert.equal(BigInt(nativeBefore.usage.wallet.quota) - BigInt(usage.usage.wallet.quota), charged)
    assert.deepEqual(usage.other, nativeBefore.other)
    assert.equal(usage.other.items.length, 0)
    receipts.push({ case: 'native-only-wallet-reconciliation', charged: charged.toString(), walletBefore: nativeBefore.usage.wallet.quota, walletAfter: usage.usage.wallet.quota, otherWalletUnchanged: true, otherWalletUsageRows: 0 })
    const priorAttempts = usage.calls.length
    await assert.rejects(() => call('probe', { provider: 'openai', body: { model: 'unassigned-fixture-model', input: 'synthetic' } }), /not enabled/)
    assert.equal((await control('usage')).calls.length, priorAttempts)
    await control('fund', { quota: '0' })
    try { await assert.rejects(() => call('probe', { provider: 'openai', body: payload(responses) }), /Company model unavailable \(402:insufficient_quota\)/); assert.equal((await control('usage')).calls.length, priorAttempts) } finally { await control('fund', { quota: usage.usage.wallet.quota }) }
    receipts.push({ case: 'unassigned-model-and-native-exhaustion', noUpstreamAttempt: true, nativeQuotaStatus: 402 })
    const afterLedger = await control('ledger'); assert.deepEqual(afterLedger, beforeLedger); receipts.push({ case: 'platform-zero-extra-debits', unchangedLedgerTables: Object.keys(beforeLedger), nativeRows: completed.length })
    await record('desktop-flow-progress.json', { status: 'native-protocols-and-billing-passed', receipts })
    await control('assignment', { withdraw: true })
    await assert.rejects(() => call('probe', { provider: 'openai', body: payload(responses) }), /Company model unavailable \((401|403|503):/)
    receipts.push({ case: 'cached-model-rejected-immediately-after-assignment-withdrawal', beforeDesktopRefresh: true })
    await call('refresh'); receipts.push({ case: 'withdrawn-catalog-applied', ...await call('inspect') })
    await control('assignment', { withdraw: false }); await until(async () => (await call('refresh')).providers.filter(provider => provider.configured).length === 3, 'restored actual native catalog before platform suspension')
    await control('outage', { enabled: true })
    try {
      state = await call('refresh'); assert.equal(state.status, 'unavailable')
      await assert.rejects(() => call('probe', { provider: 'openai', body: payload(responses) }), /Company model unavailable \(network\)/)
      const local = await call('inspect'); assert.equal(local.personalAndLocalRetained, true); assert.equal(local.personalAndLocalTurns, 2); receipts.push({ case: 'real-platform-process-suspended', state: state.status, ...local })
    } finally { await control('outage', { enabled: false }) }
    assert.equal((await call('refresh')).status, 'connected')
    for (const mutation of ['demotion', 'removal', 'device-revoke']) {
      if (mutation === 'demotion') assert.equal((await control('member', { role: 'admin' })).status, 204)
      else if (mutation === 'removal') assert.equal((await control('member', { remove: true })).status, 204)
      else assert.equal((await control('revoke', { deviceId: (await call('state')).deviceId })).status, 200)
      await assert.rejects(() => call('probe', { provider: 'openai', body: payload(responses) }), /Company model unavailable \(401:/)
      assert.equal((await call('refresh')).status, 'reauth-required')
      const retained = await call('inspect'); assert.deepEqual(retained.ids, ['personal', 'local']); receipts.push({ case: mutation, immediateRequestRejected: true, ...retained })
      if (mutation !== 'device-revoke') {
        await call('disconnect'); await control('restore-member')
        const next = await call('begin')
        const reapproval = await fetch(`${metadata.consoleOrigin}/api/platform/v1/session`); await reapproval.body?.cancel()
        const browserAgain = start(process.execPath, [fileURLToPath(new URL('./browser-qa.mjs', import.meta.url)), metadataPath], { ...env, OMB_A5_APPROVE_ONLY: '1', ...(process.env.OMB_VERIFY_PLAYWRIGHT ? { OMB_VERIFY_PLAYWRIGHT: process.env.OMB_VERIFY_PLAYWRIGHT } : {}), ...(process.env.OMB_VERIFY_BROWSER_CHROME ? { OMB_VERIFY_BROWSER_CHROME: process.env.OMB_VERIFY_BROWSER_CHROME } : {}) })
        assert.equal(next.status, 'connecting'); const [code] = await browserAgain.exited; assert.equal(code, 0, browserAgain.output.join(''))
        await until(async () => { const value = await call('refresh'); return value.status === 'connected' && value.providers.filter(provider => provider.configured).length === 3 }, 'reapproved actual Electron client with native catalog')
      }
    }
    const disconnected = await call('disconnect')
    assert.equal(disconnected.status, 'signed-out'); assert.equal(disconnected.storeReadNull, true); assert.equal(disconnected.grantFileAbsent, true)
    receipts.push({ case: 'disconnect-clears-store', state: disconnected.status, storeReadNull: disconnected.storeReadNull, grantFileAbsent: disconnected.grantFileAbsent })
    assert.deepEqual(await control('input-binding', undefined, 'GET'), inputBinding)
    await call('close'); const [desktopCode] = await desktop.exited; assert.equal(desktopCode, 0, desktop.output.join(''))
    await record('desktop-flow.json', { status: osStorageAccepted ? 'passed' : 'partial-os-storage-unaccepted', osStorageAccepted, commands, receipts, browserOutput: browser.output, desktopOutput: desktop.output, osOutput: os.output, encryptionLanesSeparate: true })
    console.log(`PASS actual Electron client/relay/registry/browser/native lanes; OS safeStorage accepted=${osStorageAccepted}; evidence ${metadata.evidenceDirectory}`)
    if (!osStorageAccepted) process.exitCode = 2
  } finally {
    await control('outage', { enabled: false }).catch(() => {})
    if (desktop.child.exitCode === null && desktop.child.signalCode === null) { if ((await control('desktop/ready', undefined, 'GET')).ready) await call('close').catch(() => {}); else desktop.child.kill('SIGTERM'); if (!await Promise.race([desktop.exited.then(() => true), delay(5000, false)])) desktop.child.kill('SIGKILL') }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2]
  metadataPath = mode?.startsWith('--') ? process.argv[3] : mode
  assert.ok(metadataPath && isAbsolute(metadataPath), 'Supply only an absolute fixture.json from the foreground launcher')
  metadata = validateMetadata(JSON.parse(await readFile(metadataPath, 'utf8')))
  assert.equal((await stat(metadataPath)).mode & 0o077, 0)
  base = `${metadata.runtimeOrigin}/${metadata.ownerId}`
  if (mode === '--electron' || mode === '--os-storage') void electronMain(mode === '--os-storage').catch(async error => { console.error(error); const { app } = await import('electron'); app.exit(1) })
  else await orchestrate()
}
