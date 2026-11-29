import { workspaceSettingsId } from '@momo/platform-contracts'
import { errorStatus } from './platform.ts'

const monthShape = /^\d{4}-(0[1-9]|1[0-2])$/u
const snapshotShape = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u
const csvType = 'text/csv; charset=utf-8'
const maximumCsvBytes = 2 * 1024 * 1024

export function usageMonths(now: Date) {
  return Array.from({ length: 12 }, (_, offset) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1)).toISOString().slice(0, 7))
}

export function runtimeReportPath(workspaceId: string, month: string, pinned?: { snapshotId: string; after?: number }) {
  if (!workspaceSettingsId(`/api/platform/v1/workspaces/${workspaceId}/settings`) || !monthShape.test(month)) return null
  const query = new URLSearchParams({ month })
  let extension = ''
  if (pinned) {
    if (!snapshotShape.test(pinned.snapshotId)) return null
    query.set('snapshot', pinned.snapshotId)
    if (pinned.after === undefined) extension = '.csv'
    else {
      if (!Number.isInteger(pinned.after) || pinned.after < 1 || pinned.after > 5_000) return null
      query.set('after', String(pinned.after))
    }
  }
  return `/api/platform/v1/workspaces/${workspaceId}/runtime-usage${extension}?${query}`
}

export function runtimeUsageCsvName(month: string) { return `momo-runtime-usage-${month}.csv` }

export function runtimeUsageError(error: unknown) {
  switch (errorStatus(error)) {
    case 401: case 403: case 404: return { kind: 'denied', message: '工作区不存在或你没有查看用量的权限。' } as const
    case 410: return { kind: 'expired', message: '此用量快照已过期。请刷新报表，生成新的快照后再翻页或下载。' } as const
    case 422: return { kind: 'too_large', message: '所选月份的明细超过单次报表上限。请选择其他月份。' } as const
    case 429: return { kind: 'busy', message: '工作区当前处理的报表过多，请稍后重试。' } as const
    default: return { kind: 'unavailable', message: '暂时无法读取工作区用量，请稍后重试。' } as const
  }
}

export async function readRuntimeUsageCsv(response: Response, month: string, signal: AbortSignal) {
  if (response.status !== 200) throw { status: response.status }
  const length = response.headers.get('x-momo-runtime-usage-bytes') ?? ''
  const expected = Number(length)
  if (!monthShape.test(month) || response.headers.get('content-type') !== csvType ||
    response.headers.get('content-disposition') !== `attachment; filename="${runtimeUsageCsvName(month)}"` ||
    !/^[1-9]\d{0,6}$/u.test(length) || expected > maximumCsvBytes || !response.body) throw new Error('Unexpected CSV response')
  signal.throwIfAborted()
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const bytes = new Uint8Array(expected)
    let used = 0
    for (;;) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (used + value.byteLength > expected) throw new Error('CSV exceeds verified length')
      bytes.set(value, used)
      used += value.byteLength
    }
    if (used !== expected) throw new Error('CSV body is incomplete')
    return new Blob([bytes], { type: csvType })
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}
