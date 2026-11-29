import assert from 'node:assert/strict'
import { test } from 'node:test'
import { errorStatus, formatAmount, isValidOtp, platformError, safeReturnPath } from '../app/utils/platform.ts'

test('login return paths cannot navigate off origin or loop through login', () => {
  for (const target of ['https://example.test', '//example.test', '/\\example.test', '/\n/example.test', '/%5cexample.test', '/%2fexample.test', '/login', '/login/', '/workspaces/../login', '/%6cogin', '/%']) {
    assert.equal(safeReturnPath(target), '/', target)
  }
  assert.equal(safeReturnPath(undefined), '/')
  assert.equal(safeReturnPath(['/members']), '/')
  assert.equal(safeReturnPath('/invitations/accept?token=fixture-token'), '/invitations/accept?token=fixture-token')
  assert.equal(safeReturnPath('/workspaces'), '/workspaces')
})

test('platform error display accepts only the public structured error', () => {
  assert.equal(platformError({ data: { error: { code: 'forbidden', message: '无权访问该组织。' } } }), '无权访问该组织。')
  assert.equal(platformError({ stack: 'private traceback', data: { internal: 'secret' } }, '加载失败'), '加载失败')
  assert.equal(platformError({ data: { error: { message: {} } } }, '加载失败'), '加载失败')
  assert.equal(errorStatus({ statusCode: 401 }), 401)
  assert.equal(errorStatus({ status: 403 }), 403)
  assert.equal(errorStatus(null), undefined)
})

test('email OTP requires exactly eight ASCII digits', () => {
  for (const value of ['', '123456', '1234567', '123456789', '1234567a', '１２３４５６７８', '1234 678', ' 12345678']) {
    assert.equal(isValidOtp(value), false, value)
  }
  assert.equal(isValidOtp('01234567'), true)
})

test('money display preserves decimal digits beyond the safe integer range', () => {
  assert.equal(formatAmount('9007199254740993.01', 'CNY'), '¥9,007,199,254,740,993.01')
  assert.equal(formatAmount('999999999999999999999999.99994', 'CNY'), '¥999,999,999,999,999,999,999,999.9999')
  assert.equal(formatAmount('999999999999999999999999.99995', 'CNY'), '¥1,000,000,000,000,000,000,000,000.00')
})

test('money display rounds to at most four fractional digits with ties away from zero', () => {
  assert.equal(formatAmount('1.23444', 'CNY'), '¥1.2344')
  assert.equal(formatAmount('1.23445', 'CNY'), '¥1.2345')
  assert.equal(formatAmount('-1.23445', 'CNY'), '-¥1.2345')
  assert.equal(formatAmount('0.00005', 'CNY'), '¥0.0001')
  assert.equal(formatAmount('1.2', 'CNY'), '¥1.20')
})

test('money display rejects non-decimal amounts instead of coercing them', () => {
  for (const value of ['', ' ', ' 1.20', '1.20 ', '0x10', '1e3', 'Infinity', 'NaN', '.5', '1.', '1,234.56']) {
    assert.equal(formatAmount(value, 'CNY'), '无法读取', value)
  }
  assert.equal(formatAmount('1.20', 'not-a-currency'), '无法读取')
})

test('timestamps render the same explicit UTC value in server and browser time zones', async () => {
  const { execFileSync } = await import('node:child_process')
  const url = new URL('../app/utils/platform.ts', import.meta.url).href
  const script = `import { formatDate } from ${JSON.stringify(url)}; process.stdout.write(formatDate('2026-11-21T09:30:00.000Z'))`
  const rendered = ['UTC', 'Asia/Shanghai', 'America/Los_Angeles'].map(TZ => execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], { env: { ...process.env, TZ }, encoding: 'utf8' }))
  assert.deepEqual(rendered, Array(3).fill('2026年11月21日 09:30 UTC'))
})
