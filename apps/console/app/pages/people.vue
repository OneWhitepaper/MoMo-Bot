<script setup lang="ts">
import { portalLinkSearch, type PeopleDestination } from '@momo/platform-contracts'
import { peopleDestination, portalBase, portalLinkFromPath } from '~/utils/workspace-portal'

useSeoMeta({ title: '工作区成员 · MoMo bot' })
const route = useRoute()
const { selectOrganization, organizations } = usePlatform()
const endpoint = computed(() => {
  const link = portalLinkFromPath('people', route.fullPath)
  return link ? `${portalBase}/portal/people${portalLinkSearch(link)}` : null
})
const { state, data, refresh } = useWorkspacePortalResource<PeopleDestination>(endpoint, value => {
  const destination = peopleDestination(value)
  return !!destination && organizations.value.some(item => item.id === destination.organizationId)
})
watch(data, value => {
  const destination = peopleDestination(value)
  if (!destination) return
  selectOrganization(destination.organizationId)
  void navigateTo(destination.path, { replace: true })
})
</script>

<template>
  <ConsolePage title="工作区成员">
    <WorkspacePortalState :state="state" @refresh="refresh">
      <p role="status" class="text-sm text-muted">正在打开成员列表…</p>
    </WorkspacePortalState>
  </ConsolePage>
</template>
