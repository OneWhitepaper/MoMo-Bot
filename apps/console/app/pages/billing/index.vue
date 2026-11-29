<script setup lang="ts">
import { rechargeReceiptsEnabled } from '~/utils/recharge-receipts'
const canReadReceipts = rechargeReceiptsEnabled(useRuntimeConfig().public.rechargeReceiptsEnabled)
const canRecharge = canReadReceipts && rechargeReceiptsEnabled(useRuntimeConfig().public.modelRechargeEnabled)
useSeoMeta({ title: '账单 · MoMo bot' })
const wallet = useBillingAccount()
await wallet.ready
const { account, accounts, canManage, activating, actionError } = wallet
</script>

<template>
  <ConsolePage title="账单" description="查看计费账户的原生额度与消费明细。">
    <ResourceState :pending="wallet.pending.value" :error="wallet.error.value" @retry="wallet.refresh()">
      <BillingAccountSelector :accounts="accounts" :account="account" :can-manage="canManage" @select="wallet.select" />
      <UAlert v-if="actionError" color="error" variant="soft" :description="actionError" />
      <ResourceState :pending="wallet.state.pending.value" :error="wallet.state.error.value" @retry="wallet.refresh()">
        <BillingAccountState v-if="wallet.state.data.value" :status="wallet.state.data.value.status" :can-manage="canManage" :activating="activating" @activate="wallet.activate" @refresh="wallet.refresh()">
          <BillingQuota :quota="wallet.state.data.value.quota" />
          <UButton to="/usage" color="neutral" variant="outline" trailing-icon="i-lucide-arrow-right">查看已结算明细</UButton>
        </BillingAccountState>
      </ResourceState>
    </ResourceState>
    <section v-if="canReadReceipts && account && canManage" aria-labelledby="billing-recharge-title" class="space-y-3">
      <h2 id="billing-recharge-title" class="text-lg font-semibold text-highlighted">模型充值</h2>
      <UButton :to="{ path: '/billing/recharge', query: { account: account.id } }" color="neutral" variant="outline" trailing-icon="i-lucide-arrow-right">{{ canRecharge ? '充值与订单' : '查看充值订单' }}</UButton>
    </section>
    <EmptyState v-if="!canRecharge" icon="i-lucide-receipt-text" title="支付服务尚未开放" description="当前无法充值、购买套餐或创建支付订单。" />
  </ConsolePage>
</template>
