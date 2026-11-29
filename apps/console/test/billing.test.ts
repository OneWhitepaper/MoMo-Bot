import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { compileScript, parse } from 'vue/compiler-sfc'
import { createRenderer, defineComponent, h, nextTick, ref, shallowRef, Suspense } from 'vue'
import { copyDelivery, createRequestScope, formatQuota, keyDraftError, operationLabel, parseKeyIntent, totalQuota, usageCsv } from '../app/utils/billing.ts'

const intent = { operationId: '9f662322-bcc1-4233-a7f3-1b5771b8ba0d', name: '验证密钥', models: ['fixture-model'], quota: '200', expiresAt: '2030-01-01T00:00:00.000Z' }

test('native quota preserves all digits and never substitutes unavailable with zero', () => {
  assert.equal(formatQuota('90071992547409931234.000001'), '90,071,992,547,409,931,234.000001')
  assert.equal(formatQuota('0'), '0')
  assert.equal(formatQuota('-1234'), '-1,234')
  for (const value of [null, undefined, '', '1e4', 'NaN', ' 123']) assert.equal(formatQuota(value), '暂不可读取')
  assert.equal(totalQuota([{ quota: '9007199254740993' }, { quota: '20' }]), '9007199254741013')
  assert.equal(totalQuota([{ quota: 'unknown' }]), null)
})

test('persisted creation intent keeps its stable operation ID and excludes delivery material', () => {
  const restored = parseKeyIntent(JSON.stringify({ ...intent, secret: 'must-not-persist', delivery: { secret: 'must-not-persist' } }))
  assert.deepEqual(restored, intent)
  assert.equal(restored?.operationId, intent.operationId)
  for (const value of [null, '{', '{}', JSON.stringify({ ...intent, operationId: 'bad' }), JSON.stringify({ ...intent, quota: '0' }), JSON.stringify({ ...intent, expiresAt: 'invalid' })]) assert.equal(parseKeyIntent(value), null)
})

test('key form enforces native quota, UTF-8 name, model and expiry limits', () => {
  const now = Date.parse('2026-11-21T00:00:00Z')
  assert.equal(keyDraftError(intent, now), null)
  assert.equal(keyDraftError({ ...intent, quota: '2147483647' }, now), null)
  for (const patch of [{ quota: '2147483648' }, { quota: '0' }, { quota: '1.5' }, { name: '中'.repeat(17) }, { name: 'bad\nname' }, { models: [] }, { models: ['same', 'same'] }, { models: Array.from({ length: 51 }, (_, index) => String(index)) }, { expiresAt: '2026-11-20T00:00:00Z' }]) assert.ok(keyDraftError({ ...intent, ...patch }, now))
})

test('wallet changes, role loss and unmount invalidate every captured asynchronous response', () => {
  const scope = createRequestScope()
  const firstAccount = scope.capture()
  scope.invalidate()
  const secondAccount = scope.capture()
  assert.equal(firstAccount(), false)
  assert.equal(secondAccount(), true)
  scope.invalidate()
  assert.equal(secondAccount(), false)
  assert.equal(scope.capture()(), true)
})

test('clipboard failure never acknowledges or destroys recoverable delivery', async () => {
  let acknowledgements = 0
  const result = await copyDelivery({ copy: async () => { throw new Error('clipboard denied') }, acknowledge: async () => { acknowledgements++ }, isCurrent: () => true })
  assert.equal(result.status, 'copy_failed')
  assert.equal(acknowledgements, 0)
})

test('wallet switch or role loss while copying prevents acknowledgement', async () => {
  const scope = createRequestScope()
  const current = scope.capture()
  let acknowledgements = 0
  const result = await copyDelivery({ copy: async () => { scope.invalidate() }, acknowledge: async () => { acknowledgements++ }, isCurrent: current })
  assert.equal(result.status, 'stale')
  assert.equal(acknowledgements, 0)
})

test('lost acknowledgement response remains recoverable and requires confirmed acknowledgement', async () => {
  const failed = await copyDelivery({ copy: async () => {}, acknowledge: async () => { throw new Error('lost response') }, isCurrent: () => true })
  assert.equal(failed.status, 'acknowledge_failed')
  const sequence: string[] = []
  const succeeded = await copyDelivery({ copy: async () => { sequence.push('copy') }, acknowledge: async () => { sequence.push('acknowledge') }, isCurrent: () => true })
  assert.equal(succeeded.status, 'copied')
  assert.deepEqual(sequence, ['copy', 'acknowledge'])
})

