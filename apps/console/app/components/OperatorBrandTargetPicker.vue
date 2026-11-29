<script setup lang="ts">
import type { BrandTemplateTarget, OperatorOrganization, OperatorPage, SoftwareWorkspacesResponse } from '@momo/platform-contracts'
import { operatorBase, operatorPagePath, operatorUuid } from '~/utils/operator-console'
import { workspaceLabels } from '~/utils/platform'
import { softwareOperatorBase } from '~/utils/software-plans'

const props = defineProps<{ suggestedOrganizationId?: string; suggestedWorkspaceId?: string; disabled: boolean }>()
const emit = defineEmits<{ selected: [target: BrandTemplateTarget | null] }>()
const query = ref(props.suggestedOrganizationId ?? '')
const filter = ref(props.suggestedOrganizationId ?? '')
const issue = ref('')
const orgCursors = ref<string[]>([''])
const workspaceCursors = ref<string[]>([''])
const organization = shallowRef<OperatorOrganization | null>(null)
const workspaceId = ref<string | null>(null)
const organizations = useOperatorResource<OperatorPage<OperatorOrganization>>(computed(() => organization.value ? null : operatorPagePath(`${operatorBase}/organizations`, { q: filter.value, cursor: orgCursors.value.at(-1) })))
const workspaces = useOperatorResource<SoftwareWorkspacesResponse>(computed(() => organization.value ? operatorPagePath(`${softwareOperatorBase}/workspaces`, { organizationId: organization.value.id, after: workspaceCursors.value.at(-1) }) : null))
const target = useOperatorResource<BrandTemplateTarget>(computed(() => workspaceId.value ? `${operatorBase}/workspaces/${workspaceId.value}/brand-template-target` : null))
const confirmed = computed(() => target.view.value?.workspace.id === workspaceId.value && target.view.value.workspace.organizationId === organization.value?.id ? target.view.value : null)
watch(confirmed, value => emit('selected', value), { flush: 'sync' })

function search() {
  if (props.disabled) return
  const value = query.value.trim()
  issue.value = value && (value.length < 2 || value.length > 100 || /[\p{Cc}\p{Cf}]/u.test(value)) ? '请输入 2 至 100 个字符。' : ''
  if (issue.value) return
  const same = orgCursors.value.length === 1 && filter.value === value
  orgCursors.value = ['']
  filter.value = value
  if (same) void organizations.refresh()
}
function chooseOrg(item: OperatorOrganization | null) {
  if (props.disabled) return
  workspaceId.value = null
  workspaceCursors.value = ['']
  organization.value = item
}
function chooseWorkspace(item: SoftwareWorkspacesResponse['items'][number]) {
  if (props.disabled || item.organizationId !== organization.value?.id || !operatorUuid(item.id)) return
  workspaceId.value = item.id
}
function turnWorkspace(next?: string) {
  if (props.disabled) return
  workspaceId.value = null
  if (next) workspaceCursors.value = [...workspaceCursors.value, next]
  else workspaceCursors.value = workspaceCursors.value.slice(0, -1)
}
defineExpose({ refresh: target.refresh })
</script>

