import type { Ref } from 'vue'
import { errorStatus, platformError } from '~/utils/platform'
import { workspaceSignInEntry } from '~/utils/workspace-portal'

type PortalState = 'loading' | 'ready' | 'not_found' | 'sign_in_required' | 'unavailable'

export function useWorkspacePortalResource<T>(endpoint: Readonly<Ref<string | null>>, readValue: (value: T) => boolean) {
  const { session, scopedOidc, organization, request } = usePlatform()
  const state = ref<PortalState>('loading')
  const data = shallowRef<T | null>(null)
  const entry = ref<string | null>(null)
  const busy = ref(false)
  const actionError = ref('')
  let mounted = false
  let scope: AbortController | undefined

  function reset() {
    scope?.abort()
    scope = undefined
    data.value = null
    entry.value = null
    busy.value = false
    actionError.value = ''
    state.value = 'loading'
  }

  function failure(error: unknown) {
    data.value = null
    entry.value = workspaceSignInEntry(error)
    const status = errorStatus(error)
    state.value = entry.value ? 'sign_in_required' : status === 401 || status === 403 || status === 404 ? 'not_found' : 'unavailable'
  }

  async function refresh() {
    reset()
    if (!mounted) return
    const path = endpoint.value
    if (!path || !session.value || scopedOidc.value) { state.value = 'not_found'; return }
    const active = scope = new AbortController()
    try {
      const value = await request(path, { credentials: 'same-origin', retry: 0,
        signal: AbortSignal.any([active.signal, AbortSignal.timeout(12_000)]) }) as T
      if (active.signal.aborted) return
      if (!readValue(value)) { state.value = 'not_found'; return }
      data.value = value
      state.value = 'ready'
    } catch (error) { if (!active.signal.aborted) failure(error) }
  }

  async function act<R>(action: 'setup-request' | 'continue', apply: (result: R) => void) {
    const active = scope, path = endpoint.value
    if (!active || active.signal.aborted || !path || !data.value || busy.value || state.value !== 'ready') return
    busy.value = true
    actionError.value = ''
    try {
      const result = await request(`${path}/${action}`, { method: 'POST', body: {}, credentials: 'same-origin', retry: 0,
        signal: AbortSignal.any([active.signal, AbortSignal.timeout(12_000)]) }) as R
      if (!active.signal.aborted) apply(result)
    } catch (error) {
      if (active.signal.aborted) return
      if ([401, 403, 404, 503].includes(errorStatus(error) ?? 0)) failure(error)
      else actionError.value = platformError(error)
    } finally { if (active === scope) busy.value = false }
  }

  function replace(value: T) {
    if (readValue(value)) data.value = value
    else { data.value = null; state.value = 'unavailable' }
  }

  watch([endpoint, () => session.value?.user.id, () => scopedOidc.value?.organizationId, () => organization.value?.id], refresh, { flush: 'sync' })
  onMounted(() => { mounted = true; void refresh() })
  onScopeDispose(() => { mounted = false; reset() })
  return { state, data, entry, busy, actionError, refresh, act, replace }
}
