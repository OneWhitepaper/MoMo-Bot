import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canonicalPortalEntry, checkedSlackDestination, peopleDestination, safePortalLoginNext, workspaceSignInEntry } from '../app/utils/workspace-portal.ts'

const id = 'ed5f196f-204c-4617-9829-ac05c9b82932'
const org = 'daba1d38-599d-46fd-8616-3920054f4734'

test('compatibility login retains only exact scoped local links', () => {
  assert.equal(canonicalPortalEntry('/slack', '/slack?bot=resource-a&workspace=fixture-a'), '/slack?workspace=fixture-a&bot=resource-a')
  assert.equal(canonicalPortalEntry('/people', '/people?workspace=fixture-a'), '/people?workspace=fixture-a')
  assert.equal(canonicalPortalEntry('/workspaces', '/workspaces'), undefined)
  for (const path of ['/people?workspace=fixture-a#fragment', '/people?workspace=fixture-a&workspace=fixture-a', '/people?workspace=fixture-a&next=/other', '/next/../people?workspace=fixture-a', '/people?workspace=wrong%2fslug']) {
    assert.equal(canonicalPortalEntry('/people', path), null)
  }
  assert.equal(safePortalLoginNext(`/workspaces/${id}/members`, `/workspaces/${id}/members`), `/workspaces/${id}/members`)
  assert.equal(safePortalLoginNext(`/workspaces/${id}/slack/resource-a`, `/workspaces/${id}/slack/resource-a?next=/other`), null)
  assert.deepEqual(peopleDestination({ workspaceId: id, organizationId: org }), { path: `/workspaces/${id}/members`, organizationId: org })
  assert.equal(peopleDestination({ workspaceId: id, organizationId: org, next: 'https://other.example.test' }), null)
  assert.equal(peopleDestination({ workspaceId: 'a/../b', organizationId: org }), null)
})

test('Slack only uses authorized absolute HTTPS links with a fixed runtime login endpoint', () => {
  const from = (entryUrl: string, code = 'runtime_sign_in_required') => ({ statusCode: 403, data: { error: { code, entryUrl } } })
  assert.equal(workspaceSignInEntry(from('https://fixture.example.test/api/auth/hosted/start')), 'https://fixture.example.test/api/auth/hosted/start')
  for (const path of ['//fixture.example.test/api/auth/hosted/start', 'http://fixture.example.test/api/auth/hosted/start', 'https://fixture.example.test/api/auth/hosted/start?x=1', 'https://fixture.example.test/other']) {
    assert.equal(workspaceSignInEntry(from(path)), null)
  }
  assert.equal(workspaceSignInEntry(from('https://fixture.example.test/api/auth/hosted/start', 'other')), null)
  const good = 'https://fixture.example.test/manage/start?workspace=fixture-a&bot=resource-a'
  assert.equal(checkedSlackDestination({ url: good }, 'resource-a'), good)
  for (const path of [good.replace('resource-a', 'resource-b'), `${good}&token=PRIVATE`, `${good}&bot=resource-a`, `${good}#fragment`, good.replace('/manage/start', '/manage%2fstart'), good.replace('fixture.example.test', 'name@fixture.example.test')]) {
    assert.equal(checkedSlackDestination({ url: path }, 'resource-a'), null)
  }
})
