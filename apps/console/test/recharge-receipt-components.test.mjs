import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { createSSRApp, h } from 'vue'
import { compileScript, parse } from 'vue/compiler-sfc'
import { renderToString } from 'vue/server-renderer'

async function loadVue(name) {
  const filename = new URL(`../app/components/${name}.vue`, import.meta.url)
  const { descriptor, errors } = parse(await readFile(filename, 'utf8'))
  assert.deepEqual(errors, [])
  const source = compileScript(descriptor, { id: name, inlineTemplate: true }).content
    .replaceAll(/from ['"]vue['"]/g, `from ${JSON.stringify(import.meta.resolve('vue'))}`)
    .replaceAll(/from ['"]~\/utils\/([a-z-]+)['"]/g, (_match, file) => `from ${JSON.stringify(new URL(`../app/utils/${file}.ts`, import.meta.url).href)}`)
  return (await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source, { mode: 'transform' })).toString('base64')}`)).default
}

const [history, receiptDetails, status, empty, resource] = await Promise.all([
  'BillingRechargeHistory', 'BillingRechargeReceipt', 'BillingRechargeStatus', 'EmptyState', 'ResourceState',
].map(loadVue))

const accountId = '4e71d04d-1d72-4f40-81f6-e803cd8eb9ef'
const otherAccountId = 'de8f2464-3d43-4a61-a987-5e95ca777123'
const receiptId = '60916fe9-69f0-4159-849c-25b196660660'
const order = {
  receiptId, offerId: 'model-credit', method: 'alipay', currency: 'CNY', amountMinor: '5431', quotaUnits: '750000',
  state: 'awaiting_payment', createdAt: '2026-11-22T08:20:00Z', paidAt: null, creditedAt: null,
  canResume: true, resolution: 'none', recovery: 'not_required', recordedReturnMinor: '0',
}
const paid = { ...order, state: 'paid_credit_pending', paidAt: '2026-11-22T08:21:00Z', canResume: false }

function render(component, props) {
  const app = createSSRApp(component, props)
  app.component('BillingRechargeStatus', status)
  app.component('ResourceState', resource)
  app.component('EmptyState', empty)
  app.component('UIcon', { render: () => h('span') })
  app.component('UBadge', { render() { return h('span', this.$slots.default?.()) } })
  app.component('UAlert', { props: ['title'], render() { return h('div', [this.title, this.$slots.actions?.()]) } })
  app.component('UButton', { render() { return h('button', {}, this.$slots.default?.()) } })
  app.component('NuxtLink', { props: ['to'], render() { return h('a', { href: this.to }, this.$slots.default?.()) } })
  return renderToString(app)
}

function renderReceipt(data, overrides = {}) {
  return render(receiptDetails, { accountId, receiptId, read: { status: 'ready', accountId, receiptId, data }, ...overrides })
}

function renderHistory(data, overrides = {}) {
  return render(history, { accountId, read: { status: 'ready', accountId, data }, ...overrides })
}

test('receipt shows that payment evidence is not a credit, announces changes and distinguishes UTC timestamps', async () => {
  const html = await renderReceipt(paid, { resumeEnabled: true })
  assert.match(html, /aria-live="polite"/)
  assert.match(html, /已确认收款，额度待到账/)
  assert.match(html, /收款核实时间/)
  assert.match(html, /2026年11月22日 08:21 UTC/)
  assert.match(html, /¥54\.31/)
  assert.match(html, /750,000/)
  assert.doesNotMatch(html, /额度已到账|继续支付/)
})

test('a receipt under verification can retain prior timestamps without presenting a credit or resuming', async () => {
  const html = await renderReceipt({ ...paid, state: 'checking_payment', creditedAt: '2026-11-22T08:22:00Z' }, { resumeEnabled: true })
  assert.match(html, /正在核对支付/)
  assert.doesNotMatch(html, /额度已到账|额度入账时间|继续支付|暂时无法读取此充值订单/)
})

test('external refund, dispute loss and recovered quota are rendered as separate facts', async () => {
  const loss = { ...paid, state: 'credited', creditedAt: '2026-11-22T08:22:00Z', resolution: 'dispute_loss_recorded', recovery: 'recovered', recordedReturnMinor: '1430' }
  const html = await renderReceipt(loss)
  assert.match(html, /额度已到账/)
  assert.match(html, /已记录拒付损失/)
  assert.match(html, /¥14\.30/)
  assert.match(html, /额度已追回/)
  const returned = await renderReceipt({ ...paid, state: 'closed_without_credit', resolution: 'funds_return_recorded', recordedReturnMinor: '5431' }, { resumeEnabled: true })
  assert.match(returned, /未发放额度/)
  assert.match(returned, /已记录外部退款/)
  assert.doesNotMatch(returned, /额度已到账|继续支付/)
})

test('only an eligible receipt with an explicitly available checkout can resume', async () => {
  assert.doesNotMatch(await renderReceipt(order), /继续支付/)
  const available = await renderReceipt(order, { resumeEnabled: true })
  assert.match(available, /未核实/)
  assert.match(available, /不会自动取消/)
  assert.equal([...available.matchAll(/继续支付/g)].length, 1)
  assert.match(available, new RegExp(`<form method="post" action="/api/platform/v1/billing-accounts/${accountId}/recharge/orders/${receiptId}/checkout">`))
  assert.doesNotMatch(available, /<input|额度已到账/)
  const unavailable = await renderReceipt({ ...order, state: 'checking_payment', canResume: false }, { resumeEnabled: true })
  assert.doesNotMatch(unavailable, /继续支付|额度已到账/)
})

test('history only links to validated orders in the current account and shows a continuation for real pages', async () => {
  const data = { items: [order], nextCursor: 'bW9tby1maXh0dXJl' }
  const html = await renderHistory(data)
  assert.match(html, new RegExp(`href="/billing/recharge/${receiptId}\\?account=${accountId}"`))
  assert.match(html, /等待付款/)
  assert.match(html, /支付宝/)
  assert.match(html, /下一页订单/)
  const switched = await renderHistory(data, { accountId: otherAccountId })
  assert.match(switched, /正在加载/)
  assert.doesNotMatch(switched, new RegExp(`${receiptId}|下一页订单|¥54\\.31`))
  const differentReceipt = await renderReceipt(order, { receiptId: otherAccountId, resumeEnabled: true })
  assert.doesNotMatch(differentReceipt, new RegExp(`${receiptId}|继续支付|¥54\\.31`))
})

test('empty history, forbidden access and malformed data remain distinguishable without leaking raw response fields', async () => {
  assert.match(await renderHistory({ items: [], nextCursor: null }), /还没有充值订单/)
  assert.match(await renderHistory(null, { read: { status: 'forbidden', accountId } }), /无权查看充值订单/)
  const bad = await renderHistory({ items: [{ ...order, walletId: 'private-wire-field' }], nextCursor: null })
  assert.match(bad, /暂时无法读取充值订单/)
  assert.match(bad, /重试/)
  assert.doesNotMatch(bad, /private-wire-field|还没有充值订单|等待付款/)
})
