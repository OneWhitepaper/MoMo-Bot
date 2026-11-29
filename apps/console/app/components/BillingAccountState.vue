<script setup lang="ts">
import type { BillingAccountStatus } from '@momo/platform-contracts'
defineProps<{ status: BillingAccountStatus; canManage: boolean; activating?: boolean }>()
defineEmits<{ activate: []; refresh: [] }>()
</script>

<template>
  <EmptyState v-if="status === 'inactive'" icon="i-lucide-sparkles" title="此账户尚未启用模型服务" :description="canManage ? '启用后可查看额度、授权模型和创建密钥。' : '由账户所有者或组织管理员启用。'">
    <UButton v-if="canManage" :loading="activating" @click="$emit('activate')">启用模型服务</UButton>
  </EmptyState>
  <EmptyState v-else-if="status === 'activating'" icon="i-lucide-clock-3" title="模型服务正在启用" description="正在核对启用结果，请刷新查看状态。">
    <UButton color="neutral" variant="outline" :loading="activating" @click="canManage ? $emit('activate') : $emit('refresh')">检查启用结果</UButton>
  </EmptyState>
  <EmptyState v-else-if="status === 'unavailable'" icon="i-lucide-unplug" title="模型服务暂不可用" description="当前无法读取网关数据，额度未知。">
    <UButton color="neutral" variant="outline" @click="$emit('refresh')">重新检查</UButton>
  </EmptyState>
  <slot v-else />
</template>
