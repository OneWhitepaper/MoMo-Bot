import { workspaceSettingsId, type SaveSettings, type SettingsResponse } from '@momo/platform-contracts'
import type { Ref } from 'vue'
import { errorStatus } from '~/utils/platform'

type ScopedWorkspaceRead = {
  key: string
  status: 'ready' | 'resolve_organization' | 'not_found' | 'forbidden' | 'unavailable' | 'loading'
  value?: SettingsResponse
  targetOrganization?: string
}

export function useWorkspaceResource(workspaceId: Ref<string>, pagePath: Ref<string>) {
  const { organization, organizations, scopedOidc, session, request, selectOrganization } = usePlatform()
  const target = computed(() => ({ user: session.value?.user.id, organization: organization.value?.id, id: workspaceId.value, path: pagePath.value }))
  const key = computed(() => `platform-workspace-settings-${JSON.stringify(target.value)}`)
  const entry = key.value
  let entryResolution = true
  let scope = new AbortController()
  const saving = ref(false)
  function invalidate() { scope.abort(); scope = new AbortController(); saving.value = false }
  watch(key, () => { entryResolution = false; invalidate() }, { flush: 'sync' })
  onScopeDispose(() => scope.abort())
  const endpoint = (id: string) => `/api/platform/v1/workspaces/${id}/settings`
  const resource = useAsyncData<ScopedWorkspaceRead>(key, async (_app, { signal }) => {
    const current = { ...target.value, key: key.value }
    const controller = scope
    const active = () => !controller.signal.aborted && !signal.aborted && key.value === current.key
    const path = endpoint(current.id)
    if (!current.user || !current.organization || scopedOidc.value || !workspaceSettingsId(path)) return { key: current.key, status: 'not_found' }
    try {
      const value = await request<SettingsResponse>(path, { credentials: 'same-origin', signal: AbortSignal.any([signal, controller.signal]), retry: 0 })
      if (!active()) return { key: current.key, status: 'loading' }
      if (value?.workspace?.id !== current.id) return { key: current.key, status: 'unavailable' }
      const actual = value.workspace.organizationId
      if (actual !== current.organization) {
        return entryResolution && current.key === entry && organizations.value.some(item => item.id === actual)
          ? { key: current.key, status: 'resolve_organization', targetOrganization: actual }
          : { key: current.key, status: 'not_found' }
      }
      return { key: current.key, status: 'ready', value }
    } catch (error) {
      const status = errorStatus(error)
      return { key: current.key, status: !active() ? 'loading' : status === 404 ? 'not_found' : status === 401 || status === 403 ? 'forbidden' : 'unavailable' }
    }
  }, { timeout: 10_000, getCachedData: (name, app) => app.isHydrating ? app.payload.data[name] as ScopedWorkspaceRead | undefined : undefined })
  const read = computed<ScopedWorkspaceRead>(() => resource.data.value?.key === key.value ? resource.data.value : { key: key.value, status: 'loading' })
  const view = computed(() => read.value.status === 'ready' ? read.value.value ?? null : null)

  onMounted(() => {
    const resolution = read.value
    if (!entryResolution || resolution.key !== entry) return
    entryResolution = false
    if (resolution.status === 'resolve_organization' && resolution.targetOrganization) selectOrganization(resolution.targetOrganization)
  })

  async function refresh() {
    if (saving.value) return null
    const captured = scope
    await resource.refresh({ dedupe: 'defer' })
    return !captured.signal.aborted ? view.value : null
  }

  async function save(body: SaveSettings) {
    const selected = view.value
    if (!selected?.canManage || resource.pending.value || saving.value) return null
    const captured = scope
    const selectedKey = key.value
    saving.value = true
    try {
      const value = await request<SettingsResponse>(endpoint(selected.workspace.id), { method: 'PATCH', credentials: 'same-origin', body,
        signal: AbortSignal.any([captured.signal, AbortSignal.timeout(10_000)]), retry: 0 })
      if (captured.signal.aborted || selectedKey !== key.value) return null
      if (value?.workspace?.id !== selected.workspace.id || value.workspace.organizationId !== selected.workspace.organizationId) throw new Error('Invalid settings response')
      resource.data.value = { key: selectedKey, status: 'ready', value }
      return value
    } catch (error) {
      if (!captured.signal.aborted && selectedKey === key.value) throw error
      return null
    } finally {
      if (captured === scope) saving.value = false
    }
  }

  return { read, view, pending: resource.pending, saving, refresh, save, ready: resource.then(() => {}) }
}