test('late acknowledgement response cannot update a different wallet', async () => {
  const scope = createRequestScope()
  const result = await copyDelivery({ copy: async () => {}, acknowledge: async () => { scope.invalidate() }, isCurrent: scope.capture() })
  assert.equal(result.status, 'stale')
})

test('operation labels preserve pending, acknowledged, unavailable and pending revocation distinctions', () => {
  const operation = { id: intent.operationId, kind: 'create_key' as const, status: 'succeeded' as const, keyId: 'key', createdAt: intent.expiresAt, errorCode: null }
  assert.equal(operationLabel({ ...operation, deliveryStatus: 'available' }), '等待领取密钥')
  assert.equal(operationLabel({ ...operation, deliveryStatus: 'acknowledged' }), '已确认交付')
  assert.equal(operationLabel({ ...operation, deliveryStatus: 'unavailable' }), '密钥交付不可用')
  assert.equal(operationLabel({ ...operation, deliveryStatus: null }), '交付状态待核对')
  assert.equal(operationLabel({ ...operation, deliveryStatus: 'revocation_pending' }), '等待确认撤销')
  assert.equal(operationLabel({ ...operation, deliveryStatus: 'revoked' }), '已确认撤销')
  assert.equal(operationLabel({ ...operation, status: 'pending', deliveryStatus: null }), '等待核对结果')
})

test('page CSV identifies settled source, preserves exact values and guards spreadsheet formulas', () => {
  const csv = usageCsv([{ id: '\t=ID()', model: '  =HYPERLINK("url")', requestId: '\u0000＋RUN()', createdAt: '2026-11-21T00:00:00Z', inputTokens: 2, outputTokens: 3, quota: '9007199254740993' }], '500000.0000001')
  assert.match(csv, /"gateway_settled"/)
  assert.match(csv, /"9007199254740993","500000\.0000001"/)
  assert.ok(csv.includes('"\'\t=ID()"'))
  assert.ok(csv.includes('"\'  =HYPERLINK(""url"")"'))
  assert.ok(csv.includes('"\'\u0000＋RUN()"'))
  assert.equal(csv.split('\r\n').length, 3)
  const signed = usageCsv([{ id: 'one', model: 'model', requestId: '', createdAt: '', inputTokens: 1, outputTokens: 1, quota: '-123' }], '1')
  assert.ok(signed.includes('"-123","1"'))
})

