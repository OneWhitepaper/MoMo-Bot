import { computed, onBeforeUnmount, shallowRef, watch, type Ref } from 'vue'
import type { BillingAccountSummary, BillingModelPrice } from '@momo/platform-contracts'
import type { PlatformRequestScope } from '~/composables/usePlatform'
import { createRequestScope } from '~/utils/billing'
import { errorStatus } from '~/utils/platform'

export function useBillingModelPrice(options: {
  account: Ref<BillingAccountSummary | null>
  modelId: Ref<string | null>
  query: Ref<Record<string, string | number>>
  visibleModelIds: Ref<string[]>
  available: Ref<boolean>
  catalogPending: Ref<boolean>
  refreshCatalog: () => Promise<unknown>
  checkAccess: (error: unknown, scope?: PlatformRequestScope) => Promise<void>
}) {
  const { request, session } = usePlatform()
  const data = shallowRef<BillingModelPrice | null>(null)
  const error = shallowRef('')
  const pending = shallowRef(false)
  const checkingCatalog = shallowRef(false)
  const scope = createRequestScope()
  let controller: AbortController | undefined
  const target = computed(() => {
    const userId = session.value?.user.id
    const accountId = options.account.value?.id
    const modelId = options.modelId.value
    if (!userId || !accountId || !modelId || !options.available.value || (options.catalogPending.value && !checkingCatalog.value) || !options.visibleModelIds.value.includes(modelId)) return null
    return { accountId, modelId, key: JSON.stringify([userId, accountId, modelId, options.query.value]) }
  })

  function clear() {
    scope.invalidate()
    controller?.abort()
    controller = undefined
    data.value = null
    error.value = ''
    pending.value = false
    checkingCatalog.value = false
  }

  async function refresh() {
    clear()
    const selected = target.value
    if (!selected) return
    const capturedController = new AbortController()
    controller = capturedController
    const captured = scope.capture()
    const isCurrent = () => captured() && !capturedController.signal.aborted && target.value?.key === selected.key
    pending.value = true
    try {
      const result = await request<BillingModelPrice>(`/api/platform/v1/billing-accounts/${encodeURIComponent(selected.accountId)}/model-price`, {
        query: { model: selected.modelId }, signal: capturedController.signal, retry: 0,
      })
      if (!isCurrent()) return
      if (result.modelId !== selected.modelId) { error.value = '暂时无法确认该模型的价格，请重试。'; return }
      data.value = result
    } catch (failure) {
      if (!isCurrent()) return
      const status = errorStatus(failure)
      if (status === 401 || status === 403) {
        error.value = '账户权限已变化，请重新选择账户后重试。'
        try { await options.checkAccess(failure, { signal: capturedController.signal, isCurrent }) } catch {}
      } else if (status === 404) {
        error.value = '模型已不可提供，请重新核对后重试。'
        checkingCatalog.value = true
        try { await options.refreshCatalog() } catch {}
        finally { if (isCurrent()) checkingCatalog.value = false }
      } else {
        error.value = '暂时无法读取模型价格，请重试。'
      }
    } finally {
      if (isCurrent()) { pending.value = false; controller = undefined }
    }
  }

  watch([() => target.value?.key ?? '', options.modelId], ([key, modelId], previous) => {
    if (key && modelId !== previous?.[1]) void refresh()
    else clear()
  }, { flush: 'sync', immediate: true })
  watch(options.catalogPending, value => { if (value && !checkingCatalog.value) options.modelId.value = null }, { flush: 'sync' })
  onBeforeUnmount(clear)
  return { data, error, pending, refresh }
}
