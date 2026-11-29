import type { FleetAccountAction, FleetAction, FleetJobStatus, FleetJobSummary, FleetRegistrationTarget, FleetWorkspaceOperation } from '@momo/platform-contracts'
import { workspaceLabels } from './platform.ts'

export const fleetActionLabels: Record<FleetAction, string> = {
  provision: '创建工作区', suspend: '暂停工作区', resume: '恢复工作区', retain: '保留工作区数据',
  purge: '彻底删除工作区', upgrade: '升级工作区', recover: '恢复任务', rollback: '回滚版本',
}

const jobStatusLabels: Record<FleetJobStatus, string> = {
  queued: '等待执行', running: '执行中', recovering: '需要核对', succeeded: '已完成', failed: '执行失败', cancelled: '已取消',
}
const phaseLabels = new Map([
  ['queued', '已登记，等待主机接收'], ['claimed', '已派给主机'], ['host_in_progress', '主机已报告进展'],
  ['host_confirmed', '主机已确认执行'], ['host_effect_unconfirmed', '执行结果未确认'],
  ['dispatch_refused', '派发前已停止'], ['recovery_delegated', '已交由关联的恢复任务处理'],
])
const errorMessages = new Map([
  ['host_busy', '主机正在处理其他任务。'], ['host_offline', '暂时无法连接主机。'],
  ['identity_conflict', '主机身份与登记记录不一致。'], ['health_failed', '运行环境未通过健康检查。'],
  ['artifact_invalid', '软件包未通过验证。'], ['operator_required', '登记此任务的账号已失去运营权限。'],
  ['backup_restore_required', '需要先恢复备份。'], ['execution_failed', '主机未能完成操作。'],
  ['effect_unknown', '暂时无法确认操作结果。'], ['input_conflict', '主机的任务记录与本次登记不一致。'],
  ['fleet_revision_conflict', '主机的工作区记录已更新。'], ['fleet_release_architecture', '软件包与主机架构不匹配。'],
  ['fleet_assignment_conflict', '工作区已不属于登记的主机。'], ['fleet_lifecycle_conflict', '工作区当前状态不再允许此操作。'],
  ['fleet_source_conflict', '任务与待恢复记录的范围不一致。'],
])

export function fleetJobPresentation(job: Pick<FleetJobSummary, 'status' | 'phase' | 'errorCode'>) {
  const confirmed = job.status === 'recovering' && job.phase === 'host_confirmed'
  const dispatched = job.status === 'running' && job.phase === 'claimed'
  return {
    status: confirmed ? '等待平台确认' : dispatched ? '等待主机报告' : jobStatusLabels[job.status] ?? '状态未知',
    phase: phaseLabels.get(job.phase) ?? (job.status === 'succeeded' ? '已记录完成结果' : '暂未识别当前阶段'),
    detail: confirmed ? '已收到主机的执行结果。工作区的最终状态尚未确认。'
      : job.status === 'recovering' ? '请核对这条任务的处理结果，再登记其他操作。' : null,
    error: job.errorCode ? errorMessages.get(job.errorCode) ?? '未能取得详细原因。请刷新任务查看最新状态。' : null,
  }
}

export const fleetRegistrationStoragePrefix = 'momo:fleet-registration:'

export const fleetRegistrationConfirmation: Record<FleetAccountAction, string> = {
  suspend: '暂停后，工作区将停止运行。',
  resume: '此操作请求重新启动工作区。',
  retain: '工作区将停止运行，数据和主机账号会保留。',
  purge: '工作区的数据将被永久删除，且无法撤销。',
}

const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
const revision = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const accountAction = (value: unknown): value is FleetAccountAction => typeof value === 'string' && Object.hasOwn(fleetRegistrationConfirmation, value)

const fleetAction = (value: unknown): value is FleetAction => typeof value === 'string' && Object.hasOwn(fleetActionLabels, value)
const jobStatus = (value: unknown): value is FleetJobStatus => typeof value === 'string' && Object.hasOwn(jobStatusLabels, value)

