<script setup lang="ts">
import { brandPreviewSource } from '~/utils/workspace-settings'
const props = defineProps<{ field: 'logo' | 'favicon'; label: string; disabled: boolean; error?: string }>()
const model = defineModel<string>({ required: true })
const approved = ref('')
const failed = ref(false)
const attempted = computed(() => brandPreviewSource(model.value, props.field, approved.value))
const needsApproval = computed(() => /^https:/iu.test(model.value.trim()) && attempted.value !== model.value.trim())
watch(model, () => { approved.value = ''; failed.value = false })
</script>

<template>
  <div class="min-w-0 space-y-2">
    <UFormField :label="label" :name="field" :error="error" description="使用 HTTPS 图片地址或内嵌图片。">
      <UTextarea v-model="model" :rows="2" autoresize :maxrows="3" class="w-full" :disabled="disabled" :maxlength="field === 'logo' ? 300000 : 120000" spellcheck="false" />
    </UFormField>
    <div class="flex flex-wrap items-center gap-2">
      <img v-if="attempted && !failed" :key="attempted" :src="attempted" referrerpolicy="no-referrer" :alt="`${label}预览`" width="40" height="40" class="size-10 rounded-md border border-default object-contain" @error="failed = true" />
      <img v-else src="/momo-bot.png" alt="MoMo bot 默认图标" width="40" height="40" class="size-10 rounded-md object-contain" />
      <UButton v-if="needsApproval" type="button" color="neutral" variant="ghost" size="sm" :aria-label="`预览${label}图片`" @click="approved = model.trim()">预览图片</UButton>
      <span v-if="failed || (approved && !attempted)" class="text-xs text-muted" role="status">图片暂不可预览。</span>
    </div>
  </div>
</template>
