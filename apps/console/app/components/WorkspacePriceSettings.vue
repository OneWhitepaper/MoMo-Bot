<script setup lang="ts">
import { priceRateFields, priceRateLabels, type WorkspaceSettingsForm } from '~/utils/workspace-settings'
const props = defineProps<{ disabled: boolean; errors: Record<string, string> }>()
const billing = defineModel<WorkspaceSettingsForm['billing']>({ required: true })
const hasDefault = computed(() => billing.value.prices.some(row => row.key.trim() === 'default'))
let nextRow = 1
function addPrice(key = '') {
  if (props.disabled || billing.value.prices.length >= 200 || (key === 'default' && hasDefault.value)) return
  nextRow = Math.max(nextRow, ...billing.value.prices.map(row => row.id + 1))
  billing.value.prices.push({ id: nextRow++, key, inputPerMillion: '', outputPerMillion: '', cachedInputPerMillion: '' })
}
</script>

<template>
  <section class="min-w-0 space-y-4 border-t border-default pt-5" aria-labelledby="workspace-price-title">
    <div>
      <h2 id="workspace-price-title" class="text-base font-semibold text-highlighted">售价估算</h2>
      <p class="mt-1 text-sm text-muted">费率按每百万 token 计算，仅用于工作区报表。<NuxtLink to="/usage" class="text-primary hover:underline">查看模型网关实际扣费</NuxtLink></p>
    </div>
    <UFormField label="估算币种" name="currency" :error="errors.currency" description="填写三位币种代码。留空时用 USD。">
      <UInput v-model="billing.currency" maxlength="3" placeholder="USD" :disabled="disabled" class="w-full max-w-36" />
    </UFormField>
    <p class="text-sm text-muted">先匹配「驱动标识/模型 ID」，再匹配完整的「模型 ID」，最后使用默认费率。模型 ID 中的斜杠会保留。</p>
    <div v-if="billing.prices.length" class="console-table-wrap max-w-full focus-visible:outline-2 focus-visible:outline-primary" role="region" aria-label="模型费率表" tabindex="0">
      <table class="console-table min-w-2xl">
        <thead><tr><th scope="col">匹配名称</th><th v-for="field in priceRateFields" :key="field" scope="col">{{ priceRateLabels[field] }}</th><th scope="col">操作</th></tr></thead>
        <tbody>
          <tr v-for="(row, index) in billing.prices" :key="row.id" class="align-top">
            <td>
              <UFormField :name="`price-${row.id}-key`" :error="errors[`price-${row.id}-key`]">
                <UInput v-model="row.key" :aria-label="`第 ${index + 1} 行匹配名称`" maxlength="160" placeholder="模型 ID 或 驱动/模型 ID" :disabled="disabled" class="w-48" />
              </UFormField>
            </td>
            <td v-for="field in priceRateFields" :key="field">
              <UFormField :name="`price-${row.id}-${field}`" :error="errors[`price-${row.id}-${field}`]" :ui="{ error: 'max-w-28 whitespace-normal' }">
                <UInput v-model="row[field]" :aria-label="`第 ${index + 1} 行${priceRateLabels[field]}费率`" inputmode="decimal" maxlength="30" :disabled="disabled" :placeholder="field === 'cachedInputPerMillion' ? '沿用输入费率' : '0.00'" class="w-28 tabular-nums" />
              </UFormField>
            </td>
            <td><UButton type="button" color="neutral" variant="ghost" size="sm" icon="i-lucide-trash-2" :aria-label="`移除第 ${index + 1} 行费率`" :disabled="disabled" @click="billing.prices.splice(index, 1)" /></td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="text-sm text-muted">尚未添加费率。</p>
    <p v-if="errors.prices" class="text-sm text-error" role="alert">{{ errors.prices }}</p>
    <div v-if="!disabled" class="flex flex-wrap gap-2">
      <UButton type="button" color="neutral" variant="outline" size="sm" icon="i-lucide-plus" :disabled="billing.prices.length >= 200" @click="addPrice()">添加模型费率</UButton>
      <UButton type="button" color="neutral" variant="outline" size="sm" :disabled="hasDefault || billing.prices.length >= 200" @click="addPrice('default')">添加默认费率</UButton>
    </div>
  </section>
</template>
