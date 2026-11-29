import type { Ref } from 'vue'

export function useSoftwarePage<T>(scope: Ref<string | null>, path: Ref<string | null>, after: Ref<string | null>) {
  const { request } = usePlatform()
  const key = computed(() => `platform-software-${JSON.stringify([scope.value, path.value, after.value])}`)
  type Read = { key: string; value: T | null }
  let controller = new AbortController()
  watch(key, () => { controller.abort(); controller = new AbortController() }, { flush: 'sync' })
  onScopeDispose(() => controller.abort())
  const resource = useAsyncData<Read>(key, async (_app, { signal }) => {
    const current = key.value
    const endpoint = path.value
    if (!scope.value || !endpoint) return { key: current, value: null }
    const value = await request<unknown>(endpoint, { credentials: 'same-origin', retry: 0,
      query: after.value ? { after: after.value } : undefined, signal: AbortSignal.any([signal, controller.signal]) }) as T
    return { key: current, value }
  }, { lazy: true, timeout: 10_000, getCachedData: (name, app) => app.isHydrating ? app.payload.data[name] as Read | undefined : undefined })
  const view = computed(() => resource.data.value?.key === key.value && !resource.error.value ? resource.data.value?.value ?? null : null)
  return { view, pending: resource.pending, error: resource.error, refresh: resource.refresh }
}
