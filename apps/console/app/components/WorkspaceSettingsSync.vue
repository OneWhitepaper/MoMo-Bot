<script setup lang="ts">
import type { SettingsResponse } from '@momo/platform-contracts'
import { formatDate } from '~/utils/platform'
import { settingsSyncLabels, settingsSyncState } from '~/utils/workspace-settings'

const props = defineProps<{ view: SettingsResponse; pending: boolean; refresh: () => Promise<unknown> }>()
const now = ref<number | null>(null)
const sync = computed(() => props.view.sync)
const state = computed(() => now.value === null ? sync.value.state : settingsSyncState(sync.value, now.value))
const applied = computed(() => sync.value.installed)
const installedLabels = {
  branding: { default: '默认品牌', configured: '自定义品牌', retained: '保留上次品牌' },
  budget: { off: '没有启用上限', configured: '已启用上限', retained: '保留上次上限' },
  pricing: { unset: '未设置费率', configured: '已加载费率', retained: '保留上次费率' },
} as const
let timer: ReturnType<typeof setTimeout> | undefined
let mounted = false
let checking = false
function schedule() {
  clearTimeout(timer)
  if (!mounted || checking || props.pending || document.visibilityState !== 'visible') return
  const current = Date.now()
  now.value = current
  const expiry = sync.value.expiresAt ? Date.parse(sync.value.expiresAt) : NaN
  const sinceExpiry = expiry - current
  const updateAfter = state.value === 'pending' || state.value === 'awaiting_runtime' ? 1_500 : 10_000
  const wait = sinceExpiry > 0 ? Math.max(250, Math.min(updateAfter, sinceExpiry)) : updateAfter
  timer = setTimeout(async () => {
    now.value = Date.now()
    checking = true
    try { await props.refresh() }
    finally { checking = false; schedule() }
  }, wait)
}
onMounted(() => {
  mounted = true
  document.addEventListener('visibilitychange', schedule)
  schedule()
})
watch([sync, () => props.pending], schedule)
onBeforeUnmount(() => {
  mounted = false
  clearTimeout(timer)
  document.removeEventListener('visibilitychange', schedule)
})
</script>

<template>
  <section aria-labelledby="workspace-sync-title" class="rounded-lg border border-default p-4 sm:p-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 id="workspace-sync-title" class="text-base font-semibold text-highlighted">同步状态</h2>
      <UButton type="button" size="sm" color="neutral" variant="ghost" icon="i-lucide-refresh-cw" :disabled="pending" @click="refresh()">刷新状态</UButton>
    </div>
    <dl class="mt-3 grid gap-3 text-sm sm:grid-cols-2">
      <div v-if="view.desired" class="min-w-0">
        <dt class="text-muted">平台设置</dt>
        <dd class="mt-1 font-medium text-highlighted">{{ view.desired.updatedAt ? `已保存 · 版本 ${view.desired.revision}` : '尚未保存设置' }}</dd>
        <dd v-if="view.desired.updatedAt" class="mt-1 text-xs text-muted">{{ formatDate(view.desired.updatedAt) }}</dd>
      </div>
      <div class="min-w-0">
        <dt class="text-muted">运行环境</dt>
        <dd class="mt-1 font-medium text-highlighted" role="status">{{ settingsSyncLabels[state] }}</dd>
        <dd v-if="sync.appliedSettingsRevision !== null" class="mt-1 text-xs text-muted">上次确认版本 {{ sync.appliedSettingsRevision }} · {{ formatDate(sync.lastAppliedAt) }}</dd>
        <dd v-if="sync.lastSeenAt" class="mt-1 text-xs text-muted">最近联系 · {{ formatDate(sync.lastSeenAt) }}</dd>
      </div>
    </dl>
    <div v-if="applied" class="mt-4 flex flex-wrap gap-2 border-t border-default pt-4" aria-label="上次确认的配置">
      <UBadge color="neutral" variant="subtle">{{ installedLabels.branding[applied.branding] }}</UBadge>
      <UBadge color="neutral" variant="subtle">{{ installedLabels.budget[applied.budget] }}</UBadge>
      <UBadge color="neutral" variant="subtle">{{ installedLabels.pricing[applied.pricing] }}</UBadge>
    </div>
  </section>
</template>
