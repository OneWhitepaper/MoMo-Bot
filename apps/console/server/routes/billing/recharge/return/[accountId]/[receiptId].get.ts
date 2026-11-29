import { rechargeReturn } from '../../../../../utils/recharge-return.ts'

export default defineEventHandler((event) => {
  const accountId = getRouterParam(event, 'accountId')
  const receiptId = getRouterParam(event, 'receiptId')
  if (event.method !== 'GET' || event.node.req.url?.split('?')[0] !== `/billing/recharge/return/${accountId}/${receiptId}`) return rechargeReturn(null, null)
  return rechargeReturn(accountId, receiptId)
})
