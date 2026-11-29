<script setup lang="ts">
import { formatDate } from '~/utils/platform'
import { usageMonths } from '~/utils/workspace-usage'

const props = defineProps<{ workspaceId: string }>()
const months = usageMonths(new Date())
const month = ref(months[0]!)
const { page, error, pending, downloading, expired, offset, refresh, next, download } = useWorkspaceUsage(toRef(props, 'workspaceId'), month)
const count = (value: string) => BigInt(value).toLocaleString('zh-CN')
const amount = (value: string | null, currency: string) => value === null ? '—' : `${value} ${currency}`
const pricingLabel = { fresh: '按运行环境已应用的售价估算', retained: '按运行环境保留的上次有效售价估算', unset: '运行环境未配置售价' } as const
</script>

<template>
  <div class="min-w-0 space-y-6">
    <section class="flex flex-wrap items-end justify-between gap-4 rounded-lg border border-default p-4 sm:p-5" aria-label="报表范围">
      <div class="min-w-0 space-y-2">
        <UFormField label="报表月份（UTC）" name="runtime-usage-month">
          <USelect v-model="month" :items="months" />
        </UFormField>
        <p class="text-sm text-muted">数据来自工作区运行账本，按 UTC 归组。模型渠道实际扣费请查看 <NuxtLink to="/usage" class="text-primary underline underline-offset-2">网关已结算用量</NuxtLink>。</p>
      </div>
      <UButton color="neutral" variant="outline" icon="i-lucide-refresh-cw" :loading="pending && !page" :disabled="pending || downloading" @click="refresh">刷新报表</UButton>
    </section>
    <UAlert v-if="error" color="error" variant="soft" icon="i-lucide-circle-alert" title="无法完成报表请求" :description="error.message" role="alert" />
    <template v-if="page">
      <section aria-label="整月合计" class="space-y-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="space-y-1">
            <h2 class="text-lg font-semibold text-highlighted">{{ page.month }} UTC 用量快照</h2>
            <p class="text-sm text-muted">生成时间：{{ formatDate(page.asOf) }} · {{ pricingLabel[page.pricingSync] }}<template v-if="page.appliedSettingsRevision !== null">（设置版本 {{ page.appliedSettingsRevision }}）</template></p>
          </div>
          <UButton color="neutral" variant="outline" icon="i-lucide-download" :loading="downloading" :disabled="pending || downloading || expired" @click="download">全部导出 · {{ count(page.rowCount.toString()) }} 行</UButton>
        </div>
        <dl class="grid min-w-0 grid-cols-2 gap-px overflow-hidden rounded-lg border border-default bg-default sm:grid-cols-3">
          <div v-for="item in [
            { label: '全部调用', value: count(page.totals.turns) },
            { label: '已知成本合计（USD）', value: amount(page.totals.knownCostUsd, 'USD') },
            { label: '渠道报告成本（USD）', value: amount(page.totals.reportedUsd, 'USD') },
            { label: '估算成本（USD）', value: amount(page.totals.estimatedUsd, 'USD') },
            { label: '成本未知的调用', value: count(page.totals.unknownCostTurns) },
            { label: `售价估算（${page.sellingCurrency}）`, value: amount(page.totals.billableEstimate, page.sellingCurrency) },
          ]" :key="item.label" class="min-w-0 bg-elevated/50 p-3 sm:p-4">
            <dt class="text-xs text-muted">{{ item.label }}</dt><dd class="mt-1 break-all text-base font-semibold tabular-nums text-highlighted">{{ item.value }}</dd>
          </div>
        </dl>
        <p class="text-sm text-muted">已知成本合计包括渠道报告和估算。售价估算未覆盖 {{ count(page.totals.unknownPriceTurns) }} 次调用，币种取自运行环境的定价配置；无需与实际扣费相加。</p>
      </section>
      <div v-if="page.rows.length" role="region" tabindex="0" aria-label="用量明细表" class="console-table-wrap focus-visible:ring-2 focus-visible:ring-primary focus-visible:outline-none">
        <table class="console-table">
          <caption class="sr-only">按 UTC 日期、驱动和模型汇总的运行环境用量</caption>
          <thead><tr><th scope="col">UTC 日期</th><th scope="col">驱动 / 模型</th><th scope="col">调用 / 未知成本</th><th scope="col">输入 / 输出 / 缓存 token</th><th scope="col">渠道报告成本（USD）</th><th scope="col">估算成本（USD）</th><th scope="col">售价估算（{{ page.sellingCurrency }}）</th><th scope="col">未知售价</th></tr></thead>
          <tbody><tr v-for="row in page.rows" :key="JSON.stringify([row.day, row.driver, row.model])">
            <td class="tabular-nums">{{ row.day }}</td><td><div class="max-w-52 wrap-anywhere whitespace-normal"><span class="text-muted">{{ row.driver }}</span><br><span class="font-medium text-highlighted">{{ row.model }}</span></div></td>
            <td class="tabular-nums">{{ count(row.turns) }} / {{ count(row.unknownCostTurns) }}</td>
            <td class="tabular-nums">{{ count(row.input) }} / {{ count(row.output) }} / {{ count(row.cachedInput) }}</td>
            <td class="max-w-52 wrap-anywhere whitespace-normal tabular-nums">{{ amount(row.reportedUsd, 'USD') }}</td>
            <td class="max-w-52 wrap-anywhere whitespace-normal tabular-nums">{{ amount(row.estimatedUsd, 'USD') }}</td>
            <td class="max-w-52 wrap-anywhere whitespace-normal tabular-nums">{{ amount(row.billableEstimate, page.sellingCurrency) }}</td>
            <td class="tabular-nums">{{ count(row.unknownPriceTurns) }}</td>
          </tr></tbody>
        </table>
      </div>
      <EmptyState v-else title="本月没有工作区用量记录" description="运行账本产生新记录后，可以刷新报表。" />
      <nav v-if="page.rowCount" class="flex flex-wrap items-center justify-between gap-3" aria-label="用量分页">
        <p class="text-sm tabular-nums text-muted" aria-live="polite">第 {{ count(String(offset + 1)) }}–{{ count(String(offset + page.rows.length)) }} 行 · 共 {{ count(String(page.rowCount)) }} 行</p>
        <UButton v-if="page.nextAfter" color="neutral" variant="outline" :loading="pending" :disabled="pending || downloading || expired" @click="next">下一页</UButton>
      </nav>
    </template>
    <ResourceState v-else-if="!error" :pending="true" />
  </div>
</template>
