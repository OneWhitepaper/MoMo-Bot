import { workspaceMemberDelete, workspaceMemberPatch, workspaceMemberUserId, workspacePortalUuid, type WorkspaceRole } from '@momo/platform-contracts'

export const workspaceMemberIntentPrefix = 'momo:workspace-member-intent:'
type Selection = { requestId: string; organizationId: string; workspaceId: string; actorUserId: string; userId: string; expectedRole: WorkspaceRole | null; role: WorkspaceRole | null }
export type WorkspaceMemberIntent = Readonly<Selection & { path: string; method: 'PATCH' | 'DELETE'; body: Readonly<{ requestId: string; expectedRole: WorkspaceRole | null; role?: WorkspaceRole }> }>

export function createWorkspaceMemberIntent(input: Selection): WorkspaceMemberIntent {
  if (!workspacePortalUuid.test(input.workspaceId) || !workspacePortalUuid.test(input.organizationId) ||
    !workspaceMemberUserId.test(input.actorUserId) || !workspaceMemberUserId.test(input.userId)) throw new Error('Invalid member operation')
  const body = input.role === null ? workspaceMemberDelete.parse({ requestId: input.requestId, expectedRole: input.expectedRole })
    : workspaceMemberPatch.parse({ requestId: input.requestId, expectedRole: input.expectedRole, role: input.role })
  return Object.freeze({ ...input, path: `/api/platform/v1/workspaces/${input.workspaceId}/members/${input.userId}`,
    method: input.role === null ? 'DELETE' : 'PATCH', body: Object.freeze(body) })
}

export function workspaceMemberReceiptMatches(value: unknown, intent: WorkspaceMemberIntent): boolean {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 2) return false
  const response = value as { status?: unknown; receipt?: unknown }
  if (response.status !== 'platform_grant_recorded' || !response.receipt || typeof response.receipt !== 'object') return false
  const receipt = response.receipt as Record<string, unknown>
  return Object.keys(receipt).length === 9 &&
    (['requestId', 'organizationId', 'workspaceId', 'actorUserId', 'userId', 'expectedRole', 'role'] as const).every(key => receipt[key] === intent[key]) &&
    typeof receipt.changed === 'boolean' && typeof receipt.recordedAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(receipt.recordedAt) && Number.isFinite(Date.parse(receipt.recordedAt))
}
