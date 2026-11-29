<script setup lang="ts">
import type { Workspace } from '~/types/platform'
import { formatDate, platformError, workspaceLabels } from '~/utils/platform'
useSeoMeta({ title: '工作区 · MoMo bot' })
const { organization, scopedOidc, canManage, request } = usePlatform()
const { data, pending, error, refresh } = await useOrganizationResource<{ workspaces: Workspace[] }>('workspaces', id => `/api/platform/v1/workspaces?organizationId=${encodeURIComponent(id)}`)
const creating = ref(false)
const saving = ref(false)
const formError = ref('')
const name = ref('')
const slug = ref('')
const toast = useToast()
watch(() => organization.value?.id, () => { creating.value = false; formError.value = ''; name.value = ''; slug.value = '' })

async function createWorkspace() {
  const organizationId = organization.value?.id
  if (!organizationId || !canManage.value || saving.value) return
  saving.value = true
  formError.value = ''
  try {
    await request('/api/platform/v1/workspaces', { method: 'POST', body: { organizationId, name: name.value.trim(), slug: slug.value.trim() } })
    creating.value = false
    name.value = ''
    slug.value = ''
    await refresh()
    toast.add({ title: '工作区已登记', description: '登记信息已保存，运行状态会在接入后更新。', color: 'success' })
  } catch (reason) { formError.value = platformError(reason) }
  finally { saving.value = false }
}
</script>

<template>
  <ConsolePage title="工作区" description="查看组织的工作区和运行状态。">
    <template v-if="organization && canManage" #actions><UButton icon="i-lucide-plus" @click="creating = true">登记工作区</UButton></template>
    <OrganizationRequired v-if="!organization" />
    <ResourceState v-else :pending="pending" :error="error" @retry="refresh">
      <div v-if="data?.workspaces.length" class="console-table-wrap">
        <table class="console-table"><thead><tr><th scope="col">工作区</th><th scope="col">标识</th><th scope="col">状态</th><th scope="col">登记时间</th><th v-if="!scopedOidc" scope="col">操作</th></tr></thead>
          <tbody><tr v-for="workspace in data.workspaces" :key="workspace.id">
            <td><div class="flex items-center gap-3"><UIcon name="i-lucide-panels-top-left" class="size-4 text-muted" /><span class="font-medium text-highlighted">{{ workspace.name }}</span></div></td>
            <td class="font-mono text-muted">{{ workspace.slug }}</td>
            <td><UBadge :color="workspace.status === 'running' ? 'success' : workspace.status === 'error' ? 'error' : 'neutral'" variant="subtle">{{ workspaceLabels[workspace.status] }}</UBadge></td>
            <td class="text-muted">{{ formatDate(workspace.createdAt) }}</td>
            <td v-if="!scopedOidc"><div class="flex flex-wrap items-center gap-1"><UButton :to="`/workspaces/${workspace.id}/settings`" :aria-label="`${workspace.name}的运行设置`" type="button" color="neutral" variant="ghost" size="sm">运行设置</UButton><UButton v-if="canManage" :to="`/workspaces/${workspace.id}/runtime-usage`" :aria-label="`${workspace.name}的运行用量`" type="button" color="neutral" variant="ghost" size="sm">运行用量</UButton><UButton v-if="canManage" :to="`/workspaces/${workspace.id}/members`" :aria-label="`${workspace.name}的成员`" color="neutral" variant="ghost" size="sm">成员</UButton></div></td>
          </tr></tbody>
        </table>
      </div>
      <EmptyState v-else title="还没有工作区" :description="scopedOidc ? '请联系组织管理员获取工作区访问权限。' : '登记一个工作区，集中管理它的成员、模型与用量。'" icon="i-lucide-panels-top-left">
        <UButton v-if="canManage" icon="i-lucide-plus" @click="creating = true">登记工作区</UButton>
      </EmptyState>
    </ResourceState>
    <UModal v-if="canManage" v-model:open="creating" title="登记工作区" description="保存工作区信息。登记不会自动创建云端服务器。">
      <template #body><form class="space-y-5" @submit.prevent="createWorkspace">
        <UFormField label="工作区名称" required><UInput v-model="name" name="workspace-name" maxlength="80" required autofocus class="w-full" placeholder="例如：产品团队" /></UFormField>
        <UFormField label="工作区标识" description="以小写字母开头，使用字母、数字和连字符。" required><UInput v-model="slug" name="workspace-slug" pattern="[a-z][a-z0-9\-]{1,30}" minlength="2" maxlength="31" required class="w-full" placeholder="product-team" /></UFormField>
        <UAlert v-if="formError" color="error" variant="soft" :description="formError" />
        <div class="flex justify-end gap-2"><UButton color="neutral" variant="ghost" :disabled="saving" @click="creating = false">取消</UButton><UButton type="submit" :loading="saving">登记工作区</UButton></div>
      </form></template>
    </UModal>
  </ConsolePage>
</template>
