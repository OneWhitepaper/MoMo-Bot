<script setup lang="ts">
import { clearError } from '#app'
import type { NuxtError } from '#app'
const props = defineProps<{ error: NuxtError }>()
const missing = computed(() => props.error.statusCode === 404)
</script>

<template>
  <UApp>
    <main class="flex min-h-dvh items-center justify-center bg-default p-6">
      <div class="max-w-md text-center">
        <img src="/momo-bot.png" alt="MoMo bot" width="56" height="56" class="mx-auto mb-7 size-14 rounded-2xl" />
        <h1 class="text-2xl font-semibold text-highlighted">{{ missing ? '没有找到这个页面' : '服务暂时不可用' }}</h1>
        <p class="mt-3 text-sm leading-6 text-muted">{{ missing ? '页面可能已经移动，请返回控制台继续。' : '暂时无法连接账号服务。请稍后重新尝试。' }}</p>
        <UButton class="mt-7" @click="clearError({ redirect: '/' })">{{ missing ? '返回控制台' : '重新尝试' }}</UButton>
      </div>
    </main>
  </UApp>
</template>
