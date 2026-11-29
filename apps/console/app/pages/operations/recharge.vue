<script setup lang="ts">
import { formatDate } from '~/utils/platform'
import { attentionReasonLabels, caseStateLabels } from '~/utils/recharge'
import { formatRechargeCny, isRechargeId } from '~/utils/recharge-receipts'

useSeoMeta({ title: '充值运营 · MoMo bot' })
const support = useRechargeSupport()
const { actor, access, attention, cases, cursors, loading, errors, target, detail, detailState, pending, busy, notice } = support
const locked = computed(() => busy.value || !!pending.value)
const accountId = ref('')
const receiptId = ref('')
const finderInvalid = ref(false)
const detailHeading = ref<HTMLElement | null>(null)
function select(account: string, receipt: string) {
  if (!isRechargeId(account) || !isRechargeId(receipt)) { finderInvalid.value = true; return }
  finderInvalid.value = false; accountId.value = account; receiptId.value = receipt
  void support.select({ accountId: account, receiptId: receipt })
  void nextTick(() => detailHeading.value?.focus())
}
watch(actor, () => { accountId.value = ''; receiptId.value = ''; finderInvalid.value = false }, { flush: 'sync' })
watch(access, state => { if (state === 'denied') { accountId.value = ''; receiptId.value = ''; finderInvalid.value = false } }, { flush: 'sync' })
</script>

