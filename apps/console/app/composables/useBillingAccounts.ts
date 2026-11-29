import type { BillingAccountSummary, BillingAccountsResponse } from '@momo/platform-contracts'
import type { PlatformRequestScope } from '~/composables/usePlatform'
import { errorStatus } from '~/utils/platform'

export function useBillingAccounts() {
  const { session, request, loadSession } = usePlatform()
  const selectedId = useCookie<string | null>('momo-billing-account', { sameSite: 'lax', default: () => null })
  const resource = useAsyncData(computed(() => `platform-billing-accounts-${session.value?.user.id ?? 'none'}`), () => request<BillingAccountsResponse>('/api/platform/v1/billing-accounts'))
  const accounts = computed(() => session.value ? resource.data.value?.accounts ?? [] : [])
  const account = computed(() => accounts.value.find(item => item.id === selectedId.value) ?? accounts.value.find(item => item.kind === 'personal') ?? null)
  const canManage = computed(() => {
    if (!account.value?.canManage || !session.value) return false
    if (account.value.kind === 'personal') return true
    const role = session.value.organizations.find(item => item.id === account.value?.organizationId)?.role
    return role === 'owner' || role === 'admin'
  })
  function select(id: string) {
    if (accounts.value.some(item => item.id === id)) selectedId.value = id
  }
  async function checkAccess(error: unknown, scope?: PlatformRequestScope) {
    if (![401, 403, 404].includes(errorStatus(error) ?? 0)) return
    const isCurrent = () => !scope || (!scope.signal.aborted && scope.isCurrent())
    if (!isCurrent()) return
    try {
      await loadSession(scope)
      if (!isCurrent()) return
      if (scope) {
        const next = await request<BillingAccountsResponse>('/api/platform/v1/billing-accounts', { signal: scope.signal, retry: 0 })
        if (isCurrent()) resource.data.value = next
      } else await resource.refresh()
    } catch { if (isCurrent()) session.value = null }
  }
  return { ready: resource.then(() => {}), accounts, account, canManage, select, checkAccess, pending: resource.pending, error: resource.error, refresh: resource.refresh }
}

export function billingAccountLabel(account: BillingAccountSummary): string {
  return account.kind === 'personal' ? `个人 · ${account.name}` : `组织 · ${account.name}`
}
