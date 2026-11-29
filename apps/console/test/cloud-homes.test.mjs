import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkedCloudHomeDestination } from '../app/utils/cloud-homes.ts'

const origin = 'https://fixture.homes.example.test'
const now = 1_800_000_000_000
const grant = { cloudContractVersion: 1, origin, code: 'ABCD-EFGH-JKLM', expiresAt: now + 60_000 }

test('Cloud handoff uses a checked same-row TLS origin, fixed pair path and fragment-only code', () => {
  assert.equal(checkedCloudHomeDestination(grant, origin, now), `${origin}/pair#code=ABCD-EFGH-JKLM`)
  for (const patch of [{ origin: 'https://other.homes.example.test' }, { origin: `${origin}/` }, { origin: `${origin}/path` }, { origin: 'http://fixture.homes.example.test' }, { origin: 'https://person@fixture.homes.example.test' }, { origin: `${origin}?` }, { origin: `${origin}#x` }, { cloudContractVersion: 2 }, { expiresAt: now }, { expiresAt: now + 60_001 }, { code: 'omb_pair_' + 'a'.repeat(43) }, { code: 'bad' }, { code: 'ABCD-EFGH-JKLM&token=secret' }]) {
    assert.equal(checkedCloudHomeDestination({ ...grant, ...patch }, origin, now), null)
  }
  assert.equal(checkedCloudHomeDestination(grant, 'http://fixture.homes.example.test', now), null)
  assert.equal(checkedCloudHomeDestination(null, origin, now), null)
})
