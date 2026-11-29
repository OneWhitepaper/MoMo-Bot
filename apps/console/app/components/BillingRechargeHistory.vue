<script setup lang="ts">
import { computed, useId } from 'vue'
import { formatQuota } from '~/utils/billing'
import { formatDate } from '~/utils/platform'
import { rechargeReceiptPage } from '~/utils/recharge'
import type { RechargeRead } from '~/utils/recharge-receipts'
import { formatRechargeCny, isRechargeId, parseRechargeReceiptPage, rechargeMethodLabels } from '~/utils/recharge-receipts'

const props = defineProps<{ accountId: string; read: RechargeRead; loadingMore?: boolean; pageNumber?: number; commerce?: boolean }>()
defineEmits<{ retry: []; more: [cursor: string]; previous: [] }>()

const headingId = useId()
const status = computed(() => {
  if (!isRechargeId(props.accountId)) return 'not_found'
  return props.read.accountId === props.accountId ? props.read.status : 'loading'
})
const page = computed(() => status.value === 'ready' && props.read.status === 'ready' ? parseRechargeReceiptPage(props.read.data) : null)
</script>

<template>
  <section :aria-labelledby="headingId" class="space-y-4">
    <h2 :id="headingId" class="text-lg font-semibold text-highlighted">充值订单</h2>
    <ResourceState :pending="status === 'loading'">
      <EmptyState v-if="status === 'forbidden'" icon="i-lucide-lock" title="无权查看充值订单" />
      <EmptyState v-else-if="status === 'not_found'" icon="i-lucide-receipt-text" title="无法查看此计费账户" />
      <EmptyState v-else-if="status === 'inactive'" icon="i-lucide-wallet" title="此计费账户尚未就绪" description="模型服务启用后可查看充值订单。" />
      <UAlert v-else-if="!page" color="error" variant="soft" title="暂时无法读取充值订单" role="alert">
        <template #actions><UButton color="neutral" variant="outline" size="sm" @click="$emit('retry')">重试</UButton></template>
      </UAlert>
      <EmptyState v-else-if="page.items.length === 0" icon="i-lucide-receipt-text" title="还没有充值订单" />
      <template v-else>
        <ul class="divide-y divide-default rounded-lg border border-default">
          <li v-for="item in page.items" :key="item.receiptId" class="grid min-w-0 gap-3 px-4 py-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1.3fr)_minmax(0,.8fr)_minmax(0,1fr)]">
            <div class="min-w-0 space-y-1">
              <NuxtLink :to="rechargeReceiptPage(accountId, item.receiptId)" :external="commerce" :aria-label="`查看订单 ${item.receiptId}`" class="break-all rounded-sm font-mono text-sm font-medium text-primary underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">{{ item.receiptId }}</NuxtLink>
              <p class="text-xs text-muted">创建于 <time :datetime="item.createdAt">{{ formatDate(item.createdAt) }}</time></p>
            </div>
            <div class="min-w-0 space-y-1">
              <p class="text-sm text-highlighted">{{ rechargeMethodLabels[item.method] }} <span class="break-all font-medium tabular-nums">{{ formatRechargeCny(item.amountMinor) }}</span></p>
              <p class="text-xs text-muted">订单额度 <span class="break-all tabular-nums">{{ formatQuota(item.quotaUnits) }}</span></p>
            </div>
            <BillingRechargeStatus :receipt="item" />
          </li>
        </ul>
      </template>
    </ResourceState>
    <nav v-if="pageNumber && pageNumber > 1 || page?.nextCursor" class="flex flex-wrap items-center gap-3" aria-label="充值订单分页">
      <UButton v-if="pageNumber && pageNumber > 1" color="neutral" variant="outline" :disabled="loadingMore" @click="$emit('previous')">上一页订单</UButton>
      <span v-if="pageNumber" class="text-sm text-muted" aria-live="polite">第 {{ pageNumber }} 页</span>
      <UButton v-if="page?.nextCursor" color="neutral" variant="outline" :loading="loadingMore" :disabled="loadingMore" @click="$emit('more', page.nextCursor)">下一页订单</UButton>
    </nav>
  </section>
</template>
