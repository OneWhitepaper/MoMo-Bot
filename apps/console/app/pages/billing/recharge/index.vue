<script setup lang="ts">
import { billingAccountLabel } from '~/composables/useBillingAccounts'
import { openRechargeOrder } from '~/utils/recharge'
import { isRechargeId, parseRechargeReceiptPage, rechargeReceiptsEnabled } from '~/utils/recharge-receipts'

useSeoMeta({ title: '充值订单 · MoMo bot' })
const route = useRoute()
const commerce = rechargeReceiptsEnabled(useRuntimeConfig().public.modelRechargeEnabled)
const wallet = useBillingAccounts()
await wallet.ready
const { accounts } = wallet
const accountId = computed(() => route.query.account === undefined ? wallet.account.value?.id ?? '' : isRechargeId(route.query.account) ? route.query.account : '')
const account = computed(() => accounts.value.find(item => item.id === accountId.value) ?? null)
const { session } = usePlatform()
const canManage = computed(() => {
  const current = account.value
  return current?.canManage === true && (current.kind === 'personal' || session.value?.organizations.some(org => org.id === current.organizationId && (org.role === 'admin' || org.role === 'owner')) === true)
})
const cursors = ref([''])
const pageNumber = computed(() => cursors.value.length)
const cursor = computed(() => cursors.value.at(-1) ?? '')
const receipts = useRechargeRead(computed(() => canManage.value ? accountId.value : ''), { cursor })
watch(accountId, () => { cursors.value = [''] }, { flush: 'sync' })
const { read, pending } = receipts
const view = computed(() => account.value && !canManage.value ? { accountId: accountId.value, status: 'forbidden' as const } : read.value)
const page = computed(() => view.value.status === 'ready' && 'data' in view.value ? parseRechargeReceiptPage(view.value.data) : null)
const openOrder = computed(() => page.value?.items.find(openRechargeOrder))
const historyReady = computed(() => pageNumber.value === 1 && !!page.value && !pending.value)
function refreshRecent() { cursors.value = ['']; return receipts.refresh({ dedupe: 'cancel' }) }
const purchase = useRechargePurchase(computed(() => commerce && canManage.value ? accountId.value : ''), historyReady, computed(() => !!openOrder.value), refreshRecent)
useRechargePoll(computed(() => JSON.stringify([session.value?.user.id, accountId.value, cursor.value])), computed(() => !!openOrder.value && !pending.value), () => receipts.refresh({ dedupe: 'defer' }))
await receipts.ready
function more(next: string) {
  if (!pending.value && !cursors.value.includes(next)) cursors.value = [...cursors.value, next]
}
function previous() {
  if (!pending.value && cursors.value.length > 1) cursors.value = cursors.value.slice(0, -1)
}
async function select(id: string) {
  if (!accounts.value.some(item => item.id === id)) return
  await navigateTo({ path: '/billing/recharge', query: { account: id } })
}
</script>

<template>
  <ConsolePage title="模型充值" :description="commerce ? '为所选计费账户购买模型额度，查看收款与到账状态。' : '查询所选计费账户的充值订单。当前未开放付款。'">
    <template #actions><UButton to="/billing" color="neutral" variant="outline">返回账单</UButton></template>
    <ResourceState :pending="wallet.pending.value" :error="wallet.error.value" @retry="wallet.refresh()">
      <BillingAccountSelector v-if="accounts.length" :accounts="accounts" :account="account" :can-manage="canManage" @select="select" />
      <BillingRechargePurchase v-if="commerce && canManage && account" :account-id="accountId" :account-label="billingAccountLabel(account)" :history-ready="historyReady"
        :open-order="openOrder" :offer-state="purchase.offerState.value" :offers="purchase.offers.value" :quote="purchase.quote.value" :intent-id="purchase.intent.value?.operationId"
        :submitted="purchase.submitted.value" :busy="purchase.busy.value" :notice="purchase.notice.value" :enabled="purchase.enabled.value" :may-retry="purchase.mayRetry.value" :storage-ready="purchase.storageReady.value"
        @quote="purchase.getQuote" @confirm="purchase.confirm" @dismiss="purchase.dismissQuote" @retry-offers="purchase.loadOffers" @check="purchase.check" @retry="purchase.retry" />
      <BillingRechargeHistory :account-id="accountId" :read="view" :loading-more="pending" :page-number="pageNumber" :commerce="commerce" @retry="receipts.refresh()" @more="more" @previous="previous" />
    </ResourceState>
  </ConsolePage>
</template>
