<script setup lang="ts">
import type { Overview } from '~/types/platform'
import { activityLabel, formatAmount, formatDate } from '~/utils/platform'
import { formatQuota } from '~/utils/billing'
useSeoMeta({ title: '概览 · MoMo bot' })
const { organization } = usePlatform()
const { data, pending, error, refresh } = await useOrganizationResource<Overview>('overview', id => `/api/platform/v1/overview?organizationId=${encodeURIComponent(id)}`)
const metrics = computed(() => data.value ? [
  { label: '工作区', value: data.value.counts.workspaces, icon: 'i-lucide-panels-top-left', to: '/workspaces' },
  { label: '组织成员', value: data.value.counts.members, icon: 'i-lucide-users', to: '/members' },
  { label: '我的设备', value: data.value.counts.devices, icon: 'i-lucide-monitor', to: '/devices' },
] : [])
</script>

<template>
  <ConsolePage title="概览" :description="organization ? organization.name : '欢迎使用 MoMo bot 控制台。'">
    <OrganizationRequired v-if="!organization" />
    <ResourceState v-else :pending="pending" :error="error" @retry="refresh">
      <template v-if="data">
        <div class="grid divide-y divide-default overflow-hidden rounded-lg border border-default sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          <NuxtLink v-for="metric in metrics" :key="metric.label" :to="metric.to" class="group px-6 py-6 transition-colors hover:bg-elevated">
            <div class="flex items-center justify-between text-muted"><span class="text-sm">{{ metric.label }}</span><UIcon :name="metric.icon" class="size-4" /></div>
            <div class="mt-3 flex items-end justify-between"><strong class="text-3xl font-semibold tabular-nums tracking-tight text-highlighted">{{ metric.value }}</strong><UIcon name="i-lucide-arrow-up-right" class="size-4 text-dimmed group-hover:text-primary" /></div>
          </NuxtLink>
        </div>
        <div class="grid gap-7 lg:grid-cols-[1.2fr_1fr]">
          <section class="rounded-lg border border-default p-6">
            <div class="flex items-center justify-between"><h2 class="text-base font-semibold text-highlighted">模型服务</h2><UButton to="/models" color="neutral" variant="link" trailing-icon="i-lucide-arrow-right" size="sm">查看</UButton></div>
            <template v-if="data.gateway.status === 'ready'">
              <p class="mt-6 text-sm text-muted">{{ data.gateway.nativeQuota?.remainingSource === 'persisted' ? '组织剩余额度（数据库快照）' : data.gateway.nativeQuota ? '组织剩余额度' : '可用余额' }}</p>
              <p class="mt-2 break-all text-3xl font-semibold tabular-nums text-highlighted">{{ data.gateway.nativeQuota ? `${formatQuota(data.gateway.nativeQuota.remaining)} quota` : data.gateway.balance ? formatAmount(data.gateway.balance.amount, data.gateway.balance.currency) : '暂不可读取' }}</p>
              <p v-if="data.gateway.nativeQuota" class="mt-2 text-xs text-muted">{{ data.gateway.nativeQuota.remainingSource === 'persisted' ? '数据可能延迟' : '额度可能包含进行中的扣款预留' }} · {{ formatQuota(data.gateway.nativeQuota.quotaPerUnit) }} quota / 计价单位</p>
              <p class="mt-5 text-sm text-muted">{{ data.gateway.models.length }} 个可用模型</p>
            </template>
            <div v-else class="flex gap-3 py-7">
              <UIcon name="i-lucide-unplug" class="mt-0.5 size-5 shrink-0 text-dimmed" />
              <div><p class="text-sm font-medium text-highlighted">模型服务尚未连接</p><p class="mt-2 text-sm leading-6 text-muted">接入模型服务后，这里会显示可用余额和授权模型。当前无法读取余额。</p></div>
            </div>
          </section>
          <section class="rounded-lg border border-default p-6">
            <h2 class="text-base font-semibold text-highlighted">最近活动</h2>
            <ul v-if="data.recentActivity.length" class="mt-4 divide-y divide-default">
              <li v-for="activity in data.recentActivity" :key="activity.id" class="py-3"><p class="text-sm">{{ activityLabel(activity.action) }}</p><p class="mt-1 text-xs text-muted">{{ formatDate(activity.createdAt) }}</p></li>
            </ul>
            <p v-else class="py-10 text-center text-sm text-muted">还没有活动记录。</p>
          </section>
        </div>
      </template>
    </ResourceState>
  </ConsolePage>
</template>
