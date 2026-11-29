<script setup lang="ts">
useSeoMeta({ title: '工作区用量 · MoMo bot' })
const route = useRoute()
const workspaceId = computed(() => typeof route.params.id === 'string' ? route.params.id : '')
const resource = useWorkspaceResource(workspaceId, computed(() => route.path))
const { read, view, pending } = resource
await resource.ready
if (import.meta.server && read.value.status === 'not_found') setResponseStatus(404)
</script>

<template>
  <ConsolePage title="工作区用量" :description="view?.canManage ? view.workspace.name : undefined">
    <template #actions><UButton to="/workspaces" type="button" color="neutral" variant="outline" icon="i-lucide-arrow-left">返回工作区</UButton></template>
    <WorkspaceUsageReport v-if="view?.canManage" :key="view.workspace.id" :workspace-id="view.workspace.id" />
    <EmptyState v-else-if="read.status === 'not_found' || read.status === 'forbidden' || view" title="工作区不存在或你没有查看用量的权限" icon="i-lucide-lock" description="请返回工作区列表，核对当前组织及管理员权限。" />
    <EmptyState v-else-if="read.status === 'unavailable'" title="暂时无法读取工作区" icon="i-lucide-circle-alert">
      <UButton color="neutral" variant="outline" :loading="pending" @click="resource.refresh()">重试</UButton>
    </EmptyState>
    <ResourceState v-else :pending="true" />
  </ConsolePage>
</template>
