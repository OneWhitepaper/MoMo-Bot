import type { Ref } from 'vue'
import { errorStatus } from '~/utils/platform'

export function useOperatorResource<T>(endpoint: Readonly<Ref<string | null>>) {
  const { session, scopedOidc, request, invalidateOperatorSession } = usePlatform()
  const actor = computed(() => !scopedOidc.value && session.value?.platformOperator === true ? session.value.user.id : null)
  const data = shallowRef<T | null>(null)
  const error = shallowRef<unknown>(null)
  const denied = ref(false)
  const pending = ref(false)
  let controller: AbortController | undefined
  let mounted = false

  function clear() {
    controller?.abort()
    controller = undefined
    data.value = null
    error.value = null
    pending.value = false
  }

  async function refresh() {
    clear()
    const path = endpoint.value
    const userId = actor.value
    if (!mounted || !userId || !path) return
    const active = controller = new AbortController()
    pending.value = true
    try {
      const value = await request<T>(path, { credentials: 'same-origin', retry: 0,
        signal: AbortSignal.any([active.signal, AbortSignal.timeout(10_000)]) })
      if (active === controller && !active.signal.aborted && actor.value === userId) data.value = value
    } catch (reason) {
      if (active !== controller || active.signal.aborted || actor.value !== userId) return
      const status = errorStatus(reason)
      if (status === 401 || status === 403) {
        denied.value = true
        invalidateOperatorSession(userId, status)
      } else {
        error.value = reason
      }
    } finally {
      if (active === controller) pending.value = false
    }
  }

  watch(actor, (next) => {
    if (!next) { clear(); denied.value = true }
    else denied.value = false
  }, { flush: 'sync' })
  watch([actor, endpoint], refresh, { flush: 'sync' })
  onMounted(() => { mounted = true; void refresh() })
  onScopeDispose(() => { mounted = false; clear() })
  return { view: data, error, pending, denied, authorized: computed(() => actor.value !== null), actorId: actor, refresh }
}
