<script setup lang="ts">
import type { RechargeMethod, RechargeOffer, RechargeQuote, RechargeReceipt } from '@momo/platform-contracts'
import { formatQuota } from '~/utils/billing'
import { rechargeReceiptPage } from '~/utils/recharge'
import { formatRechargeCny, rechargeMethodLabels } from '~/utils/recharge-receipts'

const props = defineProps<{
  accountId: string; accountLabel: string; historyReady: boolean; openOrder?: RechargeReceipt; offerState: string; offers: RechargeOffer[];
  quote: RechargeQuote | null; intentId?: string; submitted: RechargeReceipt | null; busy: boolean; notice: string; enabled: boolean; mayRetry: boolean; storageReady: boolean;
}>()
const emit = defineEmits<{ quote: [offerId: string, method: RechargeMethod]; confirm: []; dismiss: []; retryOffers: []; check: []; retry: [] }>()
const focusTarget = ref<HTMLElement | null>(null)
const offerHeading = ref<HTMLElement | null>(null)
watch(() => [props.quote?.quoteId, props.intentId, props.submitted?.receiptId], (next, before) => {
  if (next.some((item, index) => item && item !== before[index])) focusTarget.value?.focus()
}, { flush: 'post' })
function dismiss() { emit('dismiss'); void nextTick(() => offerHeading.value?.focus()) }
function expiresAt(value: string) {
  return `${new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC' }).format(new Date(value))} UTC`
}
</script>

<template>
  <section aria-labelledby="recharge-purchase-title" class="space-y-4">
    <h2 id="recharge-purchase-title" ref="offerHeading" tabindex="-1" class="text-lg font-semibold text-highlighted focus:outline-none">充值额度</h2>
    <p v-if="notice" class="text-sm text-toned" role="status">{{ notice }}</p>
    <div v-if="intentId" class="space-y-3 rounded-lg border border-default p-4 sm:p-6">
      <h3 ref="focusTarget" tabindex="-1" class="font-medium text-highlighted focus:outline-none">正在核对订单</h3>
      <p class="text-sm text-muted">请保留原请求编号。离开或刷新页面不会取消该笔订单。</p>
      <p class="break-all font-mono text-xs text-muted">{{ intentId }}</p>
      <div class="flex flex-wrap gap-2">
        <UButton color="neutral" variant="outline" :loading="busy" @click="emit('check')">查询原请求</UButton>
        <UButton v-if="mayRetry" color="neutral" variant="outline" :disabled="busy" @click="emit('retry')">重试原请求</UButton>
      </div>
    </div>
    <div v-else-if="submitted || openOrder" class="space-y-3 rounded-lg border border-default p-4 sm:p-6">
      <h3 ref="focusTarget" tabindex="-1" class="font-medium text-highlighted focus:outline-none">{{ submitted ? '已创建的订单' : '此账户已有未完成订单' }}</h3>
      <p class="text-sm text-muted">请查看原订单；离开支付页不会自动取消订单。</p>
      <UButton v-if="submitted" :to="rechargeReceiptPage(accountId, submitted.receiptId)" external trailing-icon="i-lucide-arrow-right">查看原订单</UButton>
      <UButton v-else-if="openOrder" :to="rechargeReceiptPage(accountId, openOrder.receiptId)" external trailing-icon="i-lucide-arrow-right">查看原订单</UButton>
      <UButton v-if="submitted && !openOrder && historyReady && enabled" color="neutral" variant="outline" @click="emit('dismiss')">返回充值选项</UButton>
    </div>
    <div v-else-if="quote" class="space-y-4 rounded-lg border border-default p-4 sm:p-6">
      <h3 ref="focusTarget" tabindex="-1" class="font-medium text-highlighted focus:outline-none">确认充值订单</h3>
      <dl class="grid min-w-0 gap-4 sm:grid-cols-2">
        <div class="min-w-0 space-y-1"><dt class="console-label">计费账户</dt><dd class="break-words text-sm text-highlighted">{{ accountLabel }}</dd></div>
        <div class="space-y-1"><dt class="console-label">支付方式</dt><dd class="text-sm text-highlighted">{{ rechargeMethodLabels[quote.method] }}</dd></div>
        <div class="min-w-0 space-y-1"><dt class="console-label">支付金额（人民币）</dt><dd class="break-all text-sm font-semibold text-highlighted tabular-nums">{{ formatRechargeCny(quote.amountMinor) }}</dd></div>
        <div class="min-w-0 space-y-1"><dt class="console-label">到账额度</dt><dd class="break-all text-sm tabular-nums">{{ formatQuota(quote.quotaUnits) }}</dd></div>
        <div class="space-y-1"><dt class="console-label">报价有效至</dt><dd class="text-sm"><time :datetime="quote.expiresAt">{{ expiresAt(quote.expiresAt) }}</time></dd></div>
      </dl>
      <div class="flex flex-wrap gap-2">
        <UButton :loading="busy" :disabled="!enabled || busy" @click="emit('confirm')">确认创建订单</UButton>
        <UButton color="neutral" variant="outline" :disabled="busy" @click="dismiss">返回充值选项</UButton>
      </div>
    </div>
    <EmptyState v-else-if="offerState === 'inactive'" icon="i-lucide-wallet" title="此计费账户尚未就绪" description="启用模型服务后即可查询可用充值选项。" />
    <EmptyState v-else-if="offerState === 'forbidden'" icon="i-lucide-lock" title="当前账号无权充值" />
    <UAlert v-else-if="offerState === 'unavailable'" color="warning" variant="soft" title="充值服务暂时不可用">
      <template #actions><UButton color="neutral" size="sm" variant="outline" @click="emit('retryOffers')">重新查询充值选项</UButton></template>
    </UAlert>
    <p v-else-if="!storageReady || !historyReady || offerState === 'loading'" role="status" class="text-sm text-muted">正在核对计费账户和近期订单…</p>
    <EmptyState v-else-if="!offers.length" icon="i-lucide-receipt-text" title="当前没有可用充值选项" />
    <ul v-else class="grid gap-3 lg:grid-cols-2">
      <li v-for="offer in offers" :key="offer.offerId" class="space-y-3 rounded-lg border border-default p-4">
        <div class="min-w-0 space-y-1">
          <p class="break-all text-lg font-semibold text-highlighted tabular-nums">{{ formatRechargeCny(offer.amountMinor) }}</p>
          <p class="text-sm text-muted">到账额度 <span class="break-all tabular-nums">{{ formatQuota(offer.quotaUnits) }}</span></p>
        </div>
        <div class="flex flex-wrap gap-2">
          <UButton v-for="method in offer.methods" :key="method" color="neutral" variant="outline" :disabled="!enabled || busy"
            :aria-label="`${rechargeMethodLabels[method]} ${formatRechargeCny(offer.amountMinor)}`" @click="emit('quote', offer.offerId, method)">{{ rechargeMethodLabels[method] }}</UButton>
        </div>
      </li>
    </ul>
  </section>
</template>
