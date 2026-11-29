<script setup lang="ts">
import type { OrganizationSoftwareEntitlementsResponse, OrganizationSoftwareGrantHistoryResponse } from '@momo/platform-contracts'
import { formatDate, workspaceLabels } from '~/utils/platform'
import { softwareFeatureLabels, softwareGrantLabels } from '~/utils/software-plans'

const props = defineProps<{ organizationId: string }>()
const { session, scopedOidc } = usePlatform()
const scope = computed(() => session.value && !scopedOidc.value ? `${session.value.user.id}:${props.organizationId}` : null)
const endpoint = computed(() => `/api/platform/v1/organizations/${props.organizationId}/software-entitlements`)
const after = ref<string | null>(null)
const historyAfter = ref<string | null>(null)
const selectedWorkspace = ref<string | null>(null)
const historyPath = computed(() => selectedWorkspace.value ? `${endpoint.value}/workspaces/${selectedWorkspace.value}/grants` : null)
const { view, pending, error, refresh } = useSoftwarePage<OrganizationSoftwareEntitlementsResponse>(scope, endpoint, after)
const { view: history, pending: historyPending, error: historyError, refresh: refreshHistory } = useSoftwarePage<OrganizationSoftwareGrantHistoryResponse>(scope, historyPath, historyAfter)
const now = ref(0)
let ticker: ReturnType<typeof setInterval> | undefined
onMounted(() => { now.value = Date.now(); ticker = setInterval(() => { now.value = Date.now() }, 10_000) })
onScopeDispose(() => { if (ticker) clearInterval(ticker) })
function selectHistory(id: string | null) { historyAfter.value = null; selectedWorkspace.value = selectedWorkspace.value === id ? null : id }
function page(cursor: string | null) { selectHistory(null); after.value = cursor }
const isCurrent = (expiration: string) => Date.parse(expiration) > now.value
</script>

<template>
  <section class="max-w-4xl space-y-4" aria-labelledby="organization-software-title">
    <div class="space-y-1">
      <h2 id="organization-software-title" class="text-base font-semibold text-highlighted">组织软件权益</h2>
      <p class="text-sm text-muted">权益由平台运营发放。模型余额和扣费请在账单中查看。</p>
    </div>
    <ResourceState :pending="pending" :error="error" @retry="refresh()">
      <template v-if="view">
        <p class="text-sm text-muted">当前成员：<span class="font-medium text-highlighted">{{ view.memberCount }}</span></p>
        <EmptyState v-if="!view.items.length" title="没有可查看的工作区" description="你获得工作区访问权后，可以在这里查看相应权益。" />
        <ul v-else class="divide-y divide-default rounded-lg border border-default px-4">
          <li v-for="row in view.items" :key="row.workspace.id" class="space-y-3 py-4">
            <div class="flex flex-wrap items-start justify-between gap-2">
              <div class="min-w-0 space-y-1">
                <h3 class="break-words text-sm font-medium text-highlighted">{{ row.workspace.name }}</h3>
                <p class="text-xs text-muted">{{ workspaceLabels[row.workspace.status] }}</p>
              </div>
              <UButton color="neutral" variant="outline" size="sm" :aria-expanded="selectedWorkspace === row.workspace.id" @click="selectHistory(row.workspace.id)">
                {{ selectedWorkspace === row.workspace.id ? '收起授权记录' : '查看授权记录' }}
              </UButton>
            </div>
            <div v-if="row.latestGrant" class="flex flex-wrap items-center gap-2 text-sm">
              <span class="break-all">{{ row.latestGrant.plan.label }} · v{{ row.latestGrant.plan.revision }}</span>
              <UBadge :color="row.currentGrant && isCurrent(row.currentGrant.expiresAt) ? 'success' : 'neutral'" variant="soft">
                {{ softwareGrantLabels[row.latestGrant.status === 'active' && !isCurrent(row.latestGrant.expiresAt) ? 'expired' : row.latestGrant.status] }}
              </UBadge>
            </div>
            <p v-if="!row.features.some(feature => isCurrent(feature.expiresAt))" class="text-sm text-muted">当前没有生效的软件权益。</p>
            <dl v-else class="grid gap-2 text-sm sm:grid-cols-2">
              <template v-for="feature in row.features" :key="feature.feature">
                <div v-if="isCurrent(feature.expiresAt)" class="space-y-0.5">
                  <dt>{{ softwareFeatureLabels[feature.feature] }}</dt><dd class="text-xs text-muted">到期：{{ formatDate(feature.expiresAt) }}</dd>
                </div>
              </template>
            </dl>
            <ResourceState v-if="selectedWorkspace === row.workspace.id" :pending="historyPending" :error="historyError" @retry="refreshHistory()">
              <div v-if="history" class="space-y-2 rounded-md bg-elevated/60 p-3">
                <h4 class="text-sm font-medium">授权记录</h4>
                <p v-if="!history.items.length" class="text-sm text-muted">暂无软件套餐发放记录。</p>
                <ol v-else class="space-y-2">
                  <li v-for="grant in history.items" :key="grant.id" class="space-y-1 border-b border-default pb-2 text-sm">
                    <div class="flex flex-wrap gap-2"><span class="break-all">{{ grant.plan.label }} · v{{ grant.plan.revision }}</span><UBadge color="neutral" variant="soft">{{ softwareGrantLabels[grant.status === 'active' && !isCurrent(grant.expiresAt) ? 'expired' : grant.status] }}</UBadge></div>
                    <p class="text-xs text-muted">发放：{{ formatDate(grant.issuedAt) }} · 到期：{{ formatDate(grant.expiresAt) }}</p>
                    <p v-if="grant.endedAt" class="text-xs text-muted">结束：{{ formatDate(grant.endedAt) }}</p>
                  </li>
                </ol>
                <div v-if="historyAfter || history.nextCursor" class="flex flex-wrap gap-2">
                  <UButton v-if="historyAfter" color="neutral" variant="ghost" size="sm" @click="historyAfter = null">返回首条记录</UButton>
                  <UButton v-if="history.nextCursor" color="neutral" variant="outline" size="sm" @click="historyAfter = history.nextCursor">更早的授权记录</UButton>
                </div>
              </div>
            </ResourceState>
          </li>
        </ul>
        <div v-if="after || view.nextCursor" class="flex flex-wrap gap-2">
          <UButton v-if="after" color="neutral" variant="ghost" size="sm" @click="page(null)">返回工作区列表首页</UButton>
          <UButton v-if="view.nextCursor" color="neutral" variant="outline" size="sm" @click="page(view.nextCursor)">下一页工作区</UButton>
        </div>
      </template>
    </ResourceState>
  </section>
</template>
