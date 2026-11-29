import assert from 'node:assert/strict'
import test from 'node:test'
import { rechargeReturn } from '../server/utils/recharge-return.ts'

const account = '11111111-1111-4111-8111-111111111111'
const receipt = '22222222-2222-4222-8222-222222222222'

test('the return keeps only the original account and receipt as a temporary same-site redirect', () => {
  const response = rechargeReturn(account, receipt)
  assert.equal(response.status, 303)
  assert.equal(response.headers.get('location'), `/billing/recharge/${receipt}?account=${account}`)
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.body, null)
})

test('the return refuses invalid, escaped and nil identifiers without a redirect', () => {
  for (const malformed of [undefined, '00000000-0000-0000-0000-000000000000', '//outside.example.test', `${receipt}%2f`, `${receipt}?paid=true`, `${receipt}\r\n`]) {
    assert.equal(rechargeReturn(account, malformed).status, 404)
    assert.equal(rechargeReturn(malformed, receipt).headers.get('location'), null)
  }
})
