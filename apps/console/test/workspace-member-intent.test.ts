import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorkspaceMemberIntent, workspaceMemberReceiptMatches } from '../app/utils/workspace-member-intent.ts'

const requestId = 'c66da782-37cb-47ac-9a05-abf6a5835648'
const workspaceId = '18533aa3-5902-42e7-adde-de51e8d6c3ec'
const organizationId = '941ec472-6847-43b6-9d1a-421d7285da0c'
const scope = { requestId, workspaceId, organizationId, actorUserId: 'actor_1', userId: 'target_1', expectedRole: null, role: 'member' as const }

test('member intent keeps exact request identity and distinguishes patch from removal', () => {
  const intent = createWorkspaceMemberIntent(scope)
  assert.equal(intent.path, `/api/platform/v1/workspaces/${workspaceId}/members/target_1`)
  assert.equal(intent.method, 'PATCH')
  assert.deepEqual(intent.body, { requestId, expectedRole: null, role: 'member' })
  assert.ok(Object.isFrozen(intent) && Object.isFrozen(intent.body))
  const removed = createWorkspaceMemberIntent({ ...scope, expectedRole: 'member', role: null })
  assert.equal(removed.method, 'DELETE')
  assert.deepEqual(removed.body, { requestId, expectedRole: 'member' })
})

test('only the same scoped historical receipt can resolve an uncertain operation', () => {
  const intent = createWorkspaceMemberIntent(scope)
  const receipt = { ...scope, changed: true, recordedAt: '2026-11-23T02:00:00.000Z' }
  const result = { status: 'platform_grant_recorded', receipt }
  assert.equal(workspaceMemberReceiptMatches(result, intent), true)
  for (const replacement of [{ requestId: workspaceId }, { workspaceId: requestId }, { organizationId: workspaceId },
    { actorUserId: 'other' }, { userId: 'other' }, { expectedRole: 'admin' }, { role: null }, { changed: 'true' }, { recordedAt: 'invalid' }]) {
    assert.equal(workspaceMemberReceiptMatches({ ...result, receipt: { ...receipt, ...replacement } }, intent), false)
  }
  assert.equal(workspaceMemberReceiptMatches({ ...result, status: 'ready' }, intent), false)
  assert.equal(workspaceMemberReceiptMatches({ ...result, secret: 'unexpected' }, intent), false)
})

test('member intent refuses unsafe routes and malformed identities', () => {
  for (const replacement of [{ userId: '../other' }, { userId: 'a%2fb' }, { userId: 'a'.repeat(257) }, { actorUserId: '' },
    { requestId: 'not-a-uuid' }, { workspaceId: 'not-a-uuid' }, { organizationId: 'not-a-uuid' }, { role: 'owner' }, { expectedRole: 'owner' }]) {
    assert.throws(() => createWorkspaceMemberIntent({ ...scope, ...replacement } as typeof scope))
  }
})
