import type { BillingAccountState, BillingOperationResponse } from '@momo/platform-contracts'
import { createRequestScope } from '~/utils/billing'
import { platformError } from '~/utils/platform'

export function useBillingAccount() {
  const { request, session } = usePlatform()
  const wallets = useBillingAccounts()
  const state = useBillingResource<BillingAccountState>('state', wallets.account)
  const activating = ref(false)
  const actionError = ref('')
  const scope = createRequestScope()
  const canManage = computed(() => wallets.canManage.value && state.data.value?.account.canManage === true)
  function reset() { scope.invalidate(); activating.value = false; actionError.value = '' }
  watch(() => [wallets.account.value?.id, session.value?.user.id, canManage.value], reset, { flush: 'sync' })
  onBeforeUnmount(reset)
  async function refresh() { await Promise.all([wallets.refresh(), state.refresh()]) }
  async function activate() {
    const id = wallets.account.value?.id
    if (!id || !canManage.value || activating.value) return
    const current = scope.capture()
    activating.value = true
    actionError.value = ''
    try {
      const result = await request<BillingOperationResponse>(`/api/platform/v1/billing-accounts/${encodeURIComponent(id)}/activate`, { method: 'POST', body: {}, retry: 0 })
      if (!current()) return
      if (result.operation.status === 'failed') actionError.value = '启用未完成，请重新检查服务状态后重试。'
      await refresh()
    } catch (error) {
      if (current()) {
        actionError.value = platformError(error, '启用结果尚未确认，请重新检查。重试会核对同一次启用操作。')
        await wallets.checkAccess(error)
      }
    } finally { if (current()) activating.value = false }
  }
  return { ...wallets, ready: wallets.ready.then(() => state.refresh()), state, canManage, activating, actionError, activate, refresh }
}
