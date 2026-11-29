import assert from 'node:assert/strict'
import { test } from 'node:test'
import { workspaceMemberProxyInput } from '../server/utils/workspace-member-proxy.ts'

const path = '/api/platform/v1/workspaces/18533aa3-5902-42e7-adde-de51e8d6c3ec/members/target_1'
const input = { rawTarget: path, pathname: path, method: 'PATCH', headers: { cookie: 'fixture-only' } }
test('member proxy admits only exact bounded account mutation routes', () => {
  assert.deepEqual(workspaceMemberProxyInput(input), { member: true })
  assert.deepEqual(workspaceMemberProxyInput({ ...input, method: 'DELETE' }), { member: true })
  assert.deepEqual(workspaceMemberProxyInput({ ...input, method: 'POST' }), { member: true, error: 400 })
  for (const rawTarget of [`${path}?x=1`, `${path}#fragment`, path.replace('/target_1', '/target%5f1'), path.replace('/members/', '/other/../members/')]) {
    assert.deepEqual(workspaceMemberProxyInput({ ...input, rawTarget }), { member: true, error: 400 })
  }
  assert.deepEqual(workspaceMemberProxyInput({ ...input, headers: { authorization: 'Bearer fixture' } }), { member: true, error: 401 })
  assert.deepEqual(workspaceMemberProxyInput({ ...input, headers: {} }), { member: true, error: 401 })
  assert.deepEqual(workspaceMemberProxyInput({ ...input, rawTarget: '/api/platform/v1/workspaces/a/members', pathname: '/api/platform/v1/workspaces/a/members', method: 'GET' }), { member: false })
})
