<script setup lang="ts">
import { errorStatus, platformError } from '~/utils/platform'

useSeoMeta({ title: '连接组织设备 · MoMo bot' })
const route = useRoute()
const { organization, desktopEnrollment, decideDesktopEnrollment } = usePlatform()
const code = computed(() => typeof route.query.code === 'string' && /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/.test(route.query.code) ? route.query.code : '')
const { data, pending, error, refresh } = await useAsyncData(computed(() => `platform-desktop-enrollment-${code.value}`), () => code.value ? desktopEnrollment(code.value) : Promise.resolve(null))
const selected = ref('')
const choices = computed(() => data.value?.organizations.map(item => ({ label: item.name, value: item.id })) ?? [])
watch([choices, organization], ([items, current]) => {
  selected.value = items.find(item => item.value === current?.id)?.value ?? items[0]?.value ?? ''
}, { immediate: true })
const decision = ref<'approve' | 'deny' | null>(null)
const completed = ref<'approve' | 'deny' | null>(null)
const unavailable = ref(false)
const decisionError = ref('')
const platforms = { darwin: 'macOS', windows: 'Windows', linux: 'Linux' }
watch(code, () => { completed.value = null; unavailable.value = false; decisionError.value = '' })

async function decide(action: 'approve' | 'deny') {
  if (!code.value || decision.value || (action === 'approve' && !selected.value)) return
  const submittedCode = code.value
  decision.value = action
  decisionError.value = ''
  try {
    await decideDesktopEnrollment(submittedCode, action === 'approve' ? selected.value : undefined)
    if (submittedCode === code.value) completed.value = action
  } catch (reason) {
    if (submittedCode !== code.value) return
    if (errorStatus(reason) === 410) unavailable.value = true
    else decisionError.value = platformError(reason)
  } finally { decision.value = null }
}
</script>

<template>
  <ConsolePage title="连接组织设备" description="核对桌面端显示的验证码，再选择是否允许连接。">
    <div class="max-w-xl">
      <UAlert v-if="!code" color="warning" variant="soft" icon="i-lucide-circle-alert" title="连接验证码无效" description="请从 MoMo 桌面端打开连接页面。" />
      <UAlert v-else-if="completed" :color="completed === 'approve' ? 'success' : 'neutral'" variant="soft" role="status" :icon="completed === 'approve' ? 'i-lucide-circle-check' : 'i-lucide-circle-x'" :title="completed === 'approve' ? '已批准连接' : '已拒绝连接'" description="可以返回 MoMo 桌面端查看结果。" />
      <UAlert v-else-if="unavailable || errorStatus(error) === 410" color="warning" variant="soft" icon="i-lucide-clock" title="连接请求不可用" description="请求已过期或处理完毕。请在 MoMo 桌面端发起新请求。" />
      <ResourceState v-else :pending="pending" :error="error" @retry="refresh">
        <UCard v-if="data">
          <dl class="space-y-4 text-sm">
            <div class="flex gap-4"><dt class="w-20 shrink-0 text-muted">验证码</dt><dd class="font-mono text-highlighted">{{ code }}</dd></div>
            <div class="flex gap-4"><dt class="w-20 shrink-0 text-muted">设备</dt><dd class="min-w-0 break-words text-highlighted">{{ data.device.name }}</dd></div>
            <div class="flex gap-4"><dt class="w-20 shrink-0 text-muted">系统</dt><dd>{{ platforms[data.device.platform] }}</dd></div>
          </dl>
          <UFormField v-if="choices.length" class="mt-6" label="连接到组织" name="desktop-organization">
            <USelect v-model="selected" :items="choices" class="w-full" :disabled="!!decision" />
          </UFormField>
          <p v-else class="mt-6 text-sm text-muted">此账号还没有可连接的组织。</p>
          <UAlert v-if="decisionError" class="mt-4" color="error" variant="soft" role="alert" title="操作失败" :description="decisionError" />
          <template #footer>
            <div class="flex flex-wrap gap-3">
              <UButton type="button" :loading="decision === 'approve'" :disabled="!selected || decision === 'deny'" @click="decide('approve')">批准连接</UButton>
              <UButton type="button" color="neutral" variant="outline" :loading="decision === 'deny'" :disabled="decision === 'approve'" @click="decide('deny')">拒绝连接</UButton>
            </div>
          </template>
        </UCard>
      </ResourceState>
    </div>
  </ConsolePage>
</template>
