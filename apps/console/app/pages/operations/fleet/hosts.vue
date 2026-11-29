<script setup lang="ts">
import type { FleetHostSummary, OperatorPage } from '@momo/platform-contracts'
import { operatorBase } from '~/utils/operator-console'
import { formatDate } from '~/utils/platform'

useSeoMeta({ title: '主机列表 · MoMo bot' })
const { session } = usePlatform()
const history = shallowRef<{ operatorId: string; cursors: string[] } | null>(null)
const cursors = computed(() => history.value && history.value.operatorId === session.value?.user.id ? history.value.cursors : [])
const endpoint = computed(() => {
  const cursor = cursors.value.at(-1)
  return `${operatorBase}/fleet/hosts${cursor ? `?${new URLSearchParams({ cursor })}` : ''}`
})
const { view, pending, error, authorized, actorId, refresh } = useOperatorResource<OperatorPage<FleetHostSummary>>(endpoint)
const loading = computed(() => pending.value || (!view.value && !error.value))
watch(actorId, () => { history.value = null }, { flush: 'sync' })

function next() {
  const cursor = view.value?.nextCursor
  if (actorId.value && cursor) history.value = { operatorId: actorId.value, cursors: [...cursors.value, cursor] }
}

function previous() {
  if (actorId.value && cursors.value.length) history.value = { operatorId: actorId.value, cursors: cursors.value.slice(0, -1) }
}
</script>

<template>
  <ConsolePage title="主机列表" description="查看已登记的主机及其工作区分配。最后观测时间为历史记录。">
    <template v-if="authorized" #actions>
      <div class="flex flex-wrap items-center gap-2">
        <UButton to="/operations/fleet" color="neutral" variant="ghost" icon="i-lucide-arrow-left">返回任务查询</UButton>
        <UButton type="button" color="neutral" variant="outline" icon="i-lucide-refresh-cw" :loading="loading" @click="refresh">刷新主机</UButton>
      </div>
    </template>
    <UAlert v-if="!authorized" color="error" title="运营权限不可用" description="请重新登录或联系平台管理员。" />
    <template v-else>
      <nav class="flex flex-wrap items-center gap-3" aria-label="主机分页">
        <UButton type="button" color="neutral" variant="outline" :disabled="!cursors.length" @click="previous">上一页</UButton>
        <span role="status" class="text-sm text-muted">第 {{ cursors.length + 1 }} 页</span>
        <UButton type="button" color="neutral" variant="outline" :disabled="!view?.nextCursor" @click="next">下一页</UButton>
      </nav>
      <ResourceState :pending="loading" :error="error" @retry="refresh">
        <div v-if="view?.items.length" role="region" aria-label="主机列表" tabindex="0" class="console-table-wrap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          <table class="console-table">
            <caption class="sr-only">已登记的主机</caption>
            <thead>
              <tr>
                <th scope="col">主机</th>
                <th scope="col">状态</th>
                <th scope="col">架构</th>
                <th scope="col">最后观测时间</th>
                <th scope="col">已分配工作区</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="host in view.items" :key="host.id">
                <td class="min-w-48">
                  <p dir="auto" class="max-w-40 whitespace-normal [overflow-wrap:anywhere] font-medium text-highlighted sm:max-w-72">{{ host.name }}</p>
                  <p class="mt-1 max-w-40 whitespace-normal [overflow-wrap:anywhere] font-mono text-xs text-muted sm:max-w-none">{{ host.id }}</p>
                </td>
                <td><UBadge :color="host.status === 'revoked' ? 'warning' : 'neutral'" variant="subtle">{{ host.status === 'revoked' ? '已撤销' : '不可用' }}</UBadge></td>
                <td>{{ host.architecture }}</td>
                <td class="text-muted">
                  <time v-if="host.lastSeenAt" :datetime="host.lastSeenAt">{{ formatDate(host.lastSeenAt) }}</time>
                  <span v-else>尚无记录</span>
                </td>
                <td class="tabular-nums">{{ host.assignedWorkspaceCount }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <EmptyState v-else title="尚无已登记的主机" icon="i-lucide-server" />
      </ResourceState>
    </template>
  </ConsolePage>
</template>
