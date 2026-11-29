import { isRechargeId, isRechargePage, rechargeReceiptsEnabled } from '../../app/utils/recharge-receipts.ts'

export default defineEventHandler((event) => {
  const url = getRequestURL(event)
  if (!isRechargePage(url.pathname)) return
  const flags = useRuntimeConfig(event).public
  const receipts = rechargeReceiptsEnabled(flags.rechargeReceiptsEnabled)
  const receiptId = url.pathname.slice('/billing/recharge/'.length)
  const account = url.searchParams.get('account')
  const allowForm = receipts && rechargeReceiptsEnabled(flags.modelRechargeEnabled) && isRechargeId(receiptId) && isRechargeId(account) && url.search === `?account=${account}`
  // Fetch serializes Origin as null for a native form POST from a no-referrer document.
  const headers = { 'cache-control': 'private, no-store', 'referrer-policy': allowForm ? 'same-origin' : 'no-referrer' }
  setHeaders(event, headers)
  if (!receipts) return new Response(null, { status: 404, headers })
})
