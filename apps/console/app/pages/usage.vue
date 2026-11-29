<script setup lang="ts">
import type { BillingUsagePage } from '@momo/platform-contracts'
import { formatQuota, totalQuota, usageCsv } from '~/utils/billing'
import { formatDate } from '~/utils/platform'
useSeoMeta({ title: '用量 · MoMo bot' })
const wallet = useBillingAccount()
await wallet.ready
const { account, accounts, canManage, activating, actionError } = wallet
const cursors = ref<string[]>([''])
const pageIndex = ref(0)
const query = computed(() => ({ limit: 25, cursor: cursors.value[pageIndex.value] ?? '' }))
const usage = useBillingResource<BillingUsagePage>('usage', account, '/usage', query)
await usage.ready
const total = computed(() => usage.data.value?.status === 'ready' ? totalQuota(usage.data.value.items) : null)
watch(() => account.value?.id, () => { cursors.value = ['']; pageIndex.value = 0 }, { flush: 'sync' })
function nextPage() {
  const next = usage.data.value?.nextCursor
  if (!next || usage.pending.value) return
  cursors.value = [...cursors.value.slice(0, pageIndex.value + 1), next]
  pageIndex.value++
}
function exportPage() {
  const page = usage.data.value
  if (!page || page.status !== 'ready' || !page.quotaPerUnit || usage.pending.value) return
  const url = URL.createObjectURL(new Blob([usageCsv(page.items, page.quotaPerUnit)], { type: 'text/csv;charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `momo-gateway-usage-page-${pageIndex.value + 1}.csv`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
async function activate() { await wallet.activate(); await usage.refresh() }
async function refresh() { await Promise.all([wallet.refresh(), usage.refresh()]) }
</script>

<template>
  <ConsolePage title="用量" description="按计费账户查看网关记录的已结算模型调用。">
    <ResourceState :pending="wallet.pending.value" :error="wallet.error.value" @retry="wallet.refresh()">
      <BillingAccountSelector :accounts="accounts" :account="account" :can-manage="canManage" @select="wallet.select" />
      <UAlert v-if="actionError" color="error" variant="soft" :description="actionError" />
      <ResourceState :pending="wallet.state.pending.value" :error="wallet.state.error.value" @retry="refresh">
        <BillingAccountState v-if="wallet.state.data.value" :status="wallet.state.data.value.status" :can-manage="canManage" :activating="activating" @activate="activate" @refresh="refresh">
          <ResourceState :pending="usage.pending.value" :error="usage.error.value" @retry="usage.refresh()">
            <EmptyState v-if="usage.data.value?.status !== 'ready'" title="用量数据暂不可用" :description="usage.data.value?.unavailableReason === 'consume_logging_disabled' ? '网关已关闭用量记录。重新开启后，关闭期间的用量仍无法补录。' : '未能读取网关已结算记录。'"><UButton color="neutral" variant="outline" @click="refresh">重新加载</UButton></EmptyState>
            <template v-else>
              <section class="flex flex-wrap items-end justify-between gap-4 border-b border-default pb-7">
                <div><p class="text-sm text-muted">本页记录的已结算额度</p><p class="mt-2 break-all text-2xl font-semibold tabular-nums text-highlighted">{{ formatQuota(total) }} <span class="text-sm font-normal text-muted">quota</span></p><p class="mt-2 text-xs text-muted">仅合计本页记录。关闭记录期间的用量和超过保留期限的记录不会显示。</p><p class="mt-1 text-xs text-muted">换算比例：{{ formatQuota(usage.data.value.quotaPerUnit) }} quota / 计价单位</p></div>
                <UButton color="neutral" variant="outline" icon="i-lucide-download" :disabled="!usage.data.value.items.length || !usage.data.value.quotaPerUnit" @click="exportPage">导出本页记录 CSV</UButton>
              </section>
              <div v-if="usage.data.value.items.length" class="console-table-wrap"><table class="console-table"><thead><tr><th scope="col">时间</th><th scope="col">模型</th><th scope="col">输入 / 输出 token</th><th scope="col" class="actions">已结算 quota</th><th scope="col">请求 ID</th></tr></thead><tbody><tr v-for="record in usage.data.value.items" :key="record.id"><td>{{ formatDate(record.createdAt) }}</td><td class="font-medium text-highlighted">{{ record.model }}</td><td class="tabular-nums">{{ record.inputTokens.toLocaleString('zh-CN') }} / {{ record.outputTokens.toLocaleString('zh-CN') }}</td><td class="actions tabular-nums">{{ formatQuota(record.quota) }}</td><td class="max-w-52 truncate font-mono text-xs" :title="record.requestId">{{ record.requestId || '未提供' }}</td></tr></tbody></table></div>
              <EmptyState v-else title="本页没有用量记录" description="有新记录时会在这里显示。" />
              <nav class="flex items-center justify-between gap-3" aria-label="用量分页"><UButton color="neutral" variant="outline" :disabled="pageIndex === 0" @click="pageIndex--">上一页</UButton><p class="text-sm tabular-nums text-muted">第 {{ pageIndex + 1 }} 页 · 每页最多 25 条</p><UButton color="neutral" variant="outline" :disabled="!usage.data.value.nextCursor" @click="nextPage">下一页</UButton></nav>
            </template>
          </ResourceState>
        </BillingAccountState>
      </ResourceState>
    </ResourceState>
  </ConsolePage>
</template>
