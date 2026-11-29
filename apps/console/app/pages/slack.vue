<script setup lang="ts">
import { portalLinkSearch, type SlackManagementView } from '@momo/platform-contracts'
import { portalBase, portalLinkFromPath, workspaceSlackPath } from '~/utils/workspace-portal'

useSeoMeta({ title: 'Slack 管理 · MoMo bot' })
const route = useRoute()
const { selectOrganization, organizations } = usePlatform()
const link = computed(() => portalLinkFromPath('slack', route.fullPath))
const endpoint = computed(() => link.value ? `${portalBase}/portal/slack${portalLinkSearch(link.value)}` : null)
const { state, data, entry, refresh } = useWorkspacePortalResource<SlackManagementView>(endpoint, value => {
  const requested = link.value
  return requested?.page === 'slack' && requested.bot === value?.botId && !!workspaceSlackPath(value.workspace?.id, value.botId) &&
    organizations.value.some(item => item.id === value.workspace?.organizationId)
})
watch(data, value => {
  const path = workspaceSlackPath(value?.workspace?.id, value?.botId)
  if (!path || !value) return
  selectOrganization(value.workspace.organizationId)
  void navigateTo(path, { replace: true })
})
</script>

<template>
  <ConsolePage title="Slack 管理">
    <WorkspacePortalState :state="state" :entry="entry" @refresh="refresh">
      <p role="status" class="text-sm text-muted">正在打开 Slack 管理…</p>
    </WorkspacePortalState>
  </ConsolePage>
</template>
