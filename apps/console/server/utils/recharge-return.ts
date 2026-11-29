import { isRechargeId } from '../../app/utils/recharge-receipts.ts'

export function rechargeReturn(accountId: unknown, receiptId: unknown): Response {
  const headers = new Headers({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
  if (!isRechargeId(accountId) || !isRechargeId(receiptId)) return new Response(null, { status: 404, headers })
  headers.set('location', `/billing/recharge/${receiptId}?account=${accountId}`)
  return new Response(null, { status: 303, headers })
}
