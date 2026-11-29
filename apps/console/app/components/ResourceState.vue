<script setup lang="ts">
import { platformError } from '~/utils/platform'
defineProps<{ pending: boolean; error?: unknown }>()
defineEmits<{ retry: [] }>()
</script>

<template>
  <div v-if="pending" role="status" aria-live="polite" class="flex items-center justify-center gap-2 py-16 text-sm text-muted">
    <UIcon name="i-lucide-loader-circle" class="size-4 animate-spin" />正在加载…
  </div>
  <UAlert v-else-if="error" color="error" variant="soft" icon="i-lucide-circle-alert" title="加载失败" :description="platformError(error)">
    <template #actions><UButton color="error" variant="outline" size="sm" @click="$emit('retry')">重试</UButton></template>
  </UAlert>
  <slot v-else />
</template>
