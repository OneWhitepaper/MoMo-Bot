<script setup lang="ts">
import type { WorkspaceMembersView } from '@momo/platform-contracts'
import { roleLabels } from '~/utils/platform'
import { portalBase, workspaceMemberPath } from '~/utils/workspace-portal'

useSeoMeta({ title: '工作区成员 · MoMo bot' })
const route = useRoute()
const { organization, organizations, selectOrganization, canManage } = usePlatform()
const after = ref<string | null>(null)
const path = computed(() => route.fullPath === route.path ? workspaceMemberPath(route.params.id) : null)
const endpoint = computed(() => path.value ? `${portalBase}${path.value}${after.value ? `?${new URLSearchParams({ after: after.value })}` : ''}` : null)
let initialOrganization = true
const { state, data, refresh } = useWorkspacePortalResource<WorkspaceMembersView>(endpoint, value =>
  value?.workspace?.id === route.params.id && (organization.value?.id === value.workspace.organizationId ||
    initialOrganization && organizations.value.some(item => item.id === value.workspace.organizationId)))
watch(path, () => { after.value = null; initialOrganization = true }, { flush: 'sync' })
watch(data, value => {
  if (!value || !initialOrganization) return
  initialOrganization = false
  selectOrganization(value.workspace.organizationId)
})
</script>

<template>
  <ConsolePage title="工作区成员" :description="data?.workspace.name">
    <template #actions><UButton to="/workspaces" color="neutral" variant="ghost" icon="i-lucide-arrow-left">工作区</UButton></template>
    <WorkspacePortalState :state="state" @refresh="refresh">
      <template v-if="data">
        <WorkspaceMemberManager v-if="canManage" :view="data" @changed="refresh" />
        <div v-else-if="data.members.length" class="console-table-wrap">
          <table class="console-table">
            <thead><tr><th scope="col">成员</th><th scope="col">邮箱</th><th scope="col">角色</th></tr></thead>
            <tbody><tr v-for="member in data.members" :key="member.userId">
              <td class="font-medium text-highlighted">{{ member.name }}</td><td>{{ member.email }}</td><td>{{ roleLabels[member.role] }}</td>
            </tr></tbody>
          </table>
        </div>
        <EmptyState v-else title="没有可显示的成员" icon="i-lucide-users" />
        <div v-if="after || data.nextAfter" class="flex flex-wrap gap-2">
          <UButton v-if="after" color="neutral" variant="outline" @click="after = null">回到第一页</UButton>
          <UButton v-if="data.nextAfter" color="neutral" variant="outline" @click="after = data.nextAfter">下一页</UButton>
        </div>
      </template>
    </WorkspacePortalState>
  </ConsolePage>
</template>
