<script setup lang="ts">
import type { WorkspaceSettingsForm } from '~/utils/workspace-settings'
defineProps<{ disabled: boolean; errors: Record<string, string> }>()
const brand = defineModel<WorkspaceSettingsForm['brand']>({ required: true })
</script>

<template>
  <section class="min-w-0 space-y-4 border-t border-default pt-5" aria-labelledby="workspace-brand-title">
    <h2 id="workspace-brand-title" class="text-base font-semibold text-highlighted">品牌</h2>
    <USwitch v-model="brand.custom" label="使用自定义品牌" :disabled="disabled" />
    <p v-if="!brand.custom" class="text-sm text-muted">工作区使用 MoMo bot 默认品牌。</p>
    <div v-else class="grid min-w-0 gap-4 sm:grid-cols-2">
      <UFormField label="品牌名称" name="name" :error="errors.name" required>
        <UInput v-model="brand.name" maxlength="40" :disabled="disabled" class="w-full" />
      </UFormField>
      <UFormField label="品牌简介" name="tagline" :error="errors.tagline">
        <UInput v-model="brand.tagline" maxlength="120" :disabled="disabled" class="w-full" />
      </UFormField>
      <UFormField label="主题颜色" name="accent" :error="errors.accent">
        <UInput v-model="brand.accent" maxlength="7" placeholder="#6750A4" :disabled="disabled" class="w-full" />
      </UFormField>
      <UFormField label="支持页面" name="supportUrl" :error="errors.supportUrl">
        <UInput v-model="brand.supportUrl" maxlength="2048" placeholder="https://" :disabled="disabled" class="w-full" />
      </UFormField>
      <WorkspaceBrandImage v-model="brand.logo" field="logo" label="品牌 Logo" :error="errors.logo" :disabled="disabled" />
      <WorkspaceBrandImage v-model="brand.favicon" field="favicon" label="浏览器图标" :error="errors.favicon" :disabled="disabled" />
    </div>
  </section>
</template>
