import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canonicalSoftwareExpiry, parseSoftwareIntent, planDraftIssue, softwareIntentPath, softwareOperationIsUncertain } from '../app/utils/software-plans.ts'

const requestId = 'f7d79f0f-846a-4b37-aba2-d89548953339'
const workspaceId = '883c89d2-aafb-4df4-a714-7919c772a26e'
const organizationId = '96cbe0e7-c16b-4815-8f6e-bb002ea664b6'
const grant = { intent: 'grant', requestId, expectedRevision: 4, planKey: 'workspace-pro', planRevision: 3, expiresAt: '2026-11-24T14:31:00.000Z' }
const issue = { kind: 'grant', workspaceId, organizationId, body: grant }
const plan = { requestId, planKey: 'workspace-pro', expectedLatestRevision: 3, label: '工作区专业版', features: ['branding', 'hostedAccess'], maxGrantDays: 30 }

test('a stored software operation can only replay its exact validated resource and fields', () => {
  assert.deepEqual(parseSoftwareIntent(JSON.stringify(issue)), issue)
  assert.equal(softwareIntentPath(parseSoftwareIntent(JSON.stringify(issue))!), `/api/platform/v1/operations/software/workspaces/${workspaceId}/grant`)
  const revoke = { ...issue, body: { intent: 'revoke', expectedRevision: 4, requestId } }
  assert.deepEqual(parseSoftwareIntent(JSON.stringify(revoke)), revoke)
  const planIntent = { kind: 'plan', body: plan }
  assert.deepEqual(parseSoftwareIntent(JSON.stringify(planIntent)), planIntent)
  assert.equal(softwareIntentPath(parseSoftwareIntent(JSON.stringify(planIntent))!), '/api/platform/v1/operations/software/plans')
  for (const input of [
    { ...issue, path: '/api/auth/sign-out' }, { ...issue, workspaceId: '../../sign-out' }, { ...issue, organizationId: '//other.invalid' },
    { ...issue, body: { ...grant, expiresAt: '2026-11-24' } }, { ...issue, body: { ...grant, expectedRevision: -1 } },
    { ...issue, body: { ...grant, balance: '900' } }, { ...issue, body: { ...grant, requestId: 'retry' } },
    { ...revoke, body: { ...revoke.body, planRevision: 3 } }, { ...planIntent, body: { ...plan, features: ['wallet'] } },
    { ...planIntent, body: { ...plan, features: ['branding', 'branding'] } },
  ]) assert.equal(parseSoftwareIntent(JSON.stringify(input)), null)
})

test('UTC expiry rejects date normalization and stays within the immutable plan duration', () => {
  const now = Date.parse('2026-11-22T14:30:00.000Z')
  assert.equal(canonicalSoftwareExpiry('2026-11-24T14:30', 2, now), '2026-11-24T14:30:00.000Z')
  for (const text of ['2026-11-22T14:30', '2026-11-24T14:31', '2026-11-31T12:31', '2026-11-23T14:30Z', '', '2026-11-23T24:00']) {
    assert.equal(canonicalSoftwareExpiry(text, 2, now), null)
  }
  assert.equal(planDraftIssue(plan), null)
  assert.ok(planDraftIssue({ ...plan, planKey: 'Bad-Key' }))
  assert.ok(planDraftIssue({ ...plan, label: 'bad\nlabel' }))
  assert.ok(planDraftIssue({ ...plan, maxGrantDays: 366 }))
})

test('transport failure preserves a pending ID while explicit validation failures allow draft revision', () => {
  for (const value of [undefined, 408, 425, 429, 500, 502, 503, 504]) assert.equal(softwareOperationIsUncertain(value), true)
  for (const value of [400, 401, 403, 404, 409, 413, 415, 422]) assert.equal(softwareOperationIsUncertain(value), false)
})
