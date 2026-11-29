<script setup lang="ts">
import type { FleetJobSummary } from '@momo/platform-contracts'
import { operatorBase, operatorUuid } from '~/utils/operator-console'
import { fleetActionLabels, fleetJobPresentation } from '~/utils/operator-fleet'
import { errorStatus, formatDate } from '~/utils/platform'

useSeoMeta({ title: '主机任务详情 · MoMo bot' })
const route = useRoute()
const id = computed(() => operatorUuid(route.params.id) ? route.params.id : null)
const endpoint = computed(() => id.value ? `${operatorBase}/fleet/jobs/${id.value}` : null)
const { view, pending, error, authorized, refresh } = useOperatorResource<{ job: FleetJobSummary }>(endpoint)
const job = computed(() => view.value?.job.id === id.value ? view.value?.job : null)
const missing = computed(() => !id.value || errorStatus(error.value) === 404)
const progress = computed(() => job.value ? fleetJobPresentation(job.value) : null)
</script>

<template>
  <ConsolePage title="主机任务详情">
    <template #actions>
      <UButton to="/operations/fleet" color="neutral" variant="ghost" icon="i-lucide-arrow-left">返回任务查询</UButton>
    </template>
    <p v-if="!authorized" role="status" class="text-sm text-muted">运营权限不可用，请重新登录或联系平台管理员。</p>
    <template v-else>
      <div v-if="id" class="flex justify-end">
        <UButton type="button" color="neutral" variant="outline" :loading="pending" icon="i-lucide-refresh-cw" @click="refresh">刷新任务</UButton>
      </div>
      <ResourceState :pending="pending" :error="missing ? null : error" @retry="refresh">
        <EmptyState v-if="missing" title="任务不存在" description="请核对任务 ID 后再查询。" />
        <div v-else-if="job && progress" class="space-y-6">
          <section class="min-w-0 space-y-4 rounded-lg border border-default p-4" aria-label="任务状态">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h2 class="font-semibold text-highlighted">{{ fleetActionLabels[job.action] }}</h2>
              <UBadge :color="job.status === 'failed' ? 'error' : job.status === 'succeeded' ? 'success' : job.status === 'recovering' ? 'warning' : 'neutral'" variant="subtle" role="status">{{ progress.status }}</UBadge>
            </div>
            <p v-if="progress.detail" class="text-sm text-muted">{{ progress.detail }}</p>
            <UAlert v-if="progress.error" color="warning" variant="soft" title="任务提示" :description="progress.error" />
            <dl class="grid min-w-0 gap-4 text-sm sm:grid-cols-2">
              <div><dt class="text-muted">任务 ID</dt><dd class="break-all font-mono text-xs text-highlighted">{{ job.id }}</dd></div>
              <div><dt class="text-muted">主机 ID</dt><dd class="break-all font-mono text-xs text-highlighted">{{ job.hostId }}</dd></div>
              <div><dt class="text-muted">登记时间</dt><dd><time :datetime="job.createdAt">{{ formatDate(job.createdAt) }}</time></dd></div>
              <div><dt class="text-muted">更新时间</dt><dd><time :datetime="job.updatedAt">{{ formatDate(job.updatedAt) }}</time></dd></div>
              <div><dt class="text-muted">最近记录的阶段</dt><dd>{{ progress.phase }}</dd></div>
              <div v-if="job.currentWorkspaceId"><dt class="text-muted">最近报告的工作区</dt><dd class="break-all font-mono text-xs">{{ job.currentWorkspaceId }}</dd></div>
            </dl>
          </section>
          <OperatorFleetRecovery :key="job.id" :job="job" />
          <section class="min-w-0 space-y-3" aria-labelledby="fleet-job-targets">
            <h2 id="fleet-job-targets" class="font-semibold text-highlighted">目标工作区</h2>
            <ol class="divide-y divide-default rounded-lg border border-default">
              <li v-for="workspaceId in job.workspaceIds" :key="workspaceId" class="break-all px-4 py-3 font-mono text-xs text-muted">{{ workspaceId }}</li>
            </ol>
          </section>
        </div>
      </ResourceState>
    </template>
  </ConsolePage>
</template>
