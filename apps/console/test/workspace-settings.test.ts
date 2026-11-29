import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SettingsSync } from '@momo/platform-contracts'
import type { RuntimeSettings } from '@momo/platform-contracts/runtime-settings'
import { brandPreviewSource, buildSettingsDraft, mergeSettingsDraft, settingsForm, settingsSyncState } from '../app/utils/workspace-settings.ts'

const initial: RuntimeSettings = { brand: { name: 'MoMo 实验室', tagline: '独立工作区' }, budgets: {}, billing: {} }

function formFor(settings = initial) { return settingsForm(settings) }

test('merge compares each section independently, keeping server changes the draft did not touch', () => {
  const current: RuntimeSettings = { ...initial, billing: { currency: 'CNY' } }
  const draft: RuntimeSettings = { ...initial, budgets: { monthlyUsd: 0 } }
  assert.deepEqual(mergeSettingsDraft(initial, current, draft), {
    value: { ...current, budgets: { monthlyUsd: 0 } }, conflicts: [],
  })
})

test('merge signals divergent changes to the same section and retains the draft until a person resolves it', () => {
  const current: RuntimeSettings = { ...initial, brand: { name: '另一个品牌' }, budgets: { monthlyUsd: 25 } }
  const draft: RuntimeSettings = { ...initial, brand: { name: '草稿品牌' }, budgets: { monthlyUsd: 0 } }
  assert.deepEqual(mergeSettingsDraft(initial, current, draft), { value: draft, conflicts: ['brand', 'budgets'] })
})

test('merge treats exact replay and normalized field order as the same settings', () => {
  const current: RuntimeSettings = { brand: { tagline: '独立工作区', name: 'MoMo 实验室' }, budgets: { monthlyUsd: 0 }, billing: {} }
  const draft: RuntimeSettings = { ...initial, budgets: { monthlyUsd: 0 } }
  assert.deepEqual(mergeSettingsDraft(initial, current, draft), { value: current, conflicts: [] })
})

test('form round-trips unset versus explicit zero, including cache rates and model IDs with slashes', () => {
  const settings: RuntimeSettings = { ...initial, budgets: { monthlyUsd: 0 }, billing: { prices: {
    'default': { inputPerMillion: 0, outputPerMillion: 1 },
    'provider/model/name': { inputPerMillion: 1e-7, outputPerMillion: 0, cachedInputPerMillion: 0 },
  } } }
  assert.deepEqual(buildSettingsDraft(initial, formFor()).value, initial)
  const form = formFor(settings)
  assert.deepEqual(buildSettingsDraft(settings, form).value, settings)
  form.budgets.monthlyUsd = ''
  assert.deepEqual(buildSettingsDraft(settings, form).value?.budgets, {})
  assert.deepEqual(buildSettingsDraft({ ...initial, billing: { prices: {} } }, formFor({ ...initial, billing: { prices: {} } })).value?.billing, { prices: {} })
})

test('price rows reject duplicates and empty or invalid rates before creating a record', () => {
  const form = formFor()
  form.billing.prices = [
    { id: 1, key: ' vendor/model ', inputPerMillion: '0', outputPerMillion: '2', cachedInputPerMillion: '' },
    { id: 2, key: 'vendor/model', inputPerMillion: '4', outputPerMillion: '0', cachedInputPerMillion: '' },
  ]
  assert.match(buildSettingsDraft(initial, form).errors['price-2-key'] ?? '', /重复/u)
  form.billing.prices[1]!.key = '__proto__'
  assert.match(buildSettingsDraft(initial, form).errors['price-2-key'] ?? '', /无效/u)
  form.billing.prices[1]!.key = 'default'
  form.billing.prices[1]!.inputPerMillion = ''
  form.billing.prices[1]!.outputPerMillion = '0x10'
  assert.ok(buildSettingsDraft(initial, form).errors['price-2-inputPerMillion'])
  assert.ok(buildSettingsDraft(initial, form).errors['price-2-outputPerMillion'])
  assert.equal(buildSettingsDraft(initial, form).value, null)
})

test('brand preview admits only validated images and requires an explicit per-URL click for HTTPS', () => {
  const url = 'https://example.test/brand.png'
  assert.equal(brandPreviewSource(url, 'logo'), undefined)
  assert.equal(brandPreviewSource(url, 'logo', 'https://example.test/previous.png'), undefined)
  assert.equal(brandPreviewSource(url, 'logo', url), url)
  for (const unsafe of ['javascript:alert(1)', 'https://name:pass@example.test/brand.png', 'data:text/html,brand', 'data:image/png;base64,!!!!']) {
    assert.equal(brandPreviewSource(unsafe, 'logo', unsafe), undefined)
  }
  const inline = 'data:image/png;base64,AA=='
  assert.equal(brandPreviewSource(inline, 'logo'), inline)
})

test('the sync label preserves pending and never calls a past receipt current, even offline', () => {
  const expiry = '2026-11-22T10:00:05.000Z'
  const sync: SettingsSync = { state: 'pending', lastAppliedAt: '2026-11-22T09:59:00Z', lastSeenAt: '2026-11-22T10:00:00Z',
    snapshotRevision: 4, appliedSettingsRevision: 2, installed: { branding: 'configured', budget: 'retained', pricing: 'unset' }, expiresAt: expiry }
  assert.equal(settingsSyncState(sync, Date.parse(expiry) - 1), 'pending')
  assert.equal(settingsSyncState(sync, Date.parse(expiry)), 'stale')
  assert.equal(settingsSyncState({ ...sync, state: 'applied' }, Date.parse(expiry)), 'stale')
  assert.equal(settingsSyncState({ ...sync, state: 'unavailable' }, Date.parse(expiry)), 'unavailable')
})
