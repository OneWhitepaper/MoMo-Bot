<script setup lang="ts">
import type { Organization } from '~/types/platform'
import { platformError } from '~/utils/platform'
const open = defineModel<boolean>('open', { default: false })
const { request, loadSession, selectOrganization } = usePlatform()
const name = ref('')
const pending = ref(false)
const error = ref('')
const toast = useToast()

async function create() {
  if (!name.value.trim() || pending.value) return
  pending.value = true
  error.value = ''
  try {
    const result = await request<{ organization: Organization }>('/api/platform/v1/organizations', { method: 'POST', body: { name: name.value.trim() } })
    await loadSession()
    selectOrganization(result.organization.id)
    open.value = false
    name.value = ''
    toast.add({ title: '组织已创建', color: 'success' })
  } catch (reason) {
    error.value = platformError(reason)
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <UModal v-model:open="open" title="创建组织" description="组织用于管理成员、工作区和模型服务。">
    <template #body>
      <form class="space-y-5" @submit.prevent="create">
        <UFormField label="组织名称" required>
          <UInput v-model="name" name="name" placeholder="例如：我的团队" maxlength="80" required autofocus class="w-full" />
        </UFormField>
        <UAlert v-if="error" color="error" variant="soft" :description="error" />
        <div class="flex justify-end gap-2">
          <UButton color="neutral" variant="ghost" :disabled="pending" @click="open = false">取消</UButton>
          <UButton type="submit" :loading="pending" :disabled="!name.trim()">创建组织</UButton>
        </div>
      </form>
    </template>
  </UModal>
</template>