type PriceNode = { tag: string; text: string; props: Record<string, unknown>; children: PriceNode[]; parent: PriceNode | null }
function priceNode(tag: string, text = ''): PriceNode { return { tag, text, props: {}, children: [], parent: null } }
function removePriceNode(child: PriceNode) { if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1); child.parent = null }
const priceRenderer = createRenderer<PriceNode, PriceNode>({
  createElement: tag => priceNode(tag), createText: text => priceNode('#text', text), createComment: text => priceNode('#comment', text),
  insert(child, parent, anchor) { removePriceNode(child); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, child); child.parent = parent },
  remove: removePriceNode, setText(element, text) { element.text = text }, setElementText(element, text) { element.children = []; element.text = text },
  parentNode: element => element.parent, nextSibling: element => element.parent?.children[element.parent.children.indexOf(element) + 1] ?? null,
  patchProp(element, name, _previous, value) { element.props[name] = value },
})
function priceNodes(root: PriceNode, predicate: (node: PriceNode) => boolean): PriceNode[] { return [...(predicate(root) ? [root] : []), ...root.children.flatMap(child => priceNodes(child, predicate))] }
function priceText(root: PriceNode): string { return root.tag === '#comment' || root.props.hidden === true ? '' : root.text + root.children.map(priceText).join('') }
async function settlePrice() { for (let index = 0; index < 12; index++) { await Promise.resolve(); await nextTick() } }
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (reason: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
const priceFixtureSymbol = Symbol.for('momo.model.price.component.fixture')
const priceGlobals = globalThis as typeof globalThis & { [priceFixtureSymbol]: Record<string, unknown> }
const priceVueURL = import.meta.resolve('vue')
function priceScriptModule(source: string, prelude = '') {
  const replaced = source.replaceAll(/from ['"]vue['"]/g, `from ${JSON.stringify(priceVueURL)}`).replaceAll(/(['"])~\/utils\/([^'"]+)\1/g, (_match, _quote, name) => JSON.stringify(new URL(`../app/utils/${name}.ts`, import.meta.url).href))
  return `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(prelude + replaced, { mode: 'transform' })).toString('base64')}`
}
async function priceComponent(path: string) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8')
  const { descriptor } = parse(source)
  const compiled = compileScript(descriptor, { id: path, inlineTemplate: true }).content
  const prelude = `import { ref, shallowRef, computed, watch, onBeforeUnmount, useId } from ${JSON.stringify(priceVueURL)};
function usePlatform() { return globalThis[Symbol.for('momo.model.price.component.fixture')].platform }
function useBillingAccount() { return globalThis[Symbol.for('momo.model.price.component.fixture')].wallet }
function useBillingResource() { return globalThis[Symbol.for('momo.model.price.component.fixture')].catalog }
function useBillingModelPrice(options) { return globalThis[Symbol.for('momo.model.price.component.fixture')].useBillingModelPrice(options) }
function useSeoMeta() {}
`
  return (await import(priceScriptModule(compiled, prelude))).default
}
async function mountModelPrices() {
  const firstAccount = { id: 'account/first', kind: 'personal', organizationId: null, name: '隔离个人账户', canManage: true }
  const secondAccount = { ...firstAccount, id: 'account/second', kind: 'organization', organizationId: 'organization-fixture', name: '隔离组织账户' }
  const firstModel = { id: 'model/<中文>', name: '隔离模型', provider: 'fixture' }
  const secondModel = { id: 'model-second', name: '另一模型', provider: 'fixture' }
  const account = shallowRef(firstAccount)
  const session = shallowRef<{ user: { id: string } } | null>({ user: { id: 'user-fixture' } })
  const catalogData = shallowRef({ status: 'ready', items: [firstModel, secondModel], nextCursor: 'next-page' })
  const catalogPending = ref(false)
  const walletPending = ref(false)
  const walletError = shallowRef<unknown>(null)
  const walletStateError = shallowRef<unknown>(null)
  const requests: { path: string; options: { query: { model: string }; signal: AbortSignal; retry: number }; result: ReturnType<typeof deferred<unknown>> }[] = []
  let refreshCatalog = async () => {}
  let checkAccess = async (_error: unknown) => {}
  let accessChecks = 0
  const accessGuards: { signal: AbortSignal; isCurrent: () => boolean }[] = []
  let refreshes = 0
  const catalog = { data: catalogData, pending: catalogPending, error: ref(null), ready: Promise.resolve(), refresh: async () => { refreshes++; await refreshCatalog() } }
  priceGlobals[priceFixtureSymbol] = {
    platform: { session, request: (path: string, options: (typeof requests)[number]['options']) => { const result = deferred<unknown>(); requests.push({ path, options, result }); return result.promise } },
    wallet: { ready: Promise.resolve(), account, accounts: ref([firstAccount, secondAccount]), canManage: ref(true), activating: ref(false), actionError: ref(''), pending: walletPending, error: walletError, state: { data: ref({ status: 'ready', account: firstAccount, quota: null }), pending: ref(false), error: walletStateError }, select: (id: string) => { account.value = id === firstAccount.id ? firstAccount : secondAccount }, refresh: async () => {}, activate: async () => {}, checkAccess: async (error: unknown, guard: { signal: AbortSignal; isCurrent: () => boolean }) => { accessChecks++; accessGuards.push(guard); await checkAccess(error) } },
    catalog,
  }
  const composableSource = await readFile(new URL('../app/composables/useBillingModelPrice.ts', import.meta.url), 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return null })
  if (composableSource) {
    const prelude = `function usePlatform() { return globalThis[Symbol.for('momo.model.price.component.fixture')].platform }\n`
    priceGlobals[priceFixtureSymbol].useBillingModelPrice = (await import(priceScriptModule(composableSource, prelude))).useBillingModelPrice
  }
  const Page = await priceComponent('../app/pages/models.vue')
  const root = priceNode('root')
  const app = priceRenderer.createApp({ render: () => h(Suspense, null, { default: () => h(Page) }) })
  for (const name of ['ConsolePage', 'BillingAccountSelector', 'BillingAccountState', 'BillingQuota', 'BillingKeys', 'EmptyState', 'UButton', 'UInput', 'UAlert', 'UIcon', 'NuxtLink']) {
    app.component(name, defineComponent({ inheritAttrs: false, setup: (_props, { attrs, slots }) => () => h(name === 'UButton' ? 'button' : name === 'UInput' ? 'input' : name === 'NuxtLink' ? 'a' : 'div', attrs, [slots.default?.(), typeof attrs.description === 'string' ? attrs.description : '']) }))
  }
  app.component('ResourceState', await priceComponent('../app/components/ResourceState.vue'))
  const Pricing = await priceComponent('../app/components/BillingModelPricing.vue').catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; return null })
  if (Pricing) app.component('BillingModelPricing', Pricing)
  app.mount(root)
  await settlePrice()
  const elements = (predicate: (node: PriceNode) => boolean) => priceNodes(root, predicate)
  const buttons = (label: string) => elements(element => element.tag === 'button' && priceText(element) === label)
  async function click(label: string, index = 0) { const button = buttons(label)[index]; assert.ok(button, `Missing button ${label}`); assert.equal(typeof button.props.onClick, 'function'); (button.props.onClick as () => unknown)(); await settlePrice() }
  function price(index = requests.length - 1, amount = '0.000000123456789') { const model = requests[index]!.options.query.model; return { modelId: model, kind: 'fixed_tokens', currency: 'USD', groupMultiplier: '0.25', rates: [{ category: 'input', unit: 'per_million_tokens', amount }, { category: 'output', unit: 'per_million_tokens', amount: '9007199254740993.000001' }], includedInInput: ['cache_read'], dependencies: [], contextBounds: [], reason: null, snapshot: { source: 'gateway_model_pricing', version: 'fixture-version', observedAt: '2026-11-21T09:30:00.000Z' } } }
  return { root, account, session, catalogData, catalogPending, walletPending, walletError, walletStateError, requests, elements, buttons, click, price, firstAccount, secondAccount, firstModel, secondModel, accessGuards, message: () => priceText(root), accessChecks: () => accessChecks, refreshes: () => refreshes, setRefresh(callback: () => Promise<void>) { refreshCatalog = callback }, setAccessCheck(callback: (error: unknown) => Promise<void>) { checkAccess = callback }, close() { app.unmount(); for (const request of requests) request.result.resolve(null); delete priceGlobals[priceFixtureSymbol] } }
}

