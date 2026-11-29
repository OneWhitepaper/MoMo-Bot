<script setup lang="ts">
import { openRechargeOrder } from '~/utils/recharge'
import { isRechargeId, parseRechargeReceipt, rechargeReceiptsEnabled } from '~/utils/recharge-receipts'

useSeoMeta({ title: '充值订单详情 · MoMo bot' })
const route = useRoute()
const { session } = usePlatform()
const commerce = rechargeReceiptsEnabled(useRuntimeConfig().public.modelRechargeEnabled)
const accountId = computed(() => isRechargeId(route.query.account) ? route.query.account : '')
const receiptId = computed(() => isRechargeId(route.params.receiptId) ? route.params.receiptId : '')
const resumeEnabled = computed(() => commerce && !!accountId.value && !!receiptId.value && route.fullPath.split('#', 1)[0] === `/billing/recharge/${receiptId.value}?account=${accountId.value}`)
const receipt = useRechargeRead(accountId, { receiptId })
const { read, pending } = receipt
const history = computed(() => ({ path: '/billing/recharge', query: accountId.value ? { account: accountId.value } : {} }))
const canPoll = computed(() => {
  if (pending.value || read.value.status !== 'ready') return false
  const item = parseRechargeReceipt(read.value.data)
  return !!item && openRechargeOrder(item)
})
useRechargePoll(computed(() => JSON.stringify([session.value?.user.id, accountId.value, receiptId.value])), canPoll, () => receipt.refresh({ dedupe: 'defer' }))
await receipt.ready
</script>

<template>
  <ConsolePage title="模型充值" description="查看充值状态、到账额度与订单时间。">
    <template #actions><UButton :to="history" color="neutral" variant="outline">返回充值订单</UButton></template>
    <BillingRechargeReceipt :account-id="accountId" :receipt-id="receiptId" :read="read" :resume-enabled="resumeEnabled" @retry="receipt.refresh()" />
    <UButton v-if="read.status === 'ready'" color="neutral" variant="outline" :loading="pending" @click="receipt.refresh()">刷新订单状态</UButton>
  </ConsolePage>
</template>
