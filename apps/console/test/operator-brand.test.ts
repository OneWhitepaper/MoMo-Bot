import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BrandTemplateTarget } from '@momo/platform-contracts'
import { brandIntentForStorage, brandIntentPath, brandReceiptMatches, buildBrandTemplateInput, isOperatorPage, parseStoredBrandIntent, templateApplicationStatus, type BrandIntent } from '../app/utils/operator-console.ts'

const requestId = '9ffcea37-18a5-41ee-8313-96a694df7c46'
const templateId = '51616798-79f3-4332-a70c-ae43053bc599'
const workspaceId = 'b39c9993-c016-469f-9f6a-b2104d625bc0'
const organizationId = '68298a19-fd50-4961-81d4-ad51506cfa98'
const image = 'https://private-fixture.example.test/logo.png'

test('brand operations use stable selectors and never persist a draft or an image', () => {
  const edit = { scope: 'brand-template.revise', requestId, templateId, expectedHeadRevision: 2, ...buildBrandTemplateInput(' Demo ', { name: ' MoMo ', logo: image }).value! } satisfies BrandIntent
  const stored = brandIntentForStorage(edit)
  assert.deepEqual(stored, { scope: 'brand-template.revise', requestId, templateId })
  assert.equal(JSON.stringify(stored).includes('private-fixture'), false)
  assert.deepEqual(parseStoredBrandIntent(JSON.stringify(stored)), stored)
  assert.equal(parseStoredBrandIntent(JSON.stringify({ ...stored, label: 'unsubmitted' })), null)
  assert.equal(parseStoredBrandIntent(JSON.stringify({ ...stored, templateId: '../users' })), null)
  assert.equal(brandIntentPath(edit), `/api/platform/v1/operations/brand-templates/${templateId}/revisions`)
  assert.equal(isOperatorPage('/operations/users'), true)
  assert.equal(isOperatorPage('/operations-other'), false)
  assert.equal(buildBrandTemplateInput('Demo', { name: '<script>text</script>', logo: 'http://fixture.example.test/logo' }).value, null)
  assert.equal(buildBrandTemplateInput('Demo\u0000', { name: 'Demo' }).value, null)
  assert.deepEqual(buildBrandTemplateInput(' Demo ', { name: ' MoMo ', accent: '#6750A4' }).value, { label: 'Demo', brand: { name: 'MoMo', accent: '#6750A4' } })
})

test('application receipts must match their exact workspace and require a fresh configured acknowledgment', () => {
  const stored = { scope: 'brand-template.apply', requestId, templateId, workspaceId } as const
  const receipt = { ...stored, settingsRevision: 12, templateRevision: 2, outcome: 'desired_saved' } as const
  assert.equal(brandReceiptMatches(receipt, stored), true)
  assert.equal(brandReceiptMatches({ ...receipt, outcome: 'archived' }, stored), false)
  assert.equal(brandReceiptMatches({ ...receipt, workspaceId: organizationId }, stored), false)
  assert.equal(brandReceiptMatches({ ...receipt, settingsRevision: null }, stored), false)
  const now = Date.parse('2026-11-22T09:55:00.000Z')
  const target: BrandTemplateTarget = { workspace: { id: workspaceId, organizationId, organizationName: '验证组织', name: '验证环境', slug: 'alpha', status: 'running' },
    settingsRevision: 12, brandingAllowed: true, sync: { state: 'applied', lastAppliedAt: new Date(now).toISOString(), lastSeenAt: new Date(now).toISOString(), snapshotRevision: 5,
      appliedSettingsRevision: 12, installed: { branding: 'configured', budget: 'off', pricing: 'unset' }, expiresAt: new Date(now + 10_000).toISOString() } }
  assert.equal(templateApplicationStatus(receipt, target, now), 'applied')
  assert.equal(templateApplicationStatus(receipt, target, now + 20_000), 'stale')
  assert.equal(templateApplicationStatus(receipt, { ...target, settingsRevision: 13 }, now), 'superseded')
  assert.equal(templateApplicationStatus(receipt, { ...target, sync: { ...target.sync, appliedSettingsRevision: 11 } }, now), 'pending')
  assert.equal(templateApplicationStatus(receipt, { ...target, sync: { ...target.sync, installed: { ...target.sync.installed!, branding: 'default' } } }, now), 'default')
  assert.equal(templateApplicationStatus(receipt, { ...target, sync: { ...target.sync, installed: { ...target.sync.installed!, branding: 'retained' } } }, now), 'retained')
  assert.equal(templateApplicationStatus(receipt, { ...target, sync: { ...target.sync, installed: null } }, now), 'unknown')
  assert.equal(templateApplicationStatus(receipt, null, now), 'unknown')
})

