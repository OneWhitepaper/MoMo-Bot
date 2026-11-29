<script setup lang="ts">
defineProps<{ state: string; entry?: string | null }>()
defineEmits<{ refresh: [] }>()
</script>

<template>
  <div v-if="state === 'loading'" role="status" class="flex items-center gap-2 py-8 text-sm text-muted">
    <UIcon name="i-lucide-loader-circle" class="size-4 motion-safe:animate-spin" />正在读取工作区…
  </div>
  <UAlert v-else-if="state === 'sign_in_required' && entry" icon="i-lucide-log-in" variant="soft" color="neutral"
    title="请先登录此工作区" description="登录后回到这里刷新，即可查看你有权限管理的 Bot。">
    <template #actions>
      <a :href="entry" rel="noreferrer noopener" referrerpolicy="no-referrer" target="_blank" class="font-medium text-primary underline underline-offset-4">登录工作区（新窗口）</a>
      <UButton color="neutral" variant="ghost" size="sm" @click="$emit('refresh')">刷新</UButton>
    </template>
  </UAlert>
  <EmptyState v-else-if="state === 'not_found'" title="工作区不可访问" description="链接无效，或你的账号没有访问权限。" icon="i-lucide-lock-keyhole">
    <UButton to="/workspaces" color="neutral" variant="outline">返回工作区</UButton>
  </EmptyState>
  <UAlert v-else-if="state !== 'ready'" icon="i-lucide-circle-alert" title="当前无法读取" description="工作区服务暂时不可用，请稍后重试。" variant="soft" color="warning">
    <template #actions><UButton color="neutral" variant="outline" size="sm" @click="$emit('refresh')">重试</UButton></template>
  </UAlert>
  <slot v-else />
</template>
