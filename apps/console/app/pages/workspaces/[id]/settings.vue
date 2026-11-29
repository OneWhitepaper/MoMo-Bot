<script setup lang="ts">
useSeoMeta({ title: '工作区设置 · MoMo bot' })
const route = useRoute()
const { session } = usePlatform()
const id = computed(() => typeof route.params.id === 'string' ? route.params.id : '')
const path = computed(() => route.path)
const resource = useWorkspaceResource(id, path)
const { read, view, pending, saving } = resource
const draftKey = computed(() => JSON.stringify([session.value?.user.id, view.value?.workspace.organizationId, view.value?.workspace.id]))
await resource.ready
if (import.meta.server && read.value.status === 'not_found') setResponseStatus(404)
</script>

<template>
  <ConsolePage title="工作区设置" :description="view?.workspace.name">
    <template #actions><UButton to="/workspaces" type="button" color="neutral" variant="outline" icon="i-lucide-arrow-left">返回工作区</UButton></template>
    <div class="min-w-0 max-w-5xl space-y-6">
      <template v-if="view">
        <WorkspaceFleetProgress :key="`fleet:${draftKey}`" :workspace-id="view.workspace.id" :organization-id="view.workspace.organizationId" />
        <WorkspaceSettingsSync :key="`sync:${draftKey}`" :view="view" :pending="pending || saving" :refresh="resource.refresh" />
        <WorkspaceRuntimeSettings v-if="view.desired" :key="`form:${draftKey}`" :desired="view.desired" :editable="view.editableSections" :draft-key="draftKey" :pending="pending" :saving="saving" :save="resource.save" :refresh="resource.refresh" />
        <p v-else class="text-sm text-muted">你可以查看运行环境的同步状态。工作区设置由组织管理员维护。</p>
      </template>
      <EmptyState v-else-if="read.status === 'not_found' || read.status === 'forbidden'" title="工作区不存在或不可访问" icon="i-lucide-lock" description="请返回工作区列表，核对当前组织及访问权限。" />
      <EmptyState v-else-if="read.status === 'unavailable'" title="暂时无法加载工作区设置" icon="i-lucide-circle-alert">
        <UButton type="button" color="neutral" variant="outline" :loading="pending" @click="resource.refresh()">重试</UButton>
      </EmptyState>
      <ResourceState v-else :pending="true" />
    </div>
  </ConsolePage>
</template>
