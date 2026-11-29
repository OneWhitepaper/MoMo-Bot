<script setup lang="ts">
import type { BillingAccountSummary } from '@momo/platform-contracts'
import { billingAccountLabel } from '~/composables/useBillingAccounts'
defineProps<{ accounts: BillingAccountSummary[]; account: BillingAccountSummary | null; canManage: boolean }>()
defineEmits<{ select: [id: string] }>()
</script>

<template>
  <section class="flex flex-wrap items-end justify-between gap-3">
    <div class="w-full space-y-2 sm:max-w-sm">
      <label for="billing-account" class="block text-sm font-medium text-highlighted">计费账户</label>
      <USelect id="billing-account" :model-value="account?.id" :items="accounts.map(item => ({ label: billingAccountLabel(item), value: item.id }))" class="w-full" @update:model-value="$emit('select', String($event))" />
    </div>
    <p class="text-sm text-muted">{{ account?.kind === 'organization' ? (canManage ? '组织账户 · 可管理密钥' : '组织账户 · 只读权限') : '个人账户 · 仅供本人管理' }}</p>
  </section>
</template>
