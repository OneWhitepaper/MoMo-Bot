<script setup lang="ts">
import type { BillingModelPrice } from '@momo/platform-contracts'
import { dynamicModelPriceText, formatModelRate, modelPriceCategoryLabel, modelPriceContextText } from '~/utils/model-pricing'
import { formatDate } from '~/utils/platform'
defineProps<{ price: BillingModelPrice | null; pending: boolean; error: string; modelName: string }>()
defineEmits<{ retry: [] }>()
</script>

<template>
  <section :aria-label="`${modelName}的价格说明`" role="region" class="max-w-3xl space-y-4 whitespace-normal py-1 text-sm">
    <ResourceState :pending="pending">
      <div v-if="error" role="alert" class="space-y-3">
        <p class="text-error">{{ error }}</p>
        <UButton color="neutral" variant="outline" size="sm" @click="$emit('retry')">重试价格</UButton>
      </div>
      <div v-else-if="price" class="space-y-4">
        <template v-if="price.kind === 'fixed_tokens' || price.kind === 'fixed_request'">
          <p class="font-medium text-highlighted">{{ price.kind === 'fixed_tokens' ? '按 Token 计费' : '按次计费' }}</p>
          <dl class="space-y-2">
            <div v-for="rate in price.rates" :key="rate.category" class="flex flex-wrap items-baseline gap-x-6 gap-y-1">
              <dt class="text-muted">{{ modelPriceCategoryLabel(rate.category) }}</dt>
              <dd class="break-all font-mono tabular-nums text-highlighted">{{ formatModelRate(rate.amount, price.currency, rate.unit) }}</dd>
            </div>
          </dl>
          <p v-if="price.includedInInput.length" class="text-muted">已包含在输入费率：{{ price.includedInInput.map(modelPriceCategoryLabel).join('、') }}。</p>
          <p class="text-muted">已应用账户分组倍率 <span class="font-mono tabular-nums">×{{ price.groupMultiplier }}</span></p>
        </template>
        <template v-else-if="price.kind === 'dynamic'">
          <p class="text-highlighted">{{ dynamicModelPriceText(price.dependencies) }}</p>
          <div v-if="price.contextBounds.length" class="space-y-1 text-muted">
            <p>计费规则包含以下上下文条件，具体费率取决于实际请求：</p>
            <ul class="list-disc space-y-1 ps-5"><li v-for="(bound, index) in price.contextBounds" :key="index">{{ modelPriceContextText(bound) }}</li></ul>
          </div>
        </template>
        <p v-else class="text-highlighted">暂无法确认该模型的费率。</p>
        <p class="text-muted">观察时间：<time :datetime="price.snapshot.observedAt">{{ formatDate(price.snapshot.observedAt) }}</time></p>
        <p class="text-muted">网关于此时间返回该账户的模型计费规则。实际账单还受请求用量、附加费用和定价变化影响。</p>
        <NuxtLink to="/usage" class="text-primary underline underline-offset-4">查看已结算用量</NuxtLink>
      </div>
    </ResourceState>
  </section>
</template>
