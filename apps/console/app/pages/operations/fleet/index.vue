<script setup lang="ts">
import { operatorUuid } from '~/utils/operator-console'

useSeoMeta({ title: '主机任务 · MoMo bot' })
const { session, scopedOidc } = usePlatform()
const actor = computed(() => !scopedOidc.value && session.value?.platformOperator ? session.value.user.id : null)
const jobId = ref('')
const invalid = ref(false)

watch(actor, () => { jobId.value = ''; invalid.value = false }, { flush: 'sync' })

async function openJob() {
  if (!actor.value) return
  const id = jobId.value.trim().toLowerCase()
  invalid.value = !operatorUuid(id)
  if (!invalid.value) await navigateTo(`/operations/fleet/jobs/${id}`)
}
</script>

<template>
  <ConsolePage title="主机任务" description="通过任务 ID 查看已登记的工作区操作和处理状态。">
    <template v-if="actor" #actions>
      <UButton to="/operations/fleet/hosts" color="neutral" variant="outline" icon="i-lucide-server">查看主机</UButton>
    </template>
    <p v-if="!actor" role="status" class="text-sm text-muted">运营权限不可用，请重新登录或联系平台管理员。</p>
    <form v-else class="flex flex-wrap items-start gap-3 rounded-lg border border-default p-4" @submit.prevent="openJob">
      <UFormField label="任务 ID" :error="invalid ? '请输入有效的任务 ID。' : undefined" class="w-full max-w-md">
        <UInput v-model="jobId" type="text" maxlength="64" autocomplete="off" spellcheck="false" class="w-full" @update:model-value="invalid = false" />
      </UFormField>
      <UButton type="submit" color="neutral" variant="outline" icon="i-lucide-search" class="mt-6">查看任务</UButton>
    </form>
    <OperatorFleetRegistration v-if="actor" />
  </ConsolePage>
</template>
