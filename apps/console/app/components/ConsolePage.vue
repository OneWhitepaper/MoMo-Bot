<script setup lang="ts">
defineProps<{ title: string; description?: string }>()
</script>

<template>
  <section class="console-page space-y-7">
    <header class="flex flex-wrap items-start justify-between gap-4">
      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight text-highlighted">{{ title }}</h1>
        <p v-if="description" class="mt-1.5 text-sm text-muted">{{ description }}</p>
      </div>
      <div v-if="$slots.actions" class="flex items-center gap-2"><slot name="actions" /></div>
    </header>
    <slot />
  </section>
</template>