<template>
  <div class="min-w-0 space-y-4">
    <div v-if="!organization" class="space-y-3">
      <form class="flex flex-wrap items-end gap-2" @submit.prevent="search">
        <UFormField label="组织名称或标识" :error="issue" class="min-w-0 flex-1">
          <UInput v-model="query" type="search" maxlength="100" class="w-full" :disabled="disabled" />
        </UFormField>
        <UButton type="submit" color="neutral" variant="outline" icon="i-lucide-search" :disabled="disabled">查找组织</UButton>
      </form>
      <ResourceState :pending="organizations.pending.value" :error="organizations.error.value" @retry="organizations.refresh">
        <EmptyState v-if="organizations.view.value && !organizations.view.value.items.length" title="没有匹配的组织" />
        <ul v-else class="divide-y divide-default">
          <li v-for="item in organizations.view.value?.items" :key="item.id" class="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2.5">
            <div class="min-w-0"><p class="break-words font-medium text-highlighted">{{ item.name }}</p><p class="break-all font-mono text-xs text-muted">{{ item.id }}</p></div>
            <UButton type="button" color="neutral" variant="outline" size="sm" :disabled="disabled" :aria-label="`选择组织 ${item.name}`" @click="chooseOrg(item)">选择组织</UButton>
          </li>
        </ul>
        <div class="flex flex-wrap gap-2">
          <UButton v-if="orgCursors.length > 1" type="button" color="neutral" variant="outline" size="sm" :disabled="disabled" @click="orgCursors = orgCursors.slice(0, -1)">上一批组织</UButton>
          <UButton v-if="organizations.view.value?.nextCursor" type="button" color="neutral" variant="outline" size="sm" :disabled="disabled" @click="orgCursors = [...orgCursors, organizations.view.value.nextCursor]">下一批组织</UButton>
        </div>
      </ResourceState>
    </div>
    <div v-else class="space-y-3">
      <div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div class="min-w-0"><p class="text-xs text-muted">当前应用目标组织</p><p class="break-words font-semibold text-highlighted">{{ organization.name }}</p></div>
        <UButton type="button" color="neutral" variant="outline" size="sm" :disabled="disabled" @click="chooseOrg(null)">更换组织</UButton>
      </div>
      <ResourceState :pending="workspaces.pending.value" :error="workspaces.error.value" @retry="workspaces.refresh">
        <EmptyState v-if="workspaces.view.value && !workspaces.view.value.items.length" title="该组织没有可选工作区" />
        <ul v-else class="divide-y divide-default">
          <li v-for="item in workspaces.view.value?.items" :key="item.id" class="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2.5">
            <div class="min-w-0"><p class="break-words font-medium text-highlighted">{{ item.name }} <UBadge v-if="props.suggestedWorkspaceId === item.id" color="neutral" variant="soft" size="xs">记录中的工作区</UBadge></p><p class="break-all font-mono text-xs text-muted">{{ item.id }} · {{ workspaceLabels[item.status] }}</p></div>
            <UButton type="button" color="neutral" :variant="item.id === workspaceId ? 'solid' : 'outline'" size="sm" :aria-pressed="item.id === workspaceId" :disabled="disabled" :aria-label="`选择工作区 ${item.name}`" @click="chooseWorkspace(item)">选择工作区</UButton>
          </li>
        </ul>
        <div class="flex flex-wrap gap-2">
          <UButton v-if="workspaceCursors.length > 1" type="button" color="neutral" variant="outline" size="sm" :disabled="disabled" @click="turnWorkspace()">上一批工作区</UButton>
          <UButton v-if="workspaces.view.value?.nextCursor" type="button" color="neutral" variant="outline" size="sm" :disabled="disabled" @click="turnWorkspace(workspaces.view.value.nextCursor ?? undefined)">下一批工作区</UButton>
        </div>
      </ResourceState>
    </div>
    <ResourceState v-if="workspaceId" :pending="target.pending.value" :error="target.error.value" @retry="target.refresh">
      <div v-if="confirmed" class="space-y-2 rounded-lg border border-default bg-elevated/40 p-3" aria-label="已核对的工作区">
        <p class="break-words font-semibold text-highlighted">{{ confirmed.workspace.organizationName }} / {{ confirmed.workspace.name }}</p>
        <p class="text-sm text-muted">工作区设置 v{{ confirmed.settingsRevision }} · {{ workspaceLabels[confirmed.workspace.status] }}</p>
        <p v-if="!confirmed.brandingAllowed" class="text-sm text-muted">该工作区没有品牌配置权益。</p>
        <p v-else-if="confirmed.workspace.status !== 'running' || confirmed.sync.state === 'not_bound'" class="text-sm text-muted">工作区运行环境尚未就绪。</p>
      </div>
    </ResourceState>
  </div>
</template>
