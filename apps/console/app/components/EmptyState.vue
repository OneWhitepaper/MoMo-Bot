<script setup lang="ts">
defineProps<{ title: string; description?: string; icon?: string }>()
</script>

<template>
  <div class="rounded-lg border border-dashed border-default px-6 py-14 text-center">
    <UIcon :name="icon ?? 'i-lucide-inbox'" class="mx-auto mb-4 size-8 text-dimmed" />
    <h2 class="text-base font-medium text-highlighted">{{ title }}</h2>
    <p v-if="description" class="mx-auto mt-2 max-w-md text-sm leading-6 text-muted">{{ description }}</p>
    <div v-if="$slots.default" class="mt-5"><slot /></div>
  </div>
</template>
