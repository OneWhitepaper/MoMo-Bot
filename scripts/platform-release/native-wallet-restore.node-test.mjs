import assert from 'node:assert/strict'
import { test } from 'node:test'
import { qualifyNativeWalletRestore } from './native-wallet-restore.mjs'

test('the wallet fixture refuses an unpinned executable before starting native services', async () => {
  await assert.rejects(qualifyNativeWalletRestore('/usr/bin/true'), /exact accepted pricing gateway/u)
})

test('an isolated native SQLite restore preserves each model debit and settles exactly one later call', { timeout: 90_000 }, async () => {
  const result = await qualifyNativeWalletRestore(process.env.MOMO_VERIFY_PRICING_GATEWAY_BINARY)
  assert.equal(result.status, 'passed')
  assert.equal(result.database.sourceMode, 'wal')
  assert.ok(result.database.walBytesAfterSourceExit > 32)
  assert.deepEqual(result.database.mainWithoutWal, { persistedRows: 0, walletUsed: 0 })
  assert.equal(result.database.archiveMode, 'delete')
  assert.equal(result.database.sourceAbsentBeforeRestore, true)
  assert.equal(result.database.ownedDatabaseDescriptorsObserved, true)
  assert.deepEqual(result.before.items.map(row => row.quota), [32, 29])
  assert.deepEqual(result.restored, result.before)
  assert.deepEqual(result.after.items.map(row => row.quota), [32, 29, 617])
  assert.equal(new Set(result.after.items.map(row => row.requestId)).size, 3)
  assert.deepEqual(result.before.wallet, { remaining: 999939, used: 61, requests: 2 })
  assert.deepEqual(result.after.wallet, { remaining: 999322, used: 678, requests: 3 })
  assert.deepEqual(result.after.key, { remaining: 99322, used: 678 })
  assert.equal(result.callsAfterRestore, 1)
  assert.equal(result.paymentConfigured, false)
  assert.equal(result.network.paymentRoutesForwarded, false)
  assert.equal(result.cleanupConfirmed, true)
})