test('mounted model price disclosure fetches only on expansion and preserves exact wallet rates', async () => {
  const fixture = await mountModelPrices()
  try {
    assert.equal(fixture.requests.length, 0)
    await fixture.click('价格说明')
    assert.equal(fixture.requests.length, 1)
    assert.equal(fixture.requests[0]!.path, '/api/platform/v1/billing-accounts/account%2Ffirst/model-price')
    assert.deepEqual(fixture.requests[0]!.options.query, { model: 'model/<中文>' })
    assert.equal(fixture.requests[0]!.options.retry, 0)
    fixture.requests[0]!.result.resolve(fixture.price())
    await settlePrice()
    assert.match(fixture.message(), /USD 0\.000000123456789 \/ 百万 Token/)
    assert.match(fixture.message(), /USD 9007199254740993\.000001 \/ 百万 Token/)
    assert.match(fixture.message(), /已应用账户分组倍率.*×0\.25/)
    assert.match(fixture.message(), /2026年11月21日 09:30 UTC/)
  } finally { fixture.close() }
})

const accessFixtureSymbol = Symbol.for('momo.model.price.access.fixture')
const accessGlobals = globalThis as typeof globalThis & { [accessFixtureSymbol]: Record<string, unknown> }
let accessModuleRevision = 0
async function mountAccessReconciliation() {
  const session = shallowRef<{ user: { id: string }; organizations: { id: string; role: string }[] } | null>({ user: { id: 'user-first' }, organizations: [{ id: 'org-first', role: 'owner' }] })
  const state = new Map<string, unknown>([['platform-session', session]])
  const organizationId = ref<string | null>('org-first')
  const accountId = ref<string | null>('account-first')
  const responseCookies = ref<string | string[] | undefined>()
  const accountData = shallowRef({ accounts: [{ id: 'account-first', kind: 'personal', organizationId: null, name: '当前账户', canManage: true }] })
  const requests: { path: string; options: Record<string, unknown>; result: ReturnType<typeof deferred<unknown>> }[] = []
  const request = (path: string, options: Record<string, unknown> = {}) => { const result = deferred<unknown>(); requests.push({ path, options, result }); return result.promise }
  let ordinaryRefreshes = 0
  const resourceState = { data: accountData, pending: ref(false), error: ref(null), refresh: async () => { ordinaryRefreshes++; accountData.value = await request('/api/platform/v1/billing-accounts') as typeof accountData.value } }
  const resource = Object.assign(Promise.resolve(resourceState), resourceState)
  accessGlobals[accessFixtureSymbol] = { state, organizationId, accountId, responseCookies, request, resource }
  const platformSource = (await readFile(new URL('../app/composables/usePlatform.ts', import.meta.url), 'utf8')).replaceAll('import.meta.server', 'true')
  const platformPrelude = `import { computed, ref } from ${JSON.stringify(priceVueURL)};
const fixture = globalThis[Symbol.for('momo.model.price.access.fixture')];
function useState(key, init) { if (!fixture.state.has(key)) fixture.state.set(key, ref(init())); return fixture.state.get(key) }
function useRuntimeConfig() { return { platformOidcConsoleOrigin: '' } }
function useCookie(name) { return name === 'momo-organization' ? fixture.organizationId : fixture.accountId }
function useRequestFetch() { return fixture.request }
function useResponseHeader() { return fixture.responseCookies }
`
  const moduleRevision = ++accessModuleRevision
  const platform = (await import(`${priceScriptModule(platformSource, platformPrelude)}#access-${moduleRevision}`)).usePlatform()
  accessGlobals[accessFixtureSymbol].platform = platform
  const accountsSource = await readFile(new URL('../app/composables/useBillingAccounts.ts', import.meta.url), 'utf8')
  const accountsPrelude = `import { computed } from ${JSON.stringify(priceVueURL)};
const fixture = globalThis[Symbol.for('momo.model.price.access.fixture')];
function usePlatform() { return fixture.platform }
function useCookie() { return fixture.accountId }
function useAsyncData() { return fixture.resource }
`
  const accounts = (await import(`${priceScriptModule(accountsSource, accountsPrelude)}#access-${moduleRevision}`)).useBillingAccounts()
  const controller = new AbortController()
  const guard = { signal: controller.signal, isCurrent: () => session.value?.user.id === 'user-first' && accountId.value === 'account-first' }
  const nextSession = { user: { id: 'user-first' }, organizations: [{ id: 'org-new', role: 'member' }] }
  const nextAccounts = { accounts: [{ id: 'account-new', kind: 'personal', organizationId: null, name: '更新账户', canManage: true }] }
  return { session, organizationId, accountId, responseCookies, accountData, requests, accounts, guard, controller, nextSession, nextAccounts, ordinaryRefreshes: () => ordinaryRefreshes, close() { delete accessGlobals[accessFixtureSymbol] } }
}

