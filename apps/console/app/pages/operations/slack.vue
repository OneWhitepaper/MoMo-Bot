<script setup lang="ts">
import { slackRecordedStates, type SlackManagementState, type SlackOperation, type SlackOperationReceipt, type SlackOperatorPage, type SlackOperatorRecord } from '@momo/platform-contracts'
import { errorStatus, formatDate, platformError } from '~/utils/platform'
import { slackLabels, slackOperationsPath } from '~/utils/workspace-portal'

useSeoMeta({ title: 'Slack 管理 · MoMo bot' })
const { request, invalidateOperatorSession } = usePlatform()
const filter = ref<'setup_requested' | 'all'>('setup_requested')
const after = ref<string | null>(null)
const endpoint = computed(() => {
  const query = new URLSearchParams()
  if (filter.value !== 'all') query.set('state', filter.value)
  if (after.value) query.set('after', after.value)
  return `${slackOperationsPath}${query.size ? `?${query}` : ''}`
})
const { view, denied, pending, error, actorId, refresh } = useOperatorResource<SlackOperatorPage>(endpoint)
const selected = shallowRef<SlackOperatorRecord | null>(null)
const dialogOpen = computed({ get: () => selected.value !== null, set: value => { if (!value) close() } })
const state = ref<SlackOperation['state']>('configured')
const targetId = ref('')
const busy = ref(false)
const issue = ref('')
const toast = useToast()
const intent = shallowRef<SlackOperation | null>(null)
let active: AbortController | undefined
const labels = [...slackRecordedStates, 'unconfigured'].map(value => ({ value, label: slackLabels[value as SlackManagementState] }))
const targets = computed(() => view.value?.targetIds ?? [])
const canSubmit = computed(() => !!selected.value && !busy.value && (intent.value || state.value === 'unconfigured' || targets.value.includes(targetId.value)))
const locked = computed(() => busy.value || !!intent.value && !!issue.value)
watch(filter, () => { after.value = null }, { flush: 'sync' })
watch(actorId, value => { if (!value) clear() }, { flush: 'sync' })
onScopeDispose(clear)

function select(record: SlackOperatorRecord) {
  clear()
  selected.value = record
  state.value = record.state === 'setup_requested' ? 'configured' : record.state
  targetId.value = record.targetId ?? targets.value[0] ?? ''
}
function clear() {
  active?.abort()
  active = undefined
  intent.value = null
  issue.value = ''
  busy.value = false
  selected.value = null
}
function close() { if (!busy.value) clear() }
async function submit() {
  const record = selected.value, actor = actorId.value
  if (!record || !actor || !canSubmit.value) return
  const base = { expectedRevision: record.revision, requestId: crypto.randomUUID() }
  const input = intent.value ?? (state.value === 'unconfigured' ? { ...base, state: 'unconfigured' as const } : { ...base, state: state.value, targetId: targetId.value })
  intent.value = input
  const controller = active = new AbortController()
  issue.value = ''
  busy.value = true
  try {
    const result = await request<SlackOperationReceipt>(`${slackOperationsPath}/${record.workspace.id}/${record.botId}`, { method: 'PUT', body: input,
      credentials: 'same-origin', retry: 0, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]) })
    if (controller.signal.aborted || actorId.value !== actor) return
    const updated = result?.record
    if (result?.requestId !== input.requestId || updated?.id !== record.id || updated.botId !== record.botId ||
        updated.workspace?.id !== record.workspace.id || updated.workspace?.organizationId !== record.workspace.organizationId ||
        updated.state !== input.state || updated.targetId !== ('targetId' in input ? input.targetId : null) ||
        ![record.revision, record.revision + 1].includes(updated.revision)) throw new Error('Invalid Slack operation receipt')
    clear()
    toast.add({ title: 'Slack 管理状态已保存', color: 'success' })
    await refresh()
  } catch (reason) {
    if (controller.signal.aborted || actorId.value !== actor) return
    const status = errorStatus(reason)
    if (status === 401 || status === 403) { invalidateOperatorSession(actor, status); clear(); return }
    if (status === 400) { intent.value = null; issue.value = platformError(reason); return }
    if (status === 404 || status === 409) {
      clear()
      toast.add({ title: '记录已更新或已不可用', description: '请在刷新后的列表中重新选择申请。', color: 'warning' })
      await refresh()
      return
    }
    issue.value = '暂未确认保存结果。请用同一请求重试。'
  } finally { if (active === controller) busy.value = false }
}
</script>

