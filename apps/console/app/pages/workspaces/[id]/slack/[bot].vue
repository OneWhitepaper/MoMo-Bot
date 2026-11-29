<script setup lang="ts">
import type { SlackManagementView } from '@momo/platform-contracts'
import { formatDate } from '~/utils/platform'
import { checkedSlackDestination, followPrivateLink, portalBase, slackLabels, workspaceSlackPath } from '~/utils/workspace-portal'

useSeoMeta({ title: 'Slack 管理 · MoMo bot' })
const route = useRoute()
const { organization, organizations, selectOrganization } = usePlatform()
const path = computed(() => route.fullPath === route.path ? workspaceSlackPath(route.params.id, route.params.bot) : null)
const endpoint = computed(() => path.value ? `${portalBase}${path.value}` : null)
let initialOrganization = true
const { state, data, entry, busy, actionError, refresh, act, replace } = useWorkspacePortalResource<SlackManagementView>(endpoint, value =>
  value?.workspace?.id === route.params.id && value.botId === route.params.bot && Object.hasOwn(slackLabels, value.state) &&
  (organization.value?.id === value.workspace.organizationId || initialOrganization && organizations.value.some(item => item.id === value.workspace.organizationId)))
watch(path, () => { initialOrganization = true }, { flush: 'sync' })
watch(data, value => {
  if (!value || !initialOrganization) return
  initialOrganization = false
  selectOrganization(value.workspace.organizationId)
})
function prepareSetup() { return act<SlackManagementView>('setup-request', replace) }
function continueToManagement() {
  const current = data.value
  if (!current) return
  return act<unknown>('continue', value => {
    const href = checkedSlackDestination(value, current.botId)
    if (!href) throw new Error('Invalid Slack management destination')
    followPrivateLink(href)
  })
}
</script>

<template>
  <ConsolePage title="Slack 管理" :description="data?.workspace.name">
    <template #actions><UButton to="/workspaces" color="neutral" variant="ghost" icon="i-lucide-arrow-left">工作区</UButton></template>
    <WorkspacePortalState :state="state" :entry="entry" @refresh="refresh">
      <UCard v-if="data">
        <dl class="space-y-4 text-sm">
          <div><dt class="text-muted">Bot 标识</dt><dd class="break-all font-medium text-highlighted">{{ data.botId }}</dd></div>
          <div><dt class="text-muted">管理状态</dt><dd class="font-medium text-highlighted">{{ slackLabels[data.state] }}</dd></div>
          <div v-if="data.recordedAt"><dt class="text-muted">记录时间</dt><dd>{{ formatDate(data.recordedAt) }}</dd></div>
        </dl>
        <p v-if="data.state === 'unconfigured'" class="mt-4 text-sm text-muted">此 Bot 暂无 Slack 管理入口。</p>
        <p v-else-if="data.state === 'setup_requested'" class="mt-4 text-sm text-muted">平台运营人员处理后会在这里显示管理入口。</p>
        <p v-else class="mt-4 text-sm text-muted">连接状态由运营人员记录。在管理页面可以查看实际状态。</p>
        <UAlert v-if="actionError" class="mt-4" color="error" variant="soft" :description="actionError" />
        <div class="mt-4 flex flex-wrap gap-2">
          <UButton v-if="data.canRequestSetup" :disabled="busy" @click="prepareSetup">申请配置</UButton>
          <UButton v-if="data.canContinue" icon="i-lucide-external-link" :disabled="busy" @click="continueToManagement">打开 Slack 管理</UButton>
          <UButton color="neutral" variant="ghost" :disabled="busy" @click="refresh">刷新状态</UButton>
        </div>
      </UCard>
    </WorkspacePortalState>
  </ConsolePage>
</template>
