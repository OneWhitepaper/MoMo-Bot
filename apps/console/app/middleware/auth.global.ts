import { isOperatorPage } from '~/utils/operator-console'
import { oidcPageAllowed } from '~/utils/oidc'
import { errorStatus, safeReturnPath } from '~/utils/platform'
import { safePortalLoginNext } from '~/utils/workspace-portal'
import { isRechargePage, rechargeLoginPath, rechargeReceiptsEnabled } from '~/utils/recharge-receipts'

export default defineNuxtRouteMiddleware(async (to) => {
  const { loadSession, invalidateOperatorSession, session } = usePlatform()
  if (to.path === '/login') {
    const existing = await loadSession().catch(() => null)
    if (existing) return navigateTo(existing.oidc ? '/workspaces' : safeReturnPath(to.query.next))
    return
  }
  const portalNext = safePortalLoginNext(to.path, to.fullPath)
  if (portalNext === null) throw createError({ statusCode: 404, fatal: true })
  const isRecharge = isRechargePage(to.path)
  const flags = useRuntimeConfig().public
  if (isRecharge && !rechargeReceiptsEnabled(flags.rechargeReceiptsEnabled) || to.path === '/operations/recharge' && !rechargeReceiptsEnabled(flags.rechargeOperationsEnabled)) {
    throw createError({ statusCode: 404, fatal: true })
  }
  let account
  try {
    account = await loadSession()
  } catch (error) {
    if (errorStatus(error) === 401) return navigateTo({ path: '/login', query: { next: isRecharge ? rechargeLoginPath(to.path, to.query.account) : portalNext ?? to.fullPath } })
    throw createError({ statusCode: 503, statusMessage: '账号服务暂时不可用，请稍后重试。', fatal: true })
  }
  if (isOperatorPage(to.path) && (account?.platformOperator !== true || account?.oidc)) {
    if (session.value) invalidateOperatorSession(session.value.user.id, 403)
    throw createError({ statusCode: 403, statusMessage: 'Forbidden', message: '需要平台运营权限。', fatal: true })
  }
  if (account?.oidc && !oidcPageAllowed(to.path)) return navigateTo('/workspaces')
})
