import type { CloudHomePairingGrant, CloudHomeSummary, DesktopEnrollmentReview } from '@momo/platform-contracts'
import type { PlatformSession } from '~/types/platform'
import { clearBrandIntents } from '~/utils/operator-console'
import { fleetRegistrationStoragePrefix } from '~/utils/operator-fleet'
import { errorStatus } from '~/utils/platform'
import { workspaceMemberIntentPrefix } from '~/utils/workspace-member-intent'
import { softwareIntentStoragePrefix } from '~/utils/software-plans'

export type PlatformRequestScope = { signal: AbortSignal; isCurrent: () => boolean }

export function usePlatform() {
  const session = useState<PlatformSession | null>('platform-session', () => null)
  const sessionGeneration = useState('platform-session-generation', () => 0)
  const oidcEnabled = useState('platform-oidc-enabled', () => import.meta.server && Boolean(useRuntimeConfig().platformOidcConsoleOrigin))
  const selectedId = useCookie<string | null>('momo-organization', { sameSite: 'lax', default: () => null })
  const billingAccountId = useCookie<string | null>('momo-billing-account', { sameSite: 'lax', default: () => null })
  const request = useRequestFetch()
  const responseCookies = import.meta.server ? useResponseHeader('set-cookie') : undefined
  const scopedOidc = computed(() => session.value?.oidc ?? null)
  const organizations = computed(() => session.value?.organizations.filter(item => !scopedOidc.value || item.id === scopedOidc.value.organizationId) ?? [])
  const organization = computed(() => organizations.value.find(item => item.id === selectedId.value) ?? organizations.value[0] ?? null)
  const canManage = computed(() => !scopedOidc.value && (organization.value?.role === 'owner' || organization.value?.role === 'admin'))

  function clearOperatorIntents() {
    if (!import.meta.client) return
    try {
      for (const key of Object.keys(sessionStorage)) {
        if ([softwareIntentStoragePrefix, fleetRegistrationStoragePrefix, workspaceMemberIntentPrefix].some(prefix => key.startsWith(prefix))) sessionStorage.removeItem(key)
      }
      clearBrandIntents(sessionStorage)
    } catch {}
  }

  function resetSession() {
    clearOperatorIntents()
    sessionGeneration.value++
    session.value = null
    clearNuxtData(key => key.startsWith('platform-'))
    clearNuxtState('workspace-runtime-drafts')
  }

  function invalidateOperatorSession(actorId: string, status: 401 | 403) {
    if (session.value?.user.id !== actorId) return
    if (status === 401) { resetSession(); return }
    clearOperatorIntents()
    sessionGeneration.value++
    if (session.value.platformOperator) session.value = { ...session.value, platformOperator: false }
  }

  async function loadSession(scope?: PlatformRequestScope) {
    const generation = sessionGeneration.value
    const isCurrent = () => generation === sessionGeneration.value && (!scope || (!scope.signal.aborted && scope.isCurrent()))
    if (!isCurrent()) return null
    const nextSession = await request<PlatformSession>('/api/platform/v1/session', {
      credentials: 'include',
      ...(scope ? { signal: scope.signal, retry: 0 } : {}),
      onResponse({ response }) {
        if (!responseCookies || !isCurrent()) return
        const cookies = response.headers.getSetCookie()
        if (!cookies.length) return
        const existing = responseCookies.value
        responseCookies.value = [...(Array.isArray(existing) ? existing : existing ? [String(existing)] : []), ...cookies]
      },
    }).catch(error => {
      if (isCurrent() && session.value && errorStatus(error) === 401) resetSession()
      throw error
    })
    if (!isCurrent()) return null
    if (session.value && (session.value.user.id !== nextSession.user.id || session.value.oidc?.organizationId !== nextSession.oidc?.organizationId)) {
      clearOperatorIntents()
      clearNuxtData(key => key.startsWith('platform-'))
      clearNuxtState('workspace-runtime-drafts')
    }
    if (session.value?.platformOperator && !nextSession.platformOperator) clearOperatorIntents()
    session.value = nextSession
    if (!isCurrent()) return null
    if (!scopedOidc.value && !organizations.value.some(item => item.id === selectedId.value)) selectedId.value = organizations.value[0]?.id ?? null
    return session.value
  }

  async function signOut() {
    await request('/api/auth/sign-out', { method: 'POST', body: {}, credentials: 'include' })
    resetSession()
    selectedId.value = null
    billingAccountId.value = null
    if (import.meta.client) {
      try {
        for (const key of Object.keys(sessionStorage)) {
          if (key.startsWith('momo:key-intent:')) sessionStorage.removeItem(key)
        }
      } catch {}
    }
    await navigateTo('/login')
  }

  function selectOrganization(id: string) {
    if (!scopedOidc.value && organizations.value.some(item => item.id === id)) selectedId.value = id
  }

  function desktopEnrollment(code: string) {
    return request<DesktopEnrollmentReview>(`/api/platform/v1/desktop-enrollments/${encodeURIComponent(code)}`)
  }

  function decideDesktopEnrollment(code: string, organizationId?: string) {
    const action = organizationId ? 'approve' : 'deny'
    return request<{ ok: true }>(`/api/platform/v1/desktop-enrollments/${encodeURIComponent(code)}/${action}`, {
      method: 'POST',
      body: organizationId ? { organizationId } : {},
    })
  }

  function loadCloudHomes() {
    return request<{ homes: CloudHomeSummary[] }>('/api/platform/v1/cloud-homes', { credentials: 'include', retry: 0 })
  }

  function cloudHomePairing(machineId: string, signal: AbortSignal) {
    return request<CloudHomePairingGrant>(`/api/platform/v1/cloud-homes/${encodeURIComponent(machineId)}/pairing`, { method: 'POST', body: {}, credentials: 'include', signal, retry: 0 })
  }

  return { loadCloudHomes, cloudHomePairing, session, scopedOidc, oidcEnabled, organization, organizations, canManage, loadSession, invalidateOperatorSession, signOut, selectOrganization, request, desktopEnrollment, decideDesktopEnrollment }
}
