import { runtimeUsagePageSchema, type RuntimeUsagePage } from '@momo/platform-contracts/workspace-usage'
import type { Ref } from 'vue'
import { readRuntimeUsageCsv, runtimeReportPath, runtimeUsageCsvName, runtimeUsageError } from '~/utils/workspace-usage'

const requestTimeout = 12_000
const sameSnapshot = (a: RuntimeUsagePage, b: RuntimeUsagePage) => a.snapshotId === b.snapshotId && a.asOf === b.asOf &&
  a.rowCount === b.rowCount && a.appliedSettingsRevision === b.appliedSettingsRevision && a.pricingSync === b.pricingSync &&
  a.sellingCurrency === b.sellingCurrency && JSON.stringify(a.totals) === JSON.stringify(b.totals)

export function useWorkspaceUsage(workspaceId: Ref<string | undefined>, month: Ref<string>) {
  const { session, organization, request } = usePlatform()
  const key = computed(() => JSON.stringify([session.value?.user.id, organization.value?.id, workspaceId.value, month.value]))
  const page = shallowRef<RuntimeUsagePage | null>(null)
  const error = shallowRef<ReturnType<typeof runtimeUsageError> | null>(null)
  const pending = ref(false)
  const downloading = ref(false)
  const expired = ref(false)
  const offset = ref(0)
  let scope = new AbortController()

  function clearReport() {
    page.value = null
    offset.value = 0
  }

  async function load(path: string, after = 0) {
    const current = scope
    const selected = page.value
    const requestedMonth = month.value
    pending.value = true
    error.value = null
    try {
      const input = await request<unknown>(path, { signal: AbortSignal.any([current.signal, AbortSignal.timeout(requestTimeout)]), credentials: 'same-origin', retry: 0 })
      if (current !== scope || current.signal.aborted) return
      const value = runtimeUsagePageSchema.parse(input)
      const reached = after + value.rows.length
      if (value.month !== requestedMonth || reached > value.rowCount || value.rowCount > 0 && !value.rows.length ||
        value.nextAfter !== (reached < value.rowCount ? reached : null) || value.rows.some(row => !row.day.startsWith(`${requestedMonth}-`)) ||
        after > 0 && (!selected || !sameSnapshot(selected, value))) throw new Error('Unexpected usage report')
      offset.value = after
      page.value = value
    } catch (cause) {
      if (current !== scope || current.signal.aborted) return
      const issue = runtimeUsageError(cause)
      if (issue.kind === 'denied') clearReport()
      if (issue.kind === 'expired') expired.value = true
      error.value = issue
    } finally {
      if (current === scope && !current.signal.aborted) pending.value = false
    }
  }

  function reset() {
    scope.abort()
    scope = new AbortController()
    clearReport()
    error.value = null
    pending.value = false
    expired.value = false
    downloading.value = false
  }

  function refresh() {
    if (pending.value || downloading.value || !workspaceId.value) return
    const path = runtimeReportPath(workspaceId.value, month.value)
    if (!path) return
    reset()
    return load(path)
  }

  function next() {
    const selected = page.value
    const id = workspaceId.value
    if (!selected?.nextAfter || !id || pending.value || downloading.value || expired.value) return
    const path = runtimeReportPath(id, selected.month, { snapshotId: selected.snapshotId, after: selected.nextAfter })
    if (path) return load(path, selected.nextAfter)
  }

  async function download() {
    const selected = page.value
    const id = workspaceId.value
    if (!selected || !id || pending.value || downloading.value || expired.value) return
    const path = runtimeReportPath(id, selected.month, { snapshotId: selected.snapshotId })
    if (!path) return
    const current = scope
    const signal = AbortSignal.any([current.signal, AbortSignal.timeout(requestTimeout)])
    downloading.value = true
    error.value = null
    try {
      const response = await fetch(path, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal })
      const file = await readRuntimeUsageCsv(response, selected.month, signal)
      if (current !== scope || signal.aborted) return
      const href = URL.createObjectURL(file)
      const link = document.createElement('a')
      link.href = href
      link.download = runtimeUsageCsvName(selected.month)
      link.click()
      setTimeout(() => URL.revokeObjectURL(href), 0)
    } catch (cause) {
      if (current !== scope || current.signal.aborted) return
      const issue = runtimeUsageError(cause)
      if (issue.kind === 'denied') clearReport()
      if (issue.kind === 'expired') expired.value = true
      error.value = issue
    } finally {
      if (current === scope && !current.signal.aborted) downloading.value = false
    }
  }

  let mounted = false
  watch(key, () => { reset(); if (mounted) void refresh() }, { flush: 'sync' })
  onMounted(() => { mounted = true; void refresh() })
  onScopeDispose(() => scope.abort())

  return { page, error, pending, downloading, expired, offset, refresh, next, download }
}