test('price access reconciliation cannot restore or clear a session after logout or wallet switch', async () => {
  for (const outcome of ['session_success', 'session_failure', 'accounts_success', 'accounts_failure']) {
    for (const change of ['logout', 'wallet']) {
      const fixture = await mountAccessReconciliation()
      try {
        const reconciliation = fixture.accounts.checkAccess({ statusCode: 403 }, fixture.guard)
        assert.equal(fixture.requests.length, 1)
        if (outcome.startsWith('accounts')) { fixture.requests[0]!.result.resolve(fixture.nextSession); await settlePrice(); assert.equal(fixture.requests.length, 2) }
        if (change === 'logout') fixture.session.value = null
        else { fixture.accountId.value = 'account-second'; fixture.session.value = { user: { id: 'user-second' }, organizations: [{ id: 'org-second', role: 'owner' }] } }
        fixture.organizationId.value = 'org-second'
        const preservedSession = fixture.session.value
        const preservedAccounts = fixture.accountData.value
        const pending = fixture.requests.at(-1)!
        const response = pending.options.onResponse
        if (typeof response === 'function') response({ response: { headers: { getSetCookie: () => ['momo-session=stale-fixture'] } } })
        if (outcome.endsWith('success')) pending.result.resolve(outcome.startsWith('session') ? fixture.nextSession : fixture.nextAccounts)
        else pending.result.reject({ statusCode: 401 })
        await settlePrice()
        for (const request of fixture.requests.slice(outcome.startsWith('session') ? 1 : 2)) request.result.resolve(fixture.nextAccounts)
        await reconciliation
        assert.equal(fixture.session.value, preservedSession, `${outcome}/${change}: session`)
        assert.equal(fixture.accountData.value, preservedAccounts, `${outcome}/${change}: accounts`)
        assert.equal(fixture.organizationId.value, 'org-second', `${outcome}/${change}: organization cookie`)
        assert.equal(fixture.responseCookies.value, undefined, `${outcome}/${change}: response cookies`)
        assert.equal(fixture.requests.length, outcome.startsWith('session') ? 1 : 2)
      } finally { fixture.close() }
    }
  }
})