async function brandPageFixture() {
  const { readFile } = await import('node:fs/promises')
  const { stripTypeScriptTypes } = await import('node:module')
  const { compileScript, parse } = await import('vue/compiler-sfc')
  const { computed, createRenderer, defineComponent, h, nextTick, reactive, ref } = await import('vue')
  const fixtureKey = Symbol.for('momo.brand.page.fixture')
  const vueUrl = import.meta.resolve('vue')
  async function component(path: string) {
    const { descriptor } = parse(await readFile(new URL(path, import.meta.url), 'utf8'))
    const compiled = compileScript(descriptor, { id: path, inlineTemplate: true }).content
    const imports = `import { ref, shallowRef, computed, watch } from ${JSON.stringify(vueUrl)};
function useSeoMeta() {}
function useRoute() { return globalThis[Symbol.for('momo.brand.page.fixture')].route }
function useBrandTemplateOperation() { return globalThis[Symbol.for('momo.brand.page.fixture')].operation }
function useOperatorResource(path) { return globalThis[Symbol.for('momo.brand.page.fixture')].resource(path) }
`
    const script = stripTypeScriptTypes(imports + compiled.replaceAll(/from ['"]vue['"]/g, `from ${JSON.stringify(vueUrl)}`)
      .replaceAll(/'~\/utils\/([^']+)'/g, (_match, name) => JSON.stringify(new URL(`../app/utils/${name}.ts`, import.meta.url).href)), { mode: 'transform' })
    return (await import(`data:text/javascript;base64,${Buffer.from(script).toString('base64')}`)).default
  }
  const head = { id: templateId, headRevision: 2, label: 'Fixture template', createdAt: '2026-11-23T00:00:00Z', archivedAt: null }
  const otherId = '61616798-79f3-4332-a70c-ae43053bc599'
  const organization = { id: organizationId, name: 'Fixture organization', createdAt: head.createdAt, memberCount: 1, workspaceCount: 1 }
  const workspace = { id: workspaceId, organizationId, organizationName: organization.name, name: 'Fixture workspace', slug: 'fixture', status: 'running', createdAt: head.createdAt }
  const target = { workspace, settingsRevision: 12, brandingAllowed: true, sync: { state: 'pending', lastAppliedAt: null, lastSeenAt: null, snapshotRevision: null, appliedSettingsRevision: null, installed: null, expiresAt: null } }
  const route = reactive({ query: {} as Record<string, string> })
  const intents: BrandIntent[] = []
  const operation = { actor: ref<string | null>('operator-a'), descriptor: ref(null), receipt: ref(null), busy: ref(false), issue: ref(null), conflict: ref(null), canRetry: ref(false),
    begin: (intent: BrandIntent) => { intents.push(intent) }, recover() {}, retry() {}, dismiss() {} }
  globalThis[fixtureKey] = { route, operation, resource(path: { value: string | null }) {
    const view = computed(() => {
      const url = path.value
      if (!url) return null
      if (url.includes('brand-template-target')) return target
      if (url.includes('/organizations')) return { items: [organization], nextCursor: null }
      if (url.includes('/workspaces')) return { items: [workspace], nextCursor: null }
      if (url.includes('/revisions/')) {
        const parts = url.split('/')
        return { templateId: parts.at(-3), revision: Number(parts.at(-1)), label: head.label, brand: { name: 'Fixture brand' }, archived: false, createdBy: 'operator-a', createdAt: head.createdAt }
      }
      if (url.includes('/revisions')) return { items: [2, 1].map(revision => ({ templateId: url.split('/').at(-2), revision, label: head.label, createdAt: head.createdAt, createdBy: 'operator-a' })), nextCursor: null }
      return { items: [head, { ...head, id: otherId, label: 'Other template' }], nextCursor: null }
    })
    return { view, pending: ref(false), error: ref(null), refresh: async () => {} }
  } }
  type Node = { tag: string; text: string; props: Record<string, any>; children: Node[]; parent: Node | null }
  const node = (tag: string, text = ''): Node => ({ tag, text, props: {}, children: [], parent: null })
  function remove(child: Node) { if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1); child.parent = null }
  const renderer = createRenderer<Node, Node>({
    createElement: tag => node(tag), createText: text => node('#text', text), createComment: text => node('#comment', text),
    insert(child, parent, anchor) { remove(child); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, child); child.parent = parent },
    remove, setText(element, text) { element.text = text }, setElementText(element, text) { element.children = []; element.text = text },
    parentNode: element => element.parent, nextSibling: element => element.parent?.children[element.parent.children.indexOf(element) + 1] ?? null,
    patchProp(element, name, _previous, value) { element.props[name] = value },
  })
  const page = await component('../app/pages/operations/brand-templates.vue')
  const picker = await component('../app/components/OperatorBrandTargetPicker.vue')
  const root = node('root')
  const app = renderer.createApp(page)
  for (const name of ['ConsolePage', 'UButton', 'UAlert', 'UBadge', 'UFormField', 'UInput', 'ResourceState', 'EmptyState', 'OperatorBrandApplicationReceipt', 'OperatorBrandTemplateForm']) {
    app.component(name, defineComponent({ inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h(name === 'UButton' ? 'button' : 'div', attrs, slots.default?.()) }))
  }
  app.component('OperatorBrandTargetPicker', picker)
  const settle = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await nextTick() } }
  function text(node: Node): string { return node.tag === '#comment' ? '' : node.text + node.children.map(text).join('') }
  function find(node: Node, predicate: (node: Node) => boolean): Node | undefined { if (predicate(node)) return node; for (const child of node.children) { const found = find(child, predicate); if (found) return found } }
  function button(label: string) { const result = find(root, node => node.tag === 'button' && (node.props['aria-label'] === label || text(node).startsWith(label))); assert.ok(result, `Missing button ${label}`); return result }
  async function click(label: string) { const item = button(label); assert.equal(!!item.props.disabled, false, `Disabled button ${label}`); await item.props.onClick(); await settle() }
  app.mount(root)
  await settle()
  return { route, operation, intents, button, click, settle, otherId,
    confirmed: () => !!find(root, node => node.props['aria-label'] === '已核对的工作区'),
    async confirm() { await click('选择组织 Fixture organization'); await click('选择工作区 Fixture workspace') },
    close() { app.unmount(); delete globalThis[fixtureKey] },
  }
}

