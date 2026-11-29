import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { compileScript, parse } from 'vue/compiler-sfc'
import { createRenderer, defineComponent, h, nextTick, ref } from 'vue'

const fixtureKey = Symbol.for('momo.operator.deleted-workspaces.fixture')
const vueUrl = import.meta.resolve('vue')
const vueImports = `import { ref, shallowRef, computed, watch, onMounted, onScopeDispose } from ${JSON.stringify(vueUrl)};\n`
const platform = `function usePlatform() { return globalThis[Symbol.for('momo.operator.deleted-workspaces.fixture')] }\n`
const localImports = source => source.replaceAll(/from ['"]vue['"]/g, `from ${JSON.stringify(vueUrl)}`)
  .replaceAll(/from ['"]~\/utils\/([a-z-]+)['"]/g, (_match, file) => `from ${JSON.stringify(new URL(`../app/utils/${file}.ts`, import.meta.url).href)}`)
const moduleFrom = async source => import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(localImports(source), { mode: 'transform' })).toString('base64')}`)
const resourceSource = await readFile(new URL('../app/composables/useOperatorResource.ts', import.meta.url), 'utf8')
const { useOperatorResource } = await moduleFrom(vueImports + platform + resourceSource)
async function component(name, imports = '') {
  const { descriptor, errors } = parse(await readFile(new URL(`../app/components/${name}.vue`, import.meta.url), 'utf8'))
  assert.deepEqual(errors, [])
  const compiled = compileScript(descriptor, { id: name, inlineTemplate: true }).content
  return (await moduleFrom(vueImports + imports + compiled)).default
}
const DeletedWorkspaces = await component('OperatorDeletedWorkspaces', `function useOperatorResource(endpoint) { return globalThis[Symbol.for('momo.operator.deleted-workspaces.fixture')].useOperatorResource(endpoint) }\n`)
const ResourceState = await component('ResourceState')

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
const organizationA = '736c29b1-f17d-4d55-9146-308ed8a35941'
const organizationB = 'a5a2ac3e-4180-4b04-8ee0-9c411f6d7ad5'
const record = (name = '已删除的云杉工作区') => ({ id: '42e75892-926a-4f6f-b4cb-715d1ba0a22a', name, slug: 'deleted-cedar', deletedAt: '2026-11-22T09:30:00.000Z' })
const page = (name, nextCursor = null) => ({ items: [record(name)], nextCursor })

async function mount() {
  const session = ref({ user: { id: 'operator-a' }, platformOperator: true }), organizationId = ref(organizationA), calls = []
  globalThis[fixtureKey] = { useOperatorResource, session, scopedOidc: ref(null),
    request(path, options) { const wait = Promise.withResolvers(); calls.push({ path, options, ...wait }); return wait.promise },
    invalidateOperatorSession(actorId, status) { if (session.value?.user.id === actorId) session.value = status === 401 ? null : { ...session.value, platformOperator: false } },
  }
  const root = node('root')
  const app = renderer.createApp({ render: () => h(DeletedWorkspaces, { key: organizationId.value, organizationId: organizationId.value }) })
  app.component('ResourceState', ResourceState)
  app.component('UButton', defineComponent({ inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h('button', attrs, slots.default?.()) }))
  app.component('UIcon', defineComponent({ render: () => h('span') }))
  app.component('UAlert', defineComponent({ props: ['title', 'description'], setup: (props, { slots }) => () => h('div', {}, [props.title, props.description, slots.actions?.()]) }))
  app.mount(root); await settle()
  function button(label) { const found = find(root, item => item.tag === 'button' && text(item) === label); assert.ok(found, `Missing button: ${label}`); return found }
  return { root, calls, session, organizationId, button, message: () => text(root),
    async click(label) { const selected = button(label); assert.ok(!selected.props.disabled, `Disabled button: ${label}`); selected.props.onClick(); await settle() },
    close() { app.unmount(); delete globalThis[fixtureKey] },
  }
}

test('deleted workspaces load only after opening and page within the selected organization', async () => {
  const f = await mount()
  try {
    assert.equal(f.calls.length, 0)
    await f.click('查看已删除工作区')
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].path, `/api/platform/v1/operations/organizations/${organizationA}/deleted-workspaces?limit=25`)
    assert.match(f.message(), /正在加载/)
    f.calls[0].resolve(page('已删除的云杉工作区', 'page-two')); await settle()
    assert.match(f.message(), /已删除的云杉工作区/); assert.match(f.message(), /2026年11月22日 09:30 UTC/)
    assert.match(f.message(), /deleted-cedar/); assert.equal(f.button('上一页').props.disabled, true)
    await f.click('下一页')
    assert.match(f.calls[1].path, /limit=25&cursor=page-two$/)
    assert.doesNotMatch(f.message(), /已删除的云杉工作区/)
    f.calls[1].resolve(page('更早删除的工作区')); await settle()
    assert.match(f.message(), /第 2 页/); assert.equal(f.button('下一页').props.disabled, true)
    await f.click('上一页'); assert.equal(f.calls[2].path, f.calls[0].path)
    assert.ok(f.calls.every(call => call.options.retry === 0 && call.options.method === undefined))
  } finally { f.close() }
})

test('closing or changing organizations discards records and late replies', async () => {
  const f = await mount()
  try {
    await f.click('查看已删除工作区'); const first = f.calls[0]
    await f.click('收起已删除工作区'); assert.equal(first.options.signal.aborted, true)
    first.resolve(page('迟到的已删除记录')); await settle(); assert.doesNotMatch(f.message(), /迟到的已删除记录/)
    await f.click('查看已删除工作区'); f.calls[1].resolve(page('组织甲已删除记录', 'old-cursor')); await settle()
    await f.click('下一页'); const older = f.calls[2]
    f.organizationId.value = organizationB; await settle()
    assert.equal(older.options.signal.aborted, true); assert.doesNotMatch(f.message(), /组织甲已删除记录/)
    older.resolve(page('错误组织迟到的记录')); await settle(); assert.doesNotMatch(f.message(), /错误组织迟到的记录/)
    await f.click('查看已删除工作区')
    assert.equal(f.calls[3].path, `/api/platform/v1/operations/organizations/${organizationB}/deleted-workspaces?limit=25`)
  } finally { f.close() }
})

test('revocation clears the list and cancels replies without leaving enabled controls', async () => {
  const f = await mount()
  try {
    await f.click('查看已删除工作区'); f.calls[0].resolve(page('受运营权限保护的记录')); await settle()
    await f.click('刷新已删除工作区'); const inflight = f.calls[1]
    f.session.value = { ...f.session.value, platformOperator: false }; await settle()
    assert.equal(inflight.options.signal.aborted, true); assert.doesNotMatch(f.message(), /受运营权限保护的记录/)
    inflight.resolve(page('撤销后的迟到记录')); await settle(); assert.doesNotMatch(f.message(), /撤销后的迟到记录/)
    assert.equal(f.button('查看已删除工作区').props.disabled, true); assert.equal(f.calls.length, 2)
  } finally { f.close() }
})

test('empty results, retryable errors and API authority denial stay distinct', async () => {
  const f = await mount()
  try {
    await f.click('查看已删除工作区'); f.calls[0].reject({ statusCode: 503 }); await settle()
    assert.match(f.message(), /加载失败/); assert.doesNotMatch(f.message(), /暂无已删除/)
    await f.click('重试'); f.calls[1].resolve({ items: [], nextCursor: null }); await settle()
    assert.match(f.message(), /该组织暂无已删除的工作区/)
    assert.equal(f.button('上一页').props.disabled, true); assert.equal(f.button('下一页').props.disabled, true)
    await f.click('刷新已删除工作区'); f.calls[2].reject({ statusCode: 403 }); await settle()
    assert.equal(f.session.value.platformOperator, false)
    assert.doesNotMatch(f.message(), /该组织暂无已删除的工作区/); assert.equal(f.button('查看已删除工作区').props.disabled, true)
  } finally { f.close() }
})
