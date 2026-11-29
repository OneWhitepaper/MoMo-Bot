import type { FleetJobSummary } from '@momo/platform-contracts'
import { operatorUuid } from './operator-console.ts'

interface FleetRecoveryIntent {
  body: string
  hostId: string
  workspaceId: string
  sourceOperationId: string
}

const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const statuses = new Set(['queued', 'running', 'recovering', 'succeeded', 'failed', 'cancelled'])

export function parseFleetRecoveryIntent(body: string | null, source: FleetJobSummary): Readonly<FleetRecoveryIntent> | null {
  if (!body || body.length > 2048 || !operatorUuid(source.id) || !operatorUuid(source.hostId) || source.workspaceIds.length !== 1) return null
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return null }
  const input = object(parsed)
  if (!input || Object.keys(input).length !== 7 || !operatorUuid(input.requestId) || input.action !== 'recover'
    || input.expectedRevision !== 2 || input.sourceOperationId !== source.id || input.hostId !== source.hostId
    || !Array.isArray(input.workspaceIds) || input.workspaceIds.length !== 1 || !operatorUuid(input.workspaceIds[0])
    || input.workspaceIds[0] !== source.workspaceIds[0] || !digest(input.sourceObservationSha256)) return null
  return { body, hostId: source.hostId, workspaceId: input.workspaceIds[0], sourceOperationId: source.id }
}

export function fleetRecoveryIntent(source: FleetJobSummary, requestId: string) {
  if (!source.canRecover || source.action !== 'provision' || source.status !== 'recovering'
    || source.pendingRecovery?.expectedRevision !== 2 || !digest(source.pendingRecovery.sourceObservationSha256)) return null
  return parseFleetRecoveryIntent(JSON.stringify({ requestId, hostId: source.hostId, action: 'recover', workspaceIds: source.workspaceIds,
    expectedRevision: source.pendingRecovery.expectedRevision, sourceOperationId: source.id,
    sourceObservationSha256: source.pendingRecovery.sourceObservationSha256 }), source)
}

export function fleetRecoveryReceipt(intent: FleetRecoveryIntent, value: unknown) {
  const job = object(object(value)?.job)
  if (!job || !operatorUuid(job.id) || job.id === intent.sourceOperationId || job.hostId !== intent.hostId || job.action !== 'recover'
    || !Array.isArray(job.workspaceIds) || job.workspaceIds.length !== 1 || job.workspaceIds[0] !== intent.workspaceId
    || typeof job.status !== 'string' || !statuses.has(job.status) || typeof job.phase !== 'string'
    || job.errorCode !== null && typeof job.errorCode !== 'string') return null
  return { id: job.id, hostId: intent.hostId, workspaceIds: [intent.workspaceId], action: 'recover' as const,
    status: job.status as FleetJobSummary['status'], phase: job.phase, errorCode: job.errorCode as string | null }
}
