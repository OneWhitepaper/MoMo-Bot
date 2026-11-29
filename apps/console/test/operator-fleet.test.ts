import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { FleetRegistrationTarget } from '@momo/platform-contracts'
import { fleetJobPresentation, fleetRegistrationIntent, fleetRegistrationReceipt, fleetWorkspaceOperation, fleetWorkspaceOperationPresentation, parseFleetRegistrationIntent } from '../app/utils/operator-fleet.ts'

test('Fleet job progress distinguishes dispatch and a host receipt from platform completion', () => {
  const queued = fleetJobPresentation({ status: 'queued', phase: 'queued', errorCode: null })
  assert.equal(queued.status, '等待执行')
  assert.equal(queued.phase, '已登记，等待主机接收')

  const dispatched = fleetJobPresentation({ status: 'running', phase: 'claimed', errorCode: null })
  assert.equal(dispatched.status, '等待主机报告')
  assert.equal(dispatched.phase, '已派给主机')

  const confirmed = fleetJobPresentation({ status: 'recovering', phase: 'host_confirmed', errorCode: null })
  assert.equal(confirmed.status, '等待平台确认')
  assert.equal(confirmed.phase, '主机已确认执行')
  assert.match(confirmed.detail ?? '', /工作区.*尚未确认/u)

  const settled = fleetJobPresentation({ status: 'succeeded', phase: 'finished', errorCode: null })
  assert.equal(settled.status, '已完成')
  assert.equal(settled.phase, '已记录完成结果')
})

test('Fleet readback gives useful stable errors without displaying host text or promising recovery', () => {
  const uncertain = fleetJobPresentation({ status: 'recovering', phase: 'host_effect_unconfirmed', errorCode: 'backup_restore_required' })
  assert.equal(uncertain.status, '需要核对')
  assert.equal(uncertain.phase, '执行结果未确认')
  assert.equal(uncertain.error, '需要先恢复备份。')

  const rejected = fleetJobPresentation({ status: 'cancelled', phase: 'dispatch_refused', errorCode: 'fleet_assignment_conflict' })
  assert.equal(rejected.phase, '派发前已停止')
  assert.equal(rejected.error, '工作区已不属于登记的主机。')

  const unknown = fleetJobPresentation({ status: 'recovering', phase: 'fixture_private_phase', errorCode: 'fixture_private_error' })
  assert.equal(unknown.phase, '暂未识别当前阶段')
  assert.match(unknown.error ?? '', /未能取得详细原因/u)
  assert.doesNotMatch(JSON.stringify(unknown), /fixture_private/u)
})

test('Tenant progress labels a batch without showing its phase, error or fleet identifiers', () => {
  const base = { action: 'upgrade', status: 'recovering', updatedAt: '2026-11-23T12:00:00.000Z' }
  const operation = fleetWorkspaceOperation({ operation: { ...base, scope: 'batch', phase: 'host_confirmed', errorCode: 'host_busy', hostId: 'hidden' } })
  assert.ok(operation)
  assert.deepEqual(operation, { ...base, scope: 'batch' })
  assert.deepEqual(fleetWorkspaceOperationPresentation(operation), { status: '需要核对', phase: null, error: null, detail: '这是批量操作的整体进度。' })
  const single = fleetWorkspaceOperation({ operation: { ...base, scope: 'workspace', phase: 'host_confirmed', errorCode: null } })
  assert.ok(single)
  assert.equal(fleetWorkspaceOperationPresentation(single).status, '等待平台确认')
  assert.match(fleetWorkspaceOperationPresentation(single).detail ?? '', /工作区.*尚未确认/u)
  assert.deepEqual(fleetWorkspaceOperationPresentation({ ...single, scope: 'workspace', phase: 'host_effect_unconfirmed', errorCode: 'effect_unknown' }), {
    status: '需要核对', phase: '执行结果未确认', error: '请联系管理员了解处理情况。', detail: null,
  })
  assert.equal(fleetWorkspaceOperation({ operation: { ...base, scope: 'workspace' } }), undefined)
  assert.equal(fleetWorkspaceOperation({ operation: null }), null)
})

const ids = {
  requestId: 'c5b967c1-acea-4cf6-88a9-3c905692dd1e', hostId: '44b971eb-4398-4d4d-97b0-3f637d2f28c9',
  workspaceId: 'ffdf7942-f99e-4d13-ba13-930205c88f03', organizationId: '55501fb1-387f-4a9b-b626-036a47f9f489',
  jobId: 'b5e1eca6-cacf-445d-9675-46c04a6d6450',
}
const target: FleetRegistrationTarget = {
  workspace: { id: ids.workspaceId, name: '测试工作区', organizationId: ids.organizationId, organizationName: '测试组织', status: 'retained' },
  host: { id: ids.hostId, name: '测试主机', registryRevision: 7 }, allowedActions: ['purge'],
}

test('Fleet registration binds the permitted action to the looked-up host, target and revision', () => {
  assert.equal(fleetRegistrationIntent(target, 'resume', ids.requestId, ''), null)
  assert.equal(fleetRegistrationIntent(target, 'purge', ids.requestId, ` ${target.workspace.name}`), null)
  const intent = fleetRegistrationIntent(target, 'purge', ids.requestId, target.workspace.name)
  assert.ok(intent)
  assert.deepEqual(JSON.parse(intent.body), { requestId: ids.requestId, hostId: ids.hostId,
    workspaceIds: [ids.workspaceId], action: 'purge', expectedRevision: 7 })
  assert.deepEqual(parseFleetRegistrationIntent(`${intent.body} `), { ...intent, body: `${intent.body} ` })
  assert.equal(parseFleetRegistrationIntent(JSON.stringify({ ...JSON.parse(intent.body), seedRef: 'not-a-console-field' })), null)
})

test('Fleet registration only shows a receipt for the exact action, host and workspace it submitted', () => {
  const intent = fleetRegistrationIntent(target, 'purge', ids.requestId, target.workspace.name)
  assert.ok(intent)
  const job = { id: ids.jobId, hostId: ids.hostId, workspaceIds: [ids.workspaceId], action: 'purge', status: 'queued', phase: 'queued', errorCode: null }
  assert.deepEqual(fleetRegistrationReceipt(intent, { job }), job)
  for (const replacement of [{ action: 'resume' }, { hostId: ids.requestId }, { workspaceIds: [ids.requestId] }, { status: 'invented' }]) {
    assert.equal(fleetRegistrationReceipt(intent, { job: { ...job, ...replacement } }), null)
  }
})