<template>
  <ConsolePage title="充值运营" description="核对模型充值队列、处理外部凭证与额度追回。">
    <template #actions><UButton color="neutral" variant="outline" type="button" :disabled="access !== 'ready' || locked" @click="support.loadQueue('attention'); support.loadQueue('cases')">刷新队列</UButton></template>
    <ResourceState :pending="access === 'loading'">
      <EmptyState v-if="access === 'denied'" icon="i-lucide-lock" title="无充值运营权限" description="请联系管理员检查独立充值运营授权。">
        <UButton type="button" color="neutral" variant="outline" @click="support.refreshAccess">重新检查权限</UButton>
      </EmptyState>
      <UAlert v-else-if="access === 'unavailable'" color="error" variant="soft" title="充值运营暂时不可用">
        <template #actions><UButton type="button" size="sm" color="neutral" variant="outline" @click="support.refreshAccess">重试</UButton></template>
      </UAlert>
      <template v-else>
        <div class="grid min-w-0 gap-5 xl:grid-cols-2">
          <section class="min-w-0 space-y-3 rounded-lg border border-default p-4" aria-labelledby="recharge-attention-title">
            <h2 id="recharge-attention-title" class="text-lg font-semibold text-highlighted">待核对订单</h2>
            <ResourceState :pending="loading.attention">
              <UAlert v-if="errors.attention" title="无法读取待核对队列" variant="soft" color="error"><template #actions><UButton type="button" color="neutral" variant="outline" size="sm" @click="support.loadQueue('attention')">重试</UButton></template></UAlert>
              <p v-else-if="!attention?.items.length" class="text-sm text-muted">没有待核对订单。</p>
              <ul v-else class="divide-y divide-default">
                <li v-for="item in attention.items" :key="`${item.accountId}:${item.receipt.receiptId}:${item.reason}`" class="grid min-w-0 gap-2 py-3">
                  <div class="flex flex-wrap items-center gap-2"><UBadge color="warning" variant="subtle">{{ attentionReasonLabels[item.reason] }}</UBadge><span class="text-sm tabular-nums">{{ formatRechargeCny(item.receipt.amountMinor) }}</span></div>
                  <p class="break-all font-mono text-xs text-muted">{{ item.receipt.receiptId }}</p>
                  <BillingRechargeStatus :receipt="item.receipt" />
                  <p class="text-xs text-muted">加入队列：<time :datetime="item.since">{{ formatDate(item.since) }}</time></p>
                  <p class="text-xs text-muted">最近核实：<time v-if="item.lastVerifiedAt" :datetime="item.lastVerifiedAt">{{ formatDate(item.lastVerifiedAt) }}</time><span v-else>未核实</span></p>
                  <UButton class="justify-self-start" type="button" color="neutral" variant="outline" size="sm" :disabled="locked" :aria-label="`处理订单 ${item.receipt.receiptId}`" @click="select(item.accountId, item.receipt.receiptId)">处理订单</UButton>
                </li>
              </ul>
            </ResourceState>
            <nav v-if="cursors.attention.length > 1 || attention?.nextCursor" class="flex flex-wrap items-center gap-2" aria-label="待核对订单分页">
              <UButton type="button" size="sm" color="neutral" variant="outline" :disabled="locked || loading.attention || cursors.attention.length < 2" @click="support.changePage('attention')">上一页</UButton>
              <span class="text-sm text-muted" aria-live="polite">第 {{ cursors.attention.length }} 页</span>
              <UButton v-if="attention?.nextCursor" type="button" size="sm" color="neutral" variant="outline" :disabled="locked || loading.attention" @click="support.changePage('attention', attention.nextCursor)">下一页</UButton>
            </nav>
          </section>
          <section class="min-w-0 space-y-3 rounded-lg border border-default p-4" aria-labelledby="recharge-cases-title">
            <h2 id="recharge-cases-title" class="text-lg font-semibold text-highlighted">充值工单</h2>
            <ResourceState :pending="loading.cases">
              <UAlert v-if="errors.cases" title="无法读取充值工单" variant="soft" color="error"><template #actions><UButton type="button" color="neutral" variant="outline" size="sm" @click="support.loadQueue('cases')">重试</UButton></template></UAlert>
              <p v-else-if="!cases?.items.length" class="text-sm text-muted">没有充值工单。</p>
              <ul v-else class="divide-y divide-default">
                <li v-for="item in cases.items" :key="item.case.caseId" class="grid min-w-0 gap-2 py-3">
                  <div class="flex flex-wrap items-center gap-2"><UBadge color="neutral" variant="subtle">{{ caseStateLabels[item.case.state] }}</UBadge><span class="text-sm">{{ item.case.kind === 'refund' ? '退款工单' : '拒付工单' }}</span></div>
                  <p class="break-all font-mono text-xs text-muted">{{ item.receipt.receiptId }}</p>
                  <BillingRechargeStatus :receipt="item.receipt" />
                  <p class="text-xs text-muted">最近更新：<time :datetime="item.case.updatedAt">{{ formatDate(item.case.updatedAt) }}</time></p>
                  <UButton class="justify-self-start" type="button" color="neutral" variant="outline" size="sm" :disabled="locked" :aria-label="`查看工单 ${item.case.caseId}`" @click="select(item.accountId, item.receipt.receiptId)">查看工单</UButton>
                </li>
              </ul>
            </ResourceState>
            <nav v-if="cursors.cases.length > 1 || cases?.nextCursor" class="flex flex-wrap items-center gap-2" aria-label="充值工单分页">
              <UButton type="button" size="sm" color="neutral" variant="outline" :disabled="locked || loading.cases || cursors.cases.length < 2" @click="support.changePage('cases')">上一页</UButton>
              <span class="text-sm text-muted" aria-live="polite">第 {{ cursors.cases.length }} 页</span>
              <UButton v-if="cases?.nextCursor" type="button" size="sm" color="neutral" variant="outline" :disabled="locked || loading.cases" @click="support.changePage('cases', cases.nextCursor)">下一页</UButton>
            </nav>
          </section>
        </div>
        <section class="min-w-0 space-y-4" aria-labelledby="recharge-support-order-title">
          <h2 id="recharge-support-order-title" ref="detailHeading" tabindex="-1" class="text-lg font-semibold text-highlighted focus:outline-none">处理指定订单</h2>
          <form class="flex flex-wrap items-end gap-3" @submit.prevent="select(accountId.trim(), receiptId.trim())">
            <label class="grid w-full min-w-0 max-w-80 gap-1.5 text-sm font-medium">计费账户编号<UInput v-model="accountId" required maxlength="36" autocomplete="off" :disabled="locked" /></label>
            <label class="grid w-full min-w-0 max-w-80 gap-1.5 text-sm font-medium">充值订单编号<UInput v-model="receiptId" required maxlength="36" autocomplete="off" :disabled="locked" /></label>
            <UButton type="submit" color="neutral" variant="outline" :disabled="locked">查询指定订单</UButton>
          </form>
          <p v-if="finderInvalid" class="text-sm text-error" role="alert">请输入有效的计费账户编号和订单编号。</p>
          <div v-if="target" class="min-w-0 space-y-4">
            <p class="break-all text-sm text-muted">当前订单：<span class="font-mono">{{ target.receiptId }}</span></p>
            <p v-if="notice" role="status" class="text-sm text-toned">{{ notice }}</p>
            <div v-if="pending" class="space-y-2 rounded-lg border border-default p-3" aria-label="原运营操作">
              <p class="break-all text-sm text-muted">请求编号：<span class="font-mono">{{ pending.body.operationId }}</span></p>
              <UButton type="button" color="neutral" variant="outline" :loading="busy" @click="support.send">重试相同运营请求</UButton>
            </div>
            <ResourceState :pending="detailState === 'loading'">
              <EmptyState v-if="detailState === 'not_found'" icon="i-lucide-search" title="未找到此账户的充值订单" />
              <UAlert v-else-if="detailState === 'unavailable'" variant="soft" color="error" title="暂时无法查询此订单的工单"><template #actions><UButton type="button" color="neutral" variant="outline" size="sm" :disabled="locked" @click="support.loadDetail">重试</UButton></template></UAlert>
              <template v-else>
                <p v-if="!detail?.length" class="text-sm text-muted">此订单没有工单。</p>
                <div v-if="detail" class="space-y-3">
                  <div class="flex flex-wrap gap-2">
                    <UButton v-if="!detail.some(item => item.kind === 'refund')" type="button" color="neutral" variant="outline" :disabled="locked" @click="support.submit({ kind: 'refund' })">创建退款工单</UButton>
                    <UButton v-if="!detail.some(item => item.kind === 'dispute')" type="button" color="neutral" variant="outline" :disabled="locked" @click="support.submit({ kind: 'dispute' })">创建拒付工单</UButton>
                    <UButton type="button" color="neutral" variant="ghost" :disabled="locked" @click="support.loadDetail">刷新当前工单</UButton>
                  </div>
                  <RechargeCaseEditor v-for="entry in detail" :key="`${entry.caseId}:${entry.revision}`" :entry="entry" :actor="actor" :locked="locked" @submit="support.submit({ caseId: entry.caseId, action: $event })" />
                </div>
              </template>
            </ResourceState>
          </div>
        </section>
      </template>
    </ResourceState>
  </ConsolePage>
</template>
