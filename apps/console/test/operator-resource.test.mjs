import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { createRenderer, h, nextTick, ref } from 'vue'

const source = await readFile(new URL('../app/composables/useOperatorResource.ts', import.meta.url), 'utf8')
const vueUrl = import.meta.resolve('vue')
const imports = `import { shallowRef, ref, computed, watch, onMounted, onScopeDispose } from ${JSON.stringify(vueUrl)};
function usePlatform() { return globalThis[Symbol.for('momo.operator.resource.fixture')] }
`
const script = stripTypeScriptTypes(imports + source.replaceAll("'~/utils/platform'", JSON.stringify(new URL('../app/utils/platform.ts', import.meta.url).href)), { mode: 'transform' })
const { useOperatorResource } = await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`)
const renderer = createRenderer({ createElement: () => ({}), createText: () => ({}), createComment: () => ({}), insert() {}, remove() {}, setText() {}, setElementText() {}, parentNode: () => null, nextSibling: () => null, patchProp() {} })
const settle = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await nextTick() } }
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }

async function fixture() {
  const session = ref({ user: { id: 'operator-a' }, platformOperator: true }), path = ref('/api/platform/v1/operations/users'), calls = []
  globalThis[Symbol.for('momo.operator.resource.fixture')] = {
    session, scopedOidc: ref(null),
    request: (path, options) => { const wait = deferred(); calls.push({ path, options, ...wait }); return wait.promise },
    invalidateOperatorSession(actorId, status) {
      if (session.value?.user.id === actorId) session.value = status === 401 ? null : { ...session.value, platformOperator: false }
    },
  }
  let resource
  const app = renderer.createApp({ setup() { resource = useOperatorResource(path); return () => h('div') } })
  app.mount({}); await settle()
  return { session, path, calls, resource, close() { app.unmount(); delete globalThis[Symbol.for('momo.operator.resource.fixture')] } }
}

test('operator reads discard a delayed result after target or account changes', async () => {
  const f = await fixture()
  try {
    const first = f.calls[0]; assert.ok(first)
    f.path.value = '/api/platform/v1/operations/organizations'; await settle()
    assert.equal(first.options.signal.aborted, true); assert.equal(f.resource.view.value, null)
    f.calls[1].resolve({ items: ['current'] }); await settle()
    first.resolve({ items: ['obsolete'] }); await settle()
    assert.deepEqual(f.resource.view.value, { items: ['current'] })
    f.session.value = { user: { id: 'operator-b' }, platformOperator: true }; await settle()
    assert.equal(f.resource.view.value, null)
    f.calls[2].resolve({ items: ['operator-b'] }); await settle()
    assert.deepEqual(f.resource.view.value, { items: ['operator-b'] })
  } finally { f.close() }
})

test('operator authority loss clears records and cannot be undone by a late reply', async () => {
  const f = await fixture()
  try {
    f.calls[0].resolve({ items: ['private'] }); await settle()
    assert.ok(f.resource.view.value)
    const refreshing = f.resource.refresh(); await settle()
    const inflight = f.calls[1]
    f.session.value = { ...f.session.value, platformOperator: false }; await settle()
    assert.equal(inflight.options.signal.aborted, true); assert.equal(f.resource.view.value, null)
    inflight.resolve({ items: ['obsolete'] }); await refreshing; await settle()
    assert.equal(f.resource.view.value, null); assert.equal(f.resource.authorized.value, false)
  } finally { f.close() }
})

test('an API denial clears the shared operator authority while ordinary errors remain retryable', async () => {
  const f = await fixture()
  try {
    f.calls[0].reject({ statusCode: 503 }); await settle()
    assert.equal(f.resource.error.value.statusCode, 503); assert.equal(f.resource.authorized.value, true)
    const reading = f.resource.refresh(); await settle()
    f.calls[1].reject({ statusCode: 403 }); await reading; await settle()
    assert.equal(f.session.value.platformOperator, false); assert.equal(f.resource.view.value, null)
    await f.resource.refresh(); assert.equal(f.calls.length, 2)
  } finally { f.close() }
})
