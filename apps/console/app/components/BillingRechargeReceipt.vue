<script setup lang="ts">
import { computed, useId } from 'vue'
import { formatQuota } from '~/utils/billing'
import { formatDate } from '~/utils/platform'
import { checkoutPathFor } from '~/utils/recharge'
import type { RechargeRead } from '~/utils/recharge-receipts'
import { formatRechargeCny, isRechargeId, parseRechargeReceipt, rechargeMethodLabels } from '~/utils/recharge-receipts'

const props = defineProps<{
  accountId: string; receiptId: string; read: RechargeRead & { receiptId: string }; resumeEnabled?: boolean
}>()
defineEmits<{ retry: [] }>()

const headingId = useId()
const status = computed(() => {
  if (!isRechargeId(props.accountId) || !isRechargeId(props.receiptId)) return 'not_found'
  return props.read.accountId === props.accountId && props.read.receiptId === props.receiptId ? props.read.status : 'loading'
})
const receipt = computed(() => {
  if (status.value !== 'ready' || props.read.status !== 'ready') return null
  const value = parseRechargeReceipt(props.read.data)
  return value?.receiptId === props.receiptId ? value : null
})
const paymentOpen = computed(() => receipt.value?.state === 'awaiting_payment' || receipt.value?.state === 'checking_payment')
const checkout = computed(() => props.resumeEnabled && receipt.value?.canResume ? checkoutPathFor(props.accountId, receipt.value.receiptId) : null)
</script>

<template>
  <section :aria-labelledby="headingId" class="space-y-4">
    <h2 :id="headingId" class="text-lg font-semibold text-highlighted">充值订单详情</h2>
    <ResourceState :pending="status === 'loading'">
      <EmptyState v-if="status === 'forbidden'" icon="i-lucide-lock" title="无权查看此充值订单" />
      <EmptyState v-else-if="status === 'not_found'" icon="i-lucide-receipt-text" title="未找到此充值订单" />
      <EmptyState v-else-if="status === 'inactive'" icon="i-lucide-wallet" title="此计费账户尚未就绪" description="模型服务启用后可查看充值订单。" />
      <UAlert v-else-if="!receipt" color="error" variant="soft" title="暂时无法读取此充值订单" role="alert">
        <template #actions><UButton color="neutral" variant="outline" size="sm" @click="$emit('retry')">重试</UButton></template>
      </UAlert>
      <div v-else class="space-y-4 rounded-lg border border-default p-4 sm:p-6">
        <BillingRechargeStatus :receipt="receipt" />
        <dl class="grid min-w-0 gap-4 sm:grid-cols-2">
          <div class="min-w-0 space-y-1"><dt class="console-label">订单编号</dt><dd class="break-all font-mono text-sm text-highlighted">{{ receipt.receiptId }}</dd></div>
          <div class="space-y-1"><dt class="console-label">支付方式</dt><dd class="text-sm text-highlighted">{{ rechargeMethodLabels[receipt.method] }}</dd></div>
          <div class="min-w-0 space-y-1"><dt class="console-label">订单金额（人民币）</dt><dd class="break-all text-sm font-medium tabular-nums text-highlighted">{{ formatRechargeCny(receipt.amountMinor) }}</dd></div>
          <div class="min-w-0 space-y-1"><dt class="console-label">订单额度</dt><dd class="break-all text-sm tabular-nums text-highlighted">{{ formatQuota(receipt.quotaUnits) }}</dd></div>
          <div class="space-y-1"><dt class="console-label">创建时间</dt><dd class="text-sm"><time :datetime="receipt.createdAt">{{ formatDate(receipt.createdAt) }}</time></dd></div>
          <div class="space-y-1"><dt class="console-label">收款核实时间</dt><dd class="text-sm"><time v-if="receipt.paidAt" :datetime="receipt.paidAt">{{ formatDate(receipt.paidAt) }}</time><span v-else class="text-muted">{{ receipt.state === 'closed_unpaid' ? '未付款' : '未核实' }}</span></dd></div>
          <div v-if="receipt.state === 'credited' && receipt.creditedAt" class="space-y-1"><dt class="console-label">额度入账时间</dt><dd class="text-sm"><time :datetime="receipt.creditedAt">{{ formatDate(receipt.creditedAt) }}</time></dd></div>
        </dl>
        <p v-if="paymentOpen" class="text-sm text-muted">请在此查看原订单。离开支付页不会自动取消订单。</p>
        <form v-if="checkout" method="post" :action="checkout">
          <UButton type="submit" color="primary">继续支付</UButton>
        </form>
      </div>
    </ResourceState>
  </section>
</template>
