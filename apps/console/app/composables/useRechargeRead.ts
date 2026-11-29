import type { Ref } from 'vue'
import { errorStatus } from '~/utils/platform'
import { isRechargeId, parseRechargeReceipt, parseRechargeReceiptPage } from '~/utils/recharge-receipts'
import type { RechargeRead } from '~/utils/recharge-receipts'

type ScopedRead = RechargeRead & { key: string; receiptId: string }
const reads = '/api/platform/v1/billing-accounts'

export function useRechargeRead(accountId: Ref<string>, options: { receiptId?: Ref<string>; cursor?: Ref<string> } = {}) {
  const { session, request } = usePlatform()
  const key = computed(() => `platform-recharge-${JSON.stringify([session.value?.user.id ?? null, accountId.value, options.receiptId?.value ?? null, options.cursor?.value ?? null])}`)
  const scope = () => ({ accountId: accountId.value, receiptId: options.receiptId?.value ?? '', key: key.value })
  const result = useAsyncData<ScopedRead>(key, async (_nuxt, { signal }) => {
    const current = scope()
    if (!session.value || !isRechargeId(current.accountId) || (options.receiptId && !isRechargeId(current.receiptId))) return { ...current, status: 'not_found' }
    const cursor = options.cursor?.value
    try {
      const orders = `${reads}/${current.accountId}/recharge/orders`
      const value = await request<unknown>(options.receiptId ? `${orders}/${current.receiptId}` : orders, {
        retry: 0, signal, credentials: 'same-origin',
        ...(options.receiptId ? {} : { query: { limit: '25', ...(cursor ? { cursor } : {}) } }),
      })
      if (options.receiptId) {
        const detail = parseRechargeReceipt(value)
        return detail?.receiptId === current.receiptId ? { ...current, status: 'ready', data: detail } : { ...current, status: 'unavailable' }
      }
      const page = parseRechargeReceiptPage(value)
      return page && page.nextCursor !== cursor ? { ...current, status: 'ready', data: page } : { ...current, status: 'unavailable' }
    } catch (error) {
      const status = errorStatus(error)
      return { ...current, status: status === 401 || status === 403 ? 'forbidden' : status === 404 ? 'not_found' : status === 409 ? 'inactive' : 'unavailable' }
    }
  }, { getCachedData: (key, app) => app.isHydrating ? app.payload.data[key] as ScopedRead | undefined : undefined })
  const read = computed<ScopedRead>(() => {
    return result.data.value?.key === key.value ? result.data.value : { ...scope(), status: 'loading' }
  })
  return { read, pending: result.pending, refresh: result.refresh, ready: result.then(() => {}) }
}
