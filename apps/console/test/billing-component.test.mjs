import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { compileScript, parse } from 'vue/compiler-sfc'
import { createRenderer, defineComponent, h, nextTick, ref, shallowRef, Suspense } from 'vue'

const fixtures = Symbol.for('momo.billing.component.fixture')
const vueUrl = import.meta.resolve('vue')
const source = await readFile(new URL('../app/components/BillingKeys.vue', import.meta.url), 'utf8')
const { descriptor } = parse(source)
const compiled = compileScript(descriptor, { id: 'billing-component-regression', inlineTemplate: true }).content
const imports = `import { ref, shallowRef, computed, watch, onBeforeUnmount, onMounted } from ${JSON.stringify(vueUrl)};
function usePlatform() { return globalThis[Symbol.for('momo.billing.component.fixture')].platform }
function useBillingResource(name) { return globalThis[Symbol.for('momo.billing.component.fixture')].resources[name] }
function setTimeout(callback) { return globalThis[Symbol.for('momo.billing.component.fixture')].schedule(callback) }
function clearTimeout(id) { globalThis[Symbol.for('momo.billing.component.fixture')].cancel(id) }
`
const script = stripTypeScriptTypes(imports + compiled.replaceAll(/from ['"]vue['"]/g, `from ${JSON.stringify(vueUrl)}`).replaceAll("'~/utils/billing'", JSON.stringify(new URL('../app/utils/billing.ts', import.meta.url).href)).replaceAll("'~/utils/platform'", JSON.stringify(new URL('../app/utils/platform.ts', import.meta.url).href)), { mode: 'transform' })
const BillingKeys = (await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`)).default

function node(tag, text = '') { return { tag, text, props: {}, children: [], parent: null } }
function remove(child) { if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1); child.parent = null }
const renderer = createRenderer({
  createElement: tag => node(tag), createText: text => node('#text', text), createComment: text => node('#comment', text),
  insert(child, parent, anchor) { remove(child); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, child); child.parent = parent },
  remove, setText(element, text) { element.text = text }, setElementText(element, text) { element.children = []; element.text = text },
  parentNode: element => element.parent, nextSibling: element => element.parent?.children[element.parent.children.indexOf(element) + 1] ?? null,
  patchProp(element, name, _previous, value) { element.props[name] = value },
})
function find(root, predicate) { if (predicate(root)) return root; for (const child of root.children) { const found = find(child, predicate); if (found) return found } return null }
function text(root) { return root.tag === '#comment' ? '' : root.text + root.children.map(text).join('') }
async function settle() { for (let index = 0; index < 8; index++) { await Promise.resolve(); await nextTick() } }

async function mount() {
  const timers = new Map()
  let timerId = 0
  let nextOperationStatus = 'available'
  let nextKeyStatus = 'active'
  let ack = async () => {}
  let copy = async () => {}
  let ackCalls = 0
  const operation = { id: 'operation-fixture', kind: 'create_key', status: 'succeeded', keyId: 'key-fixture', errorCode: null, createdAt: '2026-11-21T09:30:00Z', deliveryStatus: 'available' }
  const key = { id: 'key-fixture', name: '隔离组件测试', models: ['model'], createdAt: operation.createdAt, expiresAt: '2030-01-01T00:00:00Z', remainingQuota: '100', quotaSource: 'persisted', usedQuota: '0', usedQuotaSource: 'persisted', status: 'active' }
  const keyData = shallowRef({ status: 'ready', items: [key], nextCursor: null })
  const operationData = shallowRef({ operations: [operation] })
  const resource = (data, refresh) => ({ data, pending: ref(false), error: ref(null), ready: Promise.resolve(), refresh })
  globalThis[fixtures] = {
    platform: { session: ref({ user: { id: 'creator-fixture' } }), request: async path => {
      if (path.endsWith('/delivery')) return { keyId: key.id, secret: 'synthetic-component-secret', expiresAt: new Date(Date.now() + 60000).toISOString() }
      if (path.endsWith('/acknowledge')) { ackCalls++; return ack() }
      return { operation: { ...operation, deliveryStatus: nextOperationStatus } }
    } },
    resources: {
      keys: resource(keyData, async () => { keyData.value = { ...keyData.value, items: [{ ...key, status: nextKeyStatus }] } }),
      operations: resource(operationData, async () => { operationData.value = { operations: [{ ...operation, deliveryStatus: nextOperationStatus }] } }),
    },
    schedule(callback) { const id = ++timerId; timers.set(id, callback); return id }, cancel(id) { timers.delete(id) },
  }
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: () => copy() } } })
  const root = node('root')
  const app = renderer.createApp({ render: () => h(Suspense, null, { default: () => h(BillingKeys, { account: { id: 'account-fixture', kind: 'personal', organizationId: null, name: '测试', canManage: true }, canManage: true, models: { status: 'ready', items: [{ id: 'model', name: 'model' }], nextCursor: null } }) }) })
  for (const name of ['UButton', 'UAlert', 'UFormField', 'UInput', 'USelect', 'ResourceState']) {
    app.component(name, defineComponent({ inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h(name === 'UButton' ? 'button' : 'div', attrs, slots.default?.()) }))
  }
  app.mount(root)
  await settle()
  function button(label) { const result = find(root, element => element.tag === 'button' && text(element) === label); assert.ok(result, `Missing button ${label}`); return result }
  async function click(label) { await button(label).props.onClick(); await settle() }
  return {
    root, click, button, hasSecret: () => !!find(root, element => element.props.id === 'key-secret'), message: () => text(root), timers,
    acknowledgementCount: () => ackCalls,
    setAck(callback) { ack = callback }, setCopy(callback) { copy = callback },
    operationStatus(status) { nextOperationStatus = status }, keyStatus(status) { nextKeyStatus = status },
    async expire() { for (const [id, callback] of timers) { timers.delete(id); callback() } await settle() },
    close() { app.unmount(); if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator); else delete globalThis.navigator; delete globalThis[fixtures] },
  }
}

test('mounted key delivery clears plaintext and deadline after recovered acknowledgement', async () => {
  const fixture = await mount()
  try {
    await fixture.click('领取密钥')
    assert.equal(fixture.hasSecret(), true)
    fixture.setAck(async () => { fixture.operationStatus('acknowledged'); throw new Error('response lost after commit') })
    await fixture.click('复制并确认交付')
    assert.equal(fixture.hasSecret(), true)
    await fixture.click('检查结果')
    assert.equal(fixture.hasSecret(), false)
    assert.equal(fixture.timers.size, 0)
    assert.match(fixture.message(), /已确认交付/)
    await fixture.expire()
    assert.doesNotMatch(fixture.message(), /交付窗口已过期/)
  } finally { fixture.close() }
})

test('mounted delivery clears when refreshed key metadata confirms another manager revoked it', async () => {
  const fixture = await mount()
  try {
    await fixture.click('领取密钥')
    fixture.keyStatus('revoked')
    await fixture.click('刷新密钥')
    assert.equal(fixture.hasSecret(), false)
    assert.equal(fixture.timers.size, 0)
    assert.match(fixture.message(), /已确认撤销/)
  } finally { fixture.close() }
})

test('mounted delivery clears pending revocation and unavailable metadata without claiming acknowledged', async () => {
  for (const status of ['revocation_pending', 'unavailable']) {
    const fixture = await mount()
    try {
      await fixture.click('领取密钥')
      fixture.operationStatus(status)
      await fixture.click('检查结果')
      assert.equal(fixture.hasSecret(), false, status)
      assert.equal(fixture.timers.size, 0)
      assert.doesNotMatch(fixture.message(), /已确认交付/)
    } finally { fixture.close() }
  }
})

test('delivery deadline prevents delayed clipboard completion from acknowledging or replacing expiry state', async () => {
  const fixture = await mount()
  try {
    await fixture.click('领取密钥')
    let copied
    fixture.setCopy(() => new Promise(resolve => { copied = resolve }))
    const copying = fixture.button('复制并确认交付').props.onClick()
    await fixture.expire()
    copied()
    await copying
    await settle()
    assert.equal(fixture.hasSecret(), false)
    assert.equal(fixture.acknowledgementCount(), 0)
    assert.match(fixture.message(), /交付窗口已过期/)
  } finally { fixture.close() }
})

test('delivery deadline prevents delayed acknowledgement completion from replacing expiry state', async () => {
  const fixture = await mount()
  try {
    await fixture.click('领取密钥')
    let acknowledged
    fixture.setAck(() => new Promise(resolve => { acknowledged = resolve }))
    const copying = fixture.button('复制并确认交付').props.onClick()
    await settle()
    assert.equal(fixture.acknowledgementCount(), 1)
    await fixture.expire()
    acknowledged()
    await copying
    await settle()
    assert.equal(fixture.hasSecret(), false)
    assert.match(fixture.message(), /交付窗口已过期/)
    assert.doesNotMatch(fixture.message(), /密钥已复制，交付已确认/)
  } finally { fixture.close() }
})