test('current guarded and ordinary access reconciliation update session and accounts', async () => {
  for (const guarded of [true, false]) {
    const fixture = await mountAccessReconciliation()
    try {
      const reconciliation = guarded ? fixture.accounts.checkAccess({ statusCode: 403 }, fixture.guard) : fixture.accounts.checkAccess({ statusCode: 403 })
      fixture.requests[0]!.result.resolve(fixture.nextSession)
      await settlePrice()
      fixture.requests[1]!.result.resolve(fixture.nextAccounts)
      await reconciliation
      assert.deepEqual(fixture.session.value, fixture.nextSession)
      assert.deepEqual(fixture.accountData.value, fixture.nextAccounts)
      assert.equal(fixture.organizationId.value, 'org-new')
      assert.equal(fixture.ordinaryRefreshes(), guarded ? 0 : 1)
      if (guarded) assert.equal(fixture.requests[0]!.options.signal, fixture.guard.signal)
    } finally { fixture.close() }
  }
})

test('model price account changes abort immediately without fetching for a closed disclosure', async () => {
  const fixture = await mountModelPrices()
  try {
    await fixture.click('价格说明')
    fixture.requests[0]!.result.resolve(fixture.price())
    await settlePrice()
    fixture.account.value = fixture.secondAccount
    await settlePrice()
    assert.equal(fixture.requests.length, 1)
    assert.doesNotMatch(fixture.message(), /0\.000000123456789|9007199254740993|正在加载/)
    await fixture.click('价格说明')
    assert.equal(fixture.requests.length, 2)
    assert.equal(fixture.requests[1]!.path, '/api/platform/v1/billing-accounts/account%2Fsecond/model-price')
    fixture.account.value = fixture.firstAccount
    assert.equal(fixture.requests[1]!.options.signal.aborted, true)
    await settlePrice()
    assert.equal(fixture.requests.length, 2)
    fixture.requests[1]!.result.resolve(fixture.price(1, '111.111'))
    await settlePrice()
    assert.doesNotMatch(fixture.message(), /111\.111|正在加载/)
  } finally { fixture.close() }
})

test('model price late success or failure cannot replace a newer model or finish its loading state', async () => {
  for (const outcome of ['success', 'failure']) {
    const fixture = await mountModelPrices()
    try {
      await fixture.click('价格说明')
      await fixture.click('价格说明', 1)
      assert.equal(fixture.requests.length, 2)
      assert.equal(fixture.requests[0]!.options.signal.aborted, true)
      if (outcome === 'success') fixture.requests[0]!.result.resolve(fixture.price(0, '111.111'))
      else fixture.requests[0]!.result.reject({ statusCode: 403 })
      await settlePrice()
      assert.match(fixture.message(), /正在加载/)
      assert.doesNotMatch(fixture.message(), /111\.111|账户权限/)
      assert.equal(fixture.accessChecks(), 0)
      fixture.requests[1]!.result.resolve(fixture.price(1, '222.222'))
      await settlePrice()
      assert.match(fixture.message(), /USD 222\.222/)
      assert.doesNotMatch(fixture.message(), /111\.111|正在加载/)
      assert.equal(fixture.buttons('价格说明').filter(button => button.props['aria-expanded'] === true).length, 1)
    } finally { fixture.close() }
  }
})

test('model price filtering, page changes, removal, logout, close and unmount cancel the current request', async () => {
  for (const change of ['filter', 'page', 'remove', 'logout', 'close', 'unmount']) {
    const fixture = await mountModelPrices()
    let unmounted = false
    try {
      await fixture.click('价格说明')
      if (change === 'filter') {
        const input = fixture.elements(node => node.tag === 'input' && node.props['aria-label'] === '搜索本页模型')[0]!
        ;(input.props['onUpdate:modelValue'] as (value: string) => void)('另一模型')
      } else if (change === 'page') await fixture.click('下一页模型')
      else if (change === 'remove') fixture.catalogData.value = { ...fixture.catalogData.value, items: [fixture.secondModel] }
      else if (change === 'logout') fixture.session.value = null
      else if (change === 'close') await fixture.click('价格说明')
      else { fixture.close(); unmounted = true }
      assert.equal(fixture.requests[0]!.options.signal.aborted, true, change)
      await settlePrice()
      assert.equal(fixture.requests.length, 1, change)
      fixture.requests[0]!.result.resolve(fixture.price(0, '111.111'))
      await settlePrice()
      assert.doesNotMatch(fixture.message(), /111\.111|正在加载|重试价格/, change)
    } finally { if (!unmounted) fixture.close() }
  }
})

