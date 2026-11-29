import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatRechargeCny, parseRechargeReceipt, parseRechargeReceiptPage } from '../app/utils/recharge-receipts.ts'

const receipt = {
  receiptId: '60916fe9-69f0-4159-849c-25b196660660',
  offerId: 'model-credit', method: 'wxpay', currency: 'CNY', amountMinor: '1205', quotaUnits: '5000000',
  state: 'awaiting_payment', createdAt: '2026-11-22T08:20:13.000000009Z', paidAt: null, creditedAt: null,
  canResume: true, resolution: 'none', recovery: 'not_required', recordedReturnMinor: '0',
} as const

const verifiedAt = '2026-11-22T08:22:10Z'
const creditedAt = '2026-11-22T08:22:11Z'
const pending = { ...receipt, state: 'paid_credit_pending', canResume: false, paidAt: verifiedAt }

test('CNY fen formatting preserves both decimal digits without a floating point conversion', () => {
  for (const [fen, expected] of [['0', '¥0.00'], ['1', '¥0.01'], ['1205', '¥12.05'], ['900719925474099301', '¥9,007,199,254,740,993.01']]) {
    assert.equal(formatRechargeCny(fen), expected)
  }
  for (const invalid of [100, '-1', '', '00', '1e2', ' 4', '23\n', '1.00', '90071992547409930100']) {
    assert.equal(formatRechargeCny(invalid), null)
  }
})

test('receipts keep verified payment, pending credit and later financial recovery distinct', () => {
  const credited = { ...pending, state: 'credited', creditedAt, resolution: 'dispute_loss_recorded', recovery: 'review_required', recordedReturnMinor: '105' }
  const returned = { ...pending, state: 'closed_without_credit', resolution: 'funds_return_recorded', recordedReturnMinor: '1205' }
  for (const projection of [receipt, pending, credited, returned, { ...receipt, state: 'checking_payment', paidAt: verifiedAt, canResume: false }]) {
    assert.deepEqual(parseRechargeReceipt(projection), projection)
  }
})

test('invalid, inconsistent or private data fails the public receipt boundary', () => {
  for (const override of [
    { state: 'credited', canResume: false, paidAt: verifiedAt },
    { state: 'paid_credit_pending', canResume: false },
    { state: 'checking_payment', canResume: true, paidAt: verifiedAt },
    { canResume: 'false' },
    { canResume: true, resolution: 'under_review', recovery: 'review_required' },
    { state: 'closed_without_credit', canResume: false, paidAt: verifiedAt, resolution: 'funds_return_recorded', recordedReturnMinor: '105' },
    { state: 'checking_payment', canResume: false, resolution: 'funds_return_recorded', recordedReturnMinor: '1206' },
    { resolution: 'none', recordedReturnMinor: '100' },
    { currency: 'USD' }, { amountMinor: '0' }, { quotaUnits: '01' },
    { state: 'constructor' }, { method: 'toString' },
    { receiptId: '00000000-0000-0000-0000-000000000000' }, { receiptId: `${receipt.receiptId}/detail` },
    { createdAt: '2026-02-31T07:45:00Z' }, { createdAt: '2026-11-22T08:20:13' },
    { walletId: '22' }, { signature: 'fixture-data' }, { action: 'https://invalid.test/fixture' },
  ]) assert.equal(parseRechargeReceipt({ ...receipt, ...override }), null, JSON.stringify(override))
})

test('unreadable order pages cannot hide malformed rows as an empty history', () => {
  assert.deepEqual(parseRechargeReceiptPage({ items: [], nextCursor: null }), { items: [], nextCursor: null })
  assert.deepEqual(parseRechargeReceiptPage({ items: [receipt], nextCursor: 'ZXhhbXBsZQ' }), { items: [receipt], nextCursor: 'ZXhhbXBsZQ' })
  for (const invalid of [
    { items: [receipt, receipt], nextCursor: null },
    { items: [{ ...receipt, state: 'paid' }], nextCursor: null },
    { items: [], nextCursor: 'bmV4dA' },
    { items: [receipt], nextCursor: 'https://invalid.test/fixture' },
    { items: [receipt], nextCursor: 'a'.repeat(161) },
    { items: [receipt], nextCursor: null, externalAccountId: receipt.receiptId },
  ]) assert.equal(parseRechargeReceiptPage(invalid), null)
})
