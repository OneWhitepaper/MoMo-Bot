<script setup lang="ts">
import type { FleetWorkspaceOperation } from '@momo/platform-contracts'
import { fleetActionLabels, fleetWorkspaceOperation, fleetWorkspaceOperationPresentation } from '~/utils/operator-fleet'
import { errorStatus, formatDate } from '~/utils/platform'

const props = defineProps<{ workspaceId: string; organizationId: string }>()
const { organization, scopedOidc, session, request } = usePlatform()
const actor = computed(() => session.value?.user.id)
const workspace = computed(() => !scopedOidc.value && organization.value?.id === props.organizationId ? props.workspaceId : null)
const operation = shallowRef<FleetWorkspaceOperation | null>(null)
const status = ref<'loading' | 'ready' | 'inaccessible' | 'unavailable'>('loading')
const progress = computed(() => operation.value ? fleetWorkspaceOperationPresentation(operation.value) : null)
let controller: AbortController | undefined
let mounted = false

function clear() {
  controller?.abort()
  controller = undefined
  operation.value = null
  status.value = 'loading'
}

async function refresh() {
  clear()
  const workspaceId = workspace.value
  if (!mounted || !workspaceId || !actor.value) return
  const active = controller = new AbortController()
  try {
    const body = await request<unknown>(`/api/platform/v1/workspaces/${encodeURIComponent(workspaceId)}/operation`, {
      credentials: 'same-origin', retry: 0, signal: AbortSignal.any([active.signal, AbortSignal.timeout(10_000)]),
    })
    if (active.signal.aborted) return
    const value = fleetWorkspaceOperation(body)
    if (value === undefined) { status.value = 'unavailable'; return }
    operation.value = value
    status.value = 'ready'
  } catch (error) {
    if (!active.signal.aborted) status.value = [401, 403, 404].includes(errorStatus(error) ?? 0) ? 'inaccessible' : 'unavailable'
  }
}

watch([actor, workspace], refresh, { flush: 'sync' })
onMounted(() => { mounted = true; void refresh() })
onScopeDispose(() => { mounted = false; clear() })
</script>

<template>
  <section aria-labelledby="workspace-fleet-progress-title" class="space-y-3 rounded-lg border border-default p-4 sm:p-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 id="workspace-fleet-progress-title" class="text-base font-semibold text-highlighted">工作区操作进度</h2>
      <UButton v-if="status !== 'inaccessible'" type="button" size="sm" color="neutral" variant="ghost" icon="i-lucide-refresh-cw" :disabled="status === 'loading'" @click="refresh">刷新进度</UButton>
    </div>
    <p v-if="status === 'loading'" role="status" class="text-sm text-muted">正在加载操作进度…</p>
    <p v-else-if="status === 'inaccessible'" role="status" class="text-sm text-muted">工作区的操作进度不可访问。</p>
    <p v-else-if="status === 'unavailable'" role="status" class="text-sm text-muted">暂时无法加载操作进度，请刷新重试。</p>
    <template v-else-if="operation && progress">
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-sm font-medium text-highlighted">{{ fleetActionLabels[operation.action] }}</span>
        <UBadge :color="operation.status === 'failed' ? 'error' : operation.status === 'recovering' ? 'warning' : operation.status === 'succeeded' ? 'success' : 'neutral'" variant="subtle" role="status">{{ progress.status }}</UBadge>
      </div>
      <p v-if="progress.detail" class="text-sm text-muted">{{ progress.detail }}</p>
      <p v-if="progress.error" class="text-sm text-muted">{{ progress.error }}</p>
      <dl class="grid gap-3 text-sm sm:grid-cols-2">
        <div v-if="progress.phase"><dt class="text-muted">最近记录的阶段</dt><dd class="mt-1 text-highlighted">{{ progress.phase }}</dd></div>
        <div><dt class="text-muted">更新时间</dt><dd class="mt-1 text-highlighted"><time :datetime="operation.updatedAt">{{ formatDate(operation.updatedAt) }}</time></dd></div>
      </dl>
    </template>
    <p v-else role="status" class="text-sm text-muted">还没有操作记录。</p>
  </section>
</template>