for (const label of ['v2 ·', 'Fixture template']) {
  test(`brand page keeps the confirmed workspace when reselecting ${label}`, async () => {
    const f = await brandPageFixture()
    try {
      await f.click('Fixture template')
      await f.confirm()
      await f.click(label)
      assert.equal(f.confirmed(), true)
      assert.equal(!!f.button('应用到工作区').props.disabled, false)
      await f.click('应用到工作区')
      const { requestId, ...intent } = f.intents.at(-1)!
      assert.ok(requestId)
      assert.deepEqual(intent, { scope: 'brand-template.apply', templateId, templateRevision: 2, workspaceId, expectedSettingsRevision: 12 })
    } finally { f.close() }
  })
}

test('brand page clears the target for a different revision, template, tenant route, or operator', async () => {
  const f = await brandPageFixture()
  try {
    await f.click('Fixture template')
    await f.confirm()
    for (const label of ['v1 ·', 'Other template']) {
      await f.click(label)
      assert.equal(f.confirmed(), false)
      assert.equal(!!f.button('应用到工作区').props.disabled, true)
      await f.confirm()
    }
    for (const query of [{ organizationId }, { organizationId, workspaceId }]) {
      f.route.query = { templateId: f.otherId, revision: '2', ...query }
      await f.settle()
      assert.equal(f.confirmed(), false)
      assert.equal(!!f.button('应用到工作区').props.disabled, true)
      await f.confirm()
    }
    for (const actor of ['operator-b', null]) {
      f.operation.actor.value = actor
      await f.settle()
      assert.equal(f.confirmed(), false)
      if (actor) {
        await f.click('Other template')
        assert.equal(!!f.button('应用到工作区').props.disabled, true)
        await f.confirm()
      }
    }
  } finally { f.close() }
})