test('model price errors remain visible until a fresh explicit retry and close removes live content', async () => {
  const fixture = await mountModelPrices()
  try {
    await fixture.click('价格说明')
    fixture.requests[0]!.result.reject({ statusCode: 503 })
    await settlePrice()
    assert.equal(fixture.elements(node => node.props.role === 'alert').length, 1)
    await settlePrice()
    assert.match(fixture.message(), /暂时无法读取模型价格/)
    await fixture.click('重试价格')
    assert.equal(fixture.requests.length, 2)
    assert.equal(fixture.elements(node => node.props.role === 'alert').length, 0)
    fixture.requests[1]!.result.resolve(fixture.price(1, '0'))
    await settlePrice()
    assert.match(fixture.message(), /USD 0 \/ 百万 Token/)
    await fixture.click('价格说明')
    assert.doesNotMatch(fixture.message(), /USD|观察时间|正在加载/)
    assert.equal(fixture.elements(node => node.props['aria-live'] !== undefined).length, 0)
    await fixture.click('价格说明')
    assert.equal(fixture.requests.length, 3)
  } finally { fixture.close() }
})

test('model price 404 rechecks the catalog and keeps only a current still-visible unavailable error', async () => {
  for (const outcome of ['visible', 'removed', 'switched']) {
    const fixture = await mountModelPrices()
    try {
      const refresh = deferred<void>()
      fixture.setRefresh(async () => {
        if (outcome === 'visible') fixture.catalogPending.value = true
        await refresh.promise
        fixture.catalogPending.value = false
      })
      await fixture.click('价格说明')
      fixture.requests[0]!.result.reject({ statusCode: 404 })
      await settlePrice()
      assert.equal(fixture.refreshes(), 1)
      if (outcome === 'removed') fixture.catalogData.value = { ...fixture.catalogData.value, items: [fixture.secondModel] }
      if (outcome === 'switched') { fixture.account.value = fixture.secondAccount; await fixture.click('价格说明', 1) }
      refresh.resolve()
      await settlePrice()
      if (outcome === 'visible') { assert.match(fixture.message(), /模型已不可提供/); assert.equal(fixture.elements(node => node.props.role === 'alert').length, 1) }
      else assert.doesNotMatch(fixture.message(), /模型已不可提供/)
      if (outcome === 'switched') assert.match(fixture.message(), /正在加载/)
    } finally { fixture.close() }
  }
})

test('model price exact rendering distinguishes fixed requests, dynamic rules and unknown without invented rates', async () => {
  const fixture = await mountModelPrices()
  try {
    for (const kind of ['fixed_request', 'dynamic', 'unknown']) {
      await fixture.click('价格说明')
      const common = fixture.price()
      const response = kind === 'fixed_request'
        ? { ...common, kind, rates: [{ category: 'request', unit: 'per_request', amount: '0' }], includedInInput: [] }
        : kind === 'dynamic'
          ? { ...common, kind, groupMultiplier: null, rates: [], includedInInput: [], dependencies: ['context_length', 'request', 'quantity'], contextBounds: [{ operator: 'lte', tokens: 1024 }] }
          : { ...common, kind, currency: null, groupMultiplier: null, rates: [], includedInInput: [], reason: 'unconfigured' }
      fixture.requests.at(-1)!.result.resolve(response)
      await settlePrice()
      if (kind === 'fixed_request') { assert.match(fixture.message(), /USD 0 \/ 次请求/); assert.doesNotMatch(fixture.message(), /百万 Token/) }
      else if (kind === 'dynamic') { assert.match(fixture.message(), /完整输入上下文、请求内容、实际用量/); assert.match(fixture.message(), /不超过 1024 Token/); assert.doesNotMatch(fixture.message(), /USD \d/) }
      else { assert.match(fixture.message(), /暂无法确认该模型的费率/); assert.doesNotMatch(fixture.message(), /USD|×|百万 Token|次请求/) }
      const time = fixture.elements(node => node.tag === 'time')[0]!
      assert.equal(time.props.datetime, '2026-11-21T09:30:00.000Z')
      assert.equal(priceText(time), '2026年11月21日 09:30 UTC')
      await fixture.click('价格说明')
    }
  } finally { fixture.close() }
})

