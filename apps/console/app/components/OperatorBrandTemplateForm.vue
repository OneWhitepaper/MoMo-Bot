<script setup lang="ts">
import { buildBrandTemplateInput, templateFields, type TemplateBrand } from '~/utils/operator-console'

const props = defineProps<{ initial?: { label: string; brand: TemplateBrand }; disabled: boolean }>()
const emit = defineEmits<{ save: [value: { label: string; brand: TemplateBrand }] }>()
const label = ref(props.initial?.label ?? '')
const brand = reactive<TemplateBrand>({ name: '', ...props.initial?.brand })
const fields = Object.keys(templateFields) as (keyof TemplateBrand)[]
const limits = { name: 40, tagline: 120, accent: 7, logo: 300_000, favicon: 120_000, supportUrl: 2048 } as const
const errors = ref<Record<string, string>>({})
const form = ref<HTMLFormElement | null>(null)

async function save() {
  if (props.disabled) return
  const { value, errors: next } = buildBrandTemplateInput(label.value, brand)
  errors.value = next
  if (value) { emit('save', value); return }
  await nextTick()
  const first = Object.keys(next)[0]
  if (first) form.value?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus()
}
</script>

<template>
  <form ref="form" class="space-y-4" novalidate @submit.prevent="save">
    <fieldset :disabled="disabled" class="grid min-w-0 gap-4 sm:grid-cols-2">
      <UFormField label="模板名称" name="label" :error="errors.label" required>
        <UInput v-model="label" name="label" maxlength="80" dir="auto" class="w-full" />
      </UFormField>
      <UFormField v-for="key in fields" :key="key" :label="templateFields[key]" :name="key" :error="errors[key]" :required="key === 'name'" :class="key === 'tagline' || key === 'supportUrl' ? 'sm:col-span-2' : ''">
        <UTextarea v-if="key === 'logo' || key === 'favicon'" v-model="brand[key]" :name="key" :maxlength="limits[key]" :rows="2" class="w-full" spellcheck="false" dir="auto" />
        <UInput v-else v-model="brand[key]" :name="key" :maxlength="limits[key]" dir="auto" class="w-full" :placeholder="key === 'accent' ? '#6750A4' : undefined" />
      </UFormField>
    </fieldset>
    <p class="text-xs text-muted">图片可使用 HTTPS 地址或有效的内嵌图片。控制台只显示地址和颜色，不加载模板图片。</p>
    <UAlert v-if="errors.form" color="error" variant="soft" role="alert" title="模板未保存" :description="errors.form" />
    <UButton type="submit" icon="i-lucide-save" :disabled="disabled">保存模板</UButton>
  </form>
</template>
