<script setup lang="ts">
import type { BillingQuota } from '@momo/platform-contracts'
import { formatQuota } from '~/utils/billing'
defineProps<{ quota: BillingQuota | null }>()
</script>

<template>
  <section class="space-y-4 border-b border-default pb-7" aria-label="网关额度">
    <dl class="grid gap-5 sm:grid-cols-3">
      <div><dt class="text-sm text-muted">{{ quota?.remainingSource === 'persisted' ? '剩余额度（数据库快照）' : '剩余额度' }}</dt><dd class="mt-2 break-all text-xl font-semibold tabular-nums text-highlighted">{{ formatQuota(quota?.remaining) }}<span v-if="quota" class="ms-2 text-sm font-normal text-muted">quota</span></dd></div>
      <div><dt class="text-sm text-muted">{{ quota?.usedSource === 'persisted' ? '已用额度（数据库快照）' : '已用额度' }}</dt><dd class="mt-2 break-all text-xl font-semibold tabular-nums text-highlighted">{{ formatQuota(quota?.used) }}<span v-if="quota" class="ms-2 text-sm font-normal text-muted">quota</span></dd></div>
      <div><dt class="text-sm text-muted">网关换算比例</dt><dd class="mt-2 break-all text-sm tabular-nums text-highlighted">{{ quota ? `${formatQuota(quota.quotaPerUnit)} quota / 计价单位` : '暂不可读取' }}</dd></div>
    </dl>
    <p class="text-xs text-muted">网关实时额度可能包含进行中的扣款预留，数据库快照可能延迟。计价单位不代表任何已确认币种。</p>
  </section>
</template>