test('model price disclosure has four columns, safe distinct targets and an independently named region', async () => {
  const fixture = await mountModelPrices()
  try {
    assert.equal(fixture.elements(node => node.tag === 'th').length, 4)
    const triggers = fixture.buttons('价格说明')
    const targets = triggers.map(trigger => trigger.props['aria-controls'])
    assert.equal(new Set(targets).size, 2)
    for (const target of targets) { assert.equal(typeof target, 'string'); assert.doesNotMatch(target as string, /model|中文|[<>/]/) }
    await fixture.click('价格说明')
    assert.equal(triggers[0]!.props['aria-expanded'], true)
    assert.equal(fixture.elements(node => node.props.id === targets[0]).length, 1)
    assert.equal(fixture.elements(node => node.props.role === 'region' && node.props['aria-label'] === '隔离模型的价格说明').length, 1)
    assert.equal(fixture.elements(node => node.tag === 'td' && node.props.colspan === '4').length, 2)
    await fixture.click('价格说明')
    assert.equal(fixture.elements(node => node.props.role === 'region').length, 0)
  } finally { fixture.close() }
})

test('price access reconciliation also rejects a canceled lifetime with unchanged identities', async () => {
  const fixture = await mountAccessReconciliation()
  try {
    const reconciliation = fixture.accounts.checkAccess({ statusCode: 401 }, fixture.guard)
    const originalSession = fixture.session.value
    fixture.controller.abort()
    fixture.requests[0]!.result.resolve(fixture.nextSession)
    await reconciliation
    assert.equal(fixture.session.value, originalSession)
    assert.equal(fixture.requests.length, 1)
  } finally { fixture.close() }
})

test('model price permission errors pass their exact captured cancellation lifetime to access reconciliation', async () => {
  for (const statusCode of [401, 403]) {
    const fixture = await mountModelPrices()
    try {
      const access = deferred<void>()
      fixture.setAccessCheck(() => access.promise)
      await fixture.click('价格说明')
      fixture.requests[0]!.result.reject({ statusCode })
      await settlePrice()
      assert.equal(fixture.accessChecks(), 1)
      assert.equal(fixture.accessGuards[0]!.signal, fixture.requests[0]!.options.signal)
      assert.equal(fixture.accessGuards[0]!.isCurrent(), true)
      await fixture.click('价格说明', 1)
      assert.equal(fixture.accessGuards[0]!.signal.aborted, true)
      assert.equal(fixture.accessGuards[0]!.isCurrent(), false)
      access.resolve()
      await settlePrice()
      assert.match(fixture.message(), /正在加载/)
      assert.doesNotMatch(fixture.message(), /账户权限/)
    } finally { fixture.close() }
  }
})

test('model price dynamic without recognized conditions stays explanatory and mismatched models stay unavailable', async () => {
  const fixture = await mountModelPrices()
  try {
    await fixture.click('价格说明')
    fixture.requests[0]!.result.resolve({ ...fixture.price(), kind: 'dynamic', currency: null, groupMultiplier: null, rates: [], includedInInput: [], dependencies: [], contextBounds: [] })
    await settlePrice()
    assert.match(fixture.message(), /具体费率取决于网关定价规则/)
    assert.doesNotMatch(fixture.message(), /USD \d|暂无法确认该模型的费率/)
    await fixture.click('价格说明')
    await fixture.click('价格说明')
    fixture.requests[1]!.result.resolve({ ...fixture.price(1, '111.111'), modelId: 'wrong-model' })
    await settlePrice()
    assert.doesNotMatch(fixture.message(), /111\.111/)
    assert.equal(fixture.elements(node => node.props.role === 'alert').length, 1)
  } finally { fixture.close() }
})

test('model price lifetime ends when an outer loading or error state hides its table', async t => {
  for (const change of ['wallet_pending', 'wallet_error', 'state_error', 'catalog_pending']) {
    await t.test(change, async () => {
      const fixture = await mountModelPrices()
      try {
        await fixture.click('价格说明')
        if (change === 'wallet_pending') fixture.walletPending.value = true
        else if (change === 'wallet_error') fixture.walletError.value = { statusCode: 503 }
        else if (change === 'state_error') fixture.walletStateError.value = { statusCode: 503 }
        else fixture.catalogPending.value = true
        assert.equal(fixture.requests[0]!.options.signal.aborted, true)
        await settlePrice()
        fixture.requests[0]!.result.resolve(fixture.price(0, '111.111'))
        fixture.walletPending.value = false
        fixture.walletError.value = null
        fixture.walletStateError.value = null
        fixture.catalogPending.value = false
        await settlePrice()
        assert.equal(fixture.requests.length, 1)
        assert.doesNotMatch(fixture.message(), /111\.111|重试价格|正在加载/)
        assert.equal(fixture.buttons('价格说明').filter(button => button.props['aria-expanded'] === true).length, 0)
      } finally { fixture.close() }
    })
  }
})
