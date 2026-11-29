<script setup lang="ts">
import type { BrandTemplateReceipt, BrandTemplateTarget } from '@momo/platform-contracts'
import { operatorBase, templateApplicationStatus } from '~/utils/operator-console'

const props = defineProps<{ receipt: BrandTemplateReceipt }>()
const endpoint = computed(() => props.receipt.workspaceId ? `${operatorBase}/workspaces/${props.receipt.workspaceId}/brand-template-target` : null)
const { view: data, pending, refresh } = useOperatorResource<BrandTemplateTarget>(endpoint)
const target = shallowRef<BrandTemplateTarget | null>(null)
const now = ref(Date.now())
const status = computed(() => templateApplicationStatus(props.receipt, target.value, now.value))
const labels = {
  applied: '运行环境已应用', pending: '已保存，等待运行环境应用', awaiting_runtime: '已保存，等待运行环境应用',
  stale: '已保存，运行环境的应用状态已过期', not_bound: '已保存，工作区当前未绑定运行环境',
  unavailable: '已保存，工作区运行环境当前不可用', unknown: '已保存，暂未确认运行环境状态',
  superseded: '已保存的设置已有更新版本', default: '已保存，运行环境仍在使用默认品牌',
  retained: '已保存，运行环境仍在使用上次品牌',
} as const
let timer: ReturnType<typeof setTimeout> | undefined
let stopAt = 0
function clearTimer() { if (timer) clearTimeout(timer); timer = undefined }
function schedule() {
  clearTimer()
  if (Date.now() < stopAt && ['unknown', 'pending', 'awaiting_runtime', 'stale'].includes(status.value)) {
    timer = setTimeout(check, 1_750)
  } else if (['applied', 'default', 'retained'].includes(status.value) && target.value?.sync.expiresAt) {
    const delay = Date.parse(target.value.sync.expiresAt) - Date.now()
    timer = setTimeout(() => { now.value = Date.now(); schedule() }, Math.min(Math.max(delay, 0) + 30, 60_000))
  }
}
async function check() {
  await refresh()
  if (!data.value) target.value = null
  now.value = Date.now()
  schedule()
}
function start() { stopAt = Date.now() + 23_000; if (!pending.value) void check() }
watch(data, value => { if (value) { target.value = value; now.value = Date.now(); schedule() } }, { flush: 'sync' })
onMounted(() => { stopAt = Date.now() + 23_000; schedule() })
onScopeDispose(() => { stopAt = 0; clearTimer() })
</script>

<template>
  <div role="status" aria-live="polite" class="space-y-3 rounded-lg border border-default bg-elevated/40 p-4">
    <p class="font-semibold text-highlighted">{{ labels[status] }}</p>
    <p class="break-words text-sm text-muted">{{ target ? `${target.workspace.organizationName} / ${target.workspace.name}` : `工作区 ${receipt.workspaceId}` }} · 模板 v{{ receipt.templateRevision }} · 工作区设置 v{{ receipt.settingsRevision }}</p>
    <UButton type="button" size="sm" color="neutral" variant="outline" :disabled="pending" @click="start">检查应用状态</UButton>
  </div>
</template>