export function fleetWorkspaceOperation(value: unknown): FleetWorkspaceOperation | null | undefined {
  const operation = object(value)?.operation
  if (operation === null) return null
  const row = object(operation)
  if (!row) return
  const { action, status, updatedAt, scope, phase, errorCode } = row
  if (!fleetAction(action) || !jobStatus(status) || typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) return
  const base = { action, status, updatedAt }
  if (scope === 'batch') return { ...base, scope }
  if (scope === 'workspace' && typeof phase === 'string' && (errorCode === null || typeof errorCode === 'string')) {
    return { ...base, scope, phase, errorCode }
  }
}

export function fleetWorkspaceOperationPresentation(operation: FleetWorkspaceOperation) {
  if (operation.scope === 'batch') return { status: jobStatusLabels[operation.status], phase: null, error: null, detail: '这是批量操作的整体进度。' }
  const job = fleetJobPresentation(operation)
  return { status: job.status, phase: job.phase,
    error: operation.errorCode ? '请联系管理员了解处理情况。' : null,
    detail: operation.status === 'recovering' && operation.phase === 'host_confirmed' ? job.detail : null }
}

export function fleetRegistrationTarget(value: unknown, workspaceId: string): FleetRegistrationTarget | null {
  const target = object(value)
  const workspace = object(target?.workspace), host = object(target?.host)
  if (!workspace || !uuid(workspace.id) || workspaceId !== workspace.id || !uuid(workspace.organizationId)
    || typeof workspace.name !== 'string' || typeof workspace.organizationName !== 'string'
    || typeof workspace.status !== 'string' || !Object.hasOwn(workspaceLabels, workspace.status)
    || !host || !uuid(host.id) || typeof host.name !== 'string' || !revision(host.registryRevision)
    || !Array.isArray(target?.allowedActions) || !target.allowedActions.every(accountAction)) return null
  return value as FleetRegistrationTarget
}

interface FleetRegistrationIntent {
  body: string
  hostId: string
  workspaceId: string
  action: FleetAccountAction
}

export function parseFleetRegistrationIntent(body: string | null): Readonly<FleetRegistrationIntent> | null {
  if (!body || body.length > 1024) return null
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return null }
  const input = object(parsed)
  if (!input || Object.keys(input).length !== 5) return null
  const { requestId, hostId, workspaceIds, action, expectedRevision } = input
  if (!uuid(requestId) || !uuid(hostId) || !Array.isArray(workspaceIds) || workspaceIds.length !== 1 || !uuid(workspaceIds[0])
    || !accountAction(action) || !revision(expectedRevision)) return null
  return { body, hostId, workspaceId: workspaceIds[0], action }
}

export function fleetRegistrationIntent(target: FleetRegistrationTarget, action: FleetAccountAction, requestId: string, confirmation: string) {
  if (!target.allowedActions.includes(action) || action === 'purge' && confirmation !== target.workspace.name) return null
  return parseFleetRegistrationIntent(JSON.stringify({ requestId, hostId: target.host.id, workspaceIds: [target.workspace.id],
    action, expectedRevision: target.host.registryRevision }))
}

export function fleetRegistrationReceipt(intent: FleetRegistrationIntent, value: unknown) {
  const job = object(object(value)?.job)
  if (!job || !uuid(job.id) || job.hostId !== intent.hostId || job.action !== intent.action
    || !Array.isArray(job.workspaceIds) || job.workspaceIds.length !== 1 || job.workspaceIds[0] !== intent.workspaceId
    || !jobStatus(job.status) || typeof job.phase !== 'string'
    || job.errorCode !== null && typeof job.errorCode !== 'string') return null
  return { id: job.id, hostId: job.hostId, workspaceIds: [intent.workspaceId], action: job.action,
    status: job.status, phase: job.phase, errorCode: job.errorCode }
}
