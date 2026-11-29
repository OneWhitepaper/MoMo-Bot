import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FleetJobSummary } from '@momo/platform-contracts'
import { fleetRecoveryIntent, fleetRecoveryReceipt, parseFleetRecoveryIntent } from '../app/utils/operator-fleet-recovery.ts'

const source: FleetJobSummary = {
  id: 'ed40c09f-d4d9-4c66-b0ea-77f638cc590f', hostId: 'cf7e84a3-7657-481f-92ca-f5101c5b16f0',
  workspaceIds: ['0d108625-c450-4482-abdd-d6c3ff5fd57b'], action: 'provision', status: 'recovering',
  phase: 'host_effect_unconfirmed', errorCode: 'effect_unknown', currentWorkspaceId: null,
  canRecover: true, canRollback: false, pendingRecovery: { expectedRevision: 2, sourceObservationSha256: 'a'.repeat(64) },
  createdAt: '2026-11-23T00:00:00.000Z', updatedAt: '2026-11-23T00:01:00.000Z',
}
const requestId = 'd682d2b4-2edc-47a3-bf8b-aa8f63dc75dc'

test('recovery registration uses only the observed source and its exact host, target and revision', () => {
  const intent = fleetRecoveryIntent(source, requestId)
  assert.ok(intent)
  assert.deepEqual(JSON.parse(intent.body), {
    requestId, hostId: source.hostId, action: 'recover', workspaceIds: source.workspaceIds,
    expectedRevision: 2, sourceOperationId: source.id, sourceObservationSha256: 'a'.repeat(64),
  })
  for (const change of [
    { canRecover: false }, { status: 'running' }, { action: 'resume' }, { pendingRecovery: undefined },
    { pendingRecovery: { expectedRevision: 3, sourceObservationSha256: 'a'.repeat(64) } },
    { pendingRecovery: { expectedRevision: 2, sourceObservationSha256: 'not-a-digest' } },
    { workspaceIds: [...source.workspaceIds, requestId] },
  ]) assert.equal(fleetRecoveryIntent({ ...source, ...change } as FleetJobSummary, requestId), null)
})

test('uncertain registration restores the original bytes after delegation hides the recovery hint', () => {
  const intent = fleetRecoveryIntent(source, requestId)
  assert.ok(intent)
  const body = intent.body + ' '
  assert.deepEqual(parseFleetRecoveryIntent(body, { ...source, status: 'failed', canRecover: false, pendingRecovery: undefined }), { ...intent, body })
  assert.equal(fleetRecoveryIntent({ ...source, status: 'failed', canRecover: false, pendingRecovery: undefined }, requestId), null)
})

test('a saved recovery request cannot cross source, host or workspace and cannot gain extra fields', () => {
  const intent = fleetRecoveryIntent(source, requestId)
  assert.ok(intent)
  for (const drift of [{ id: requestId }, { hostId: requestId }, { workspaceIds: [requestId] }]) {
    assert.equal(parseFleetRecoveryIntent(intent.body, { ...source, ...drift }), null)
  }
  for (const drift of [{ expectedRevision: 3 }, { action: 'suspend' }, { sourceObservationSha256: 'b' }, { token: 'forbidden' }]) {
    assert.equal(parseFleetRecoveryIntent(JSON.stringify({ ...JSON.parse(intent.body), ...drift }), source), null)
  }
  assert.equal(parseFleetRecoveryIntent('x'.repeat(2049), source), null)
  assert.equal(parseFleetRecoveryIntent(null, source), null)
})

test('only a matching recovery child receipt can end an uncertain registration', () => {
  const intent = fleetRecoveryIntent(source, requestId)
  assert.ok(intent)
  const child = { id: requestId, hostId: source.hostId, workspaceIds: source.workspaceIds, action: 'recover', status: 'queued', phase: 'queued', errorCode: null }
  assert.deepEqual(fleetRecoveryReceipt(intent, { job: child }), child)
  for (const drift of [{ id: source.id }, { hostId: requestId }, { workspaceIds: [requestId] }, { action: 'provision' }, { status: 'invented' }, { errorCode: {} }]) {
    assert.equal(fleetRecoveryReceipt(intent, { job: { ...child, ...drift } }), null)
  }
})

test('a refused job stays blocked across organization and operator changes until a fresh eligible read', async () => {
  const { readFile } = await import('node:fs/promises')
  const { stripTypeScriptTypes } = await import('node:module')
  const { Window } = await import('happy-dom')
  const window = new Window({ url: 'http://localhost' })
  const dom = ['window', 'document', 'SVGElement', 'Element'] as const
  const originals = new Map(dom.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const key of dom) Object.defineProperty(globalThis, key, { configurable: true, value: key === 'window' ? window : window[key] })
  try {
    const { createApp, h, nextTick, ref, shallowRef } = await import('vue')
    const { compileScript, parse } = await import('vue/compiler-sfc')
    const file = new URL('../app/components/OperatorFleetRecovery.vue', import.meta.url)
    const { descriptor, errors } = parse(await readFile(file, 'utf8'))
    assert.deepEqual(errors, [])
    const code = compileScript(descriptor, { id: 'recovery', inlineTemplate: true }).content
      .replaceAll(/from ['"]vue['"]/g, `from ${JSON.stringify(import.meta.resolve('vue'))}`)
      .replaceAll(/from ['"]~\/utils\/([a-z-]+)['"]/g, (_, name) => `from ${JSON.stringify(new URL(`../app/utils/${name}.ts`, import.meta.url).href)}`)
    const setup = `import { computed, ref, shallowRef, watch, onMounted, onScopeDispose, inject } from ${JSON.stringify(import.meta.resolve('vue'))}; const usePlatform = () => inject('platform'); const sessionStorage = window.sessionStorage;`
    const component = (await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(setup + code, { mode: 'transform' })).toString('base64')}`)).default
    const job = shallowRef(source), organization = ref({ id: 'A' }), session = ref({ user: { id: 'operator' }, platformOperator: true })
    const posts: string[] = []
    const app = createApp({ render: () => h(component, { job: job.value }) })
    app.provide('platform', { session, scopedOidc: ref(null), organization, request: { raw: async (_: string, options: { body: string }) => { posts.push(options.body); throw { statusCode: 409 } } } })
    app.component('UButton', { setup: (_, { slots }) => () => h('button', slots.default?.()) })
    const root = window.document.createElement('main'), action = () => root.querySelector('button')
    app.mount(root as unknown as Element)
    try {
      assert.ok(action()); action()!.click(); await nextTick(); await nextTick()
      assert.match(root.textContent, /请刷新后再试/); assert.equal(posts.length, 1)
      for (const id of ['B', 'A']) { organization.value = { id }; await nextTick(); assert.equal(action() !== null, false, `refused snapshot under organization ${id}`) }
      for (const id of ['another', 'operator']) { session.value = { user: { id }, platformOperator: true }; await nextTick(); assert.equal(action() !== null, false) }
      assert.equal(posts.length, 1)
      job.value = { ...source, canRecover: false }; await nextTick(); assert.equal(action() !== null, false)
      job.value = { ...source }; await nextTick(); assert.ok(action()); action()!.click(); await nextTick()
      assert.equal(posts.length, 2); assert.notEqual(JSON.parse(posts[0]!).requestId, JSON.parse(posts[1]!).requestId)
    } finally { app.unmount() }
  } finally {
    for (const key of dom) { const old = originals.get(key); if (old) Object.defineProperty(globalThis, key, old); else Reflect.deleteProperty(globalThis, key) }
    await window.happyDOM.close()
  }
})