<template>
  <ConsolePage title="Slack 管理" description="处理工作区管理员发起的申请，选择已获准的管理入口并记录处理结果。">
    <template #actions>
      <UButton color="neutral" variant="outline" icon="i-lucide-refresh-cw" :disabled="pending || busy" @click="refresh">刷新</UButton>
    </template>
    <UAlert v-if="denied" color="warning" variant="soft" title="需要平台运营权限" />
    <template v-else>
      <UFormField label="显示记录" class="max-w-60">
        <USelect v-model="filter" :items="[{ value: 'setup_requested', label: '待处理申请' }, { value: 'all', label: '全部当前记录' }]" class="w-full" />
      </UFormField>
      <ResourceState :pending="pending" :error="error" @retry="refresh">
        <div v-if="view?.items.length" class="console-table-wrap">
          <table class="console-table">
            <thead><tr><th scope="col">工作区</th><th scope="col">Bot</th><th scope="col">状态</th><th scope="col">记录时间</th><th scope="col">操作</th></tr></thead>
            <tbody><tr v-for="record in view.items" :key="record.id">
              <td class="font-medium text-highlighted">{{ record.workspace.name }}</td><td class="break-all">{{ record.botId }}</td>
              <td>{{ slackLabels[record.state] }}</td><td>{{ formatDate(record.recordedAt) }}</td>
              <td><UButton color="neutral" variant="outline" size="sm" :aria-label="`处理 ${record.workspace.name} 的 ${record.botId}`" @click="select(record)">处理</UButton></td>
            </tr></tbody>
          </table>
        </div>
        <EmptyState v-else title="没有符合条件的 Slack 记录" icon="i-lucide-messages-square" />
        <div v-if="after || view?.nextAfter" class="flex flex-wrap gap-2">
          <UButton v-if="after" color="neutral" variant="outline" @click="after = null">回到第一页</UButton>
          <UButton v-if="view?.nextAfter" color="neutral" variant="outline" @click="after = view.nextAfter">下一页</UButton>
        </div>
      </ResourceState>
    </template>
    <UModal v-model:open="dialogOpen" :dismissible="!busy" title="记录 Slack 管理状态" :description="selected ? `${selected.workspace.name} · ${selected.botId}` : '选择管理入口和状态'">
      <template #body>
        <form class="space-y-4" @submit.prevent="submit">
          <UFormField label="状态"><USelect v-model="state" :items="labels" :disabled="locked" class="w-full" /></UFormField>
          <UFormField v-if="state !== 'unconfigured'" label="获准的管理入口" required>
            <USelect v-model="targetId" :items="targets" :disabled="locked || !targets.length" class="w-full" />
            <p v-if="!targets.length" class="mt-2 text-sm text-muted">平台目前没有获准的管理入口。</p>
          </UFormField>
          <p class="text-sm text-muted">这里保存的是运营记录。实际连接状态由管理页面显示。</p>
          <UAlert v-if="issue" color="warning" variant="soft" :description="issue" />
          <div class="flex justify-end gap-2">
            <UButton color="neutral" variant="ghost" :disabled="busy" @click="close">取消</UButton>
            <UButton type="submit" :loading="busy" :disabled="!canSubmit">{{ locked && !busy ? '重试同一请求' : '保存记录' }}</UButton>
          </div>
        </form>
      </template>
    </UModal>
  </ConsolePage>
</template>
