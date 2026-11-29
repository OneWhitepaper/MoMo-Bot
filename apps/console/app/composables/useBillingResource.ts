import type { Ref } from 'vue'
import type { BillingAccountSummary } from '@momo/platform-contracts'

export function useBillingResource<T>(name: string, account: Ref<BillingAccountSummary | null>, suffix = '', query?: Ref<Record<string, string | number>>) {
  const { request, session } = usePlatform()
  const key = computed(() => `platform-billing-${name}-${session.value?.user.id ?? 'none'}-${account.value?.id ?? 'none'}-${JSON.stringify(query?.value ?? {})}`)
  const result = useAsyncData(key, async () => {
    const requestKey = key.value
    const accountId = account.value?.id
    const userId = session.value?.user.id
    if (!accountId || !userId) return { requestKey, accountId: null, userId: null, value: null }
    const value = await request<T>(`/api/platform/v1/billing-accounts/${encodeURIComponent(accountId)}${suffix}`, { query: query?.value })
    return { requestKey, accountId, userId, value }
  })
  const data = computed(() => result.data.value?.requestKey === key.value && result.data.value?.accountId === account.value?.id && result.data.value?.userId === session.value?.user.id ? result.data.value?.value ?? null : null)
  return { ready: result.then(() => {}), data, pending: result.pending, error: result.error, refresh: result.refresh }
}
