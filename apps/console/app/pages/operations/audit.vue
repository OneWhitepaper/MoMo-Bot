<script setup lang="ts">
import { operatorAuditActions, type OperatorAuditAction, type OperatorAuditEvent, type OperatorAuditResource, type OperatorOrganization, type OperatorPage } from '@momo/platform-contracts'
import { formatDate } from '~/utils/platform'

useSeoMeta({ title: '运营审计 · MoMo bot' })
const base = '/api/platform/v1/operations'
const route = useRoute()
const { session, scopedOidc } = usePlatform()
const canRead = computed(() => !scopedOidc.value && session.value?.platformOperator === true)
const labels = {
  'organization.created': '创建组织', 'member.role_changed': '更新成员角色', 'member.removed': '移除组织成员',
  'desktop_enrollment.approved': '批准桌面端登记', 'desktop_enrollment.denied': '拒绝桌面端登记',
  'software_plan.revised': '发布软件套餐版本', 'software_grant.issued': '发放软件权益',
  'software_grant.replaced': '替换软件权益', 'software_grant.revoked': '撤销软件权益',
  'brand_template.created': '创建品牌模板', 'brand_template.revised': '发布品牌模板版本',
  'brand_template.archived': '归档品牌模板', 'brand_template.applied': '保存工作区品牌配置',
} as const satisfies Record<OperatorAuditAction, string>
const actions = [{ label: '全部操作', value: 'all' }, ...operatorAuditActions.map(value => ({ label: labels[value], value }))]
const selectedId = computed(() => typeof route.query.organizationId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(route.query.organizationId) ? route.query.organizationId : null)
const platform = computed(() => !selectedId.value && route.query.scope === 'platform')
const selectedOrg = useOperatorResource<{ organization: OperatorOrganization }>(computed(() => selectedId.value ? `${base}/organizations/${selectedId.value}` : null))
const organizationSearch = ref('')
const query = ref('')
const searchError = ref('')
const organizationCursors = ref([''])
const organizations = useOperatorResource<OperatorPage<OperatorOrganization>>(computed(() => {
  const params = new URLSearchParams()
  if (query.value) params.set('q', query.value)
  if (organizationCursors.value.at(-1)) params.set('cursor', organizationCursors.value.at(-1)!)
  const suffix = params.toString()
  return selectedId.value || platform.value ? null : `${base}/organizations${suffix ? `?${suffix}` : ''}`
}))
const paging = ref<{ scope: string; cursors: string[] }>({ scope: '', cursors: [''] })
const action = ref<OperatorAuditAction | 'all'>('all')
const scopeKey = computed(() => JSON.stringify([selectedId.value, platform.value, action.value]))
const cursors = computed(() => paging.value.scope === scopeKey.value ? paging.value.cursors : [''])
const audit = useOperatorResource<OperatorPage<OperatorAuditEvent>>(computed(() => {
  if (!selectedId.value && !platform.value) return null
  const params = new URLSearchParams(selectedId.value ? { organizationId: selectedId.value } : { scope: 'platform' })
  if (action.value !== 'all') params.set('action', action.value)
  if (cursors.value.at(-1)) params.set('cursor', cursors.value.at(-1)!)
  return `${base}/audit?${params}`
}))
const { view: data, error, pending, refresh } = audit
const denied = computed(() => !canRead.value || audit.denied.value || selectedOrg.denied.value || organizations.denied.value)

function searchOrganizations() {
  const search = organizationSearch.value.trim()
  searchError.value = search && (search.length < 2 || search.length > 100 || /[\p{Cc}\p{Cf}]/u.test(search)) ? '请输入 2 至 100 个字符的组织名称或标识。' : ''
  if (searchError.value) return
  organizationCursors.value = ['']
  if (query.value === search) void organizations.refresh()
  else query.value = search
}

function chooseScope(scope: 'platform' | 'organizations' | { organizationId: string }) {
  action.value = 'all'
  paging.value = { scope: '', cursors: [''] }
  return navigateTo({ path: '/operations/audit', query: scope === 'platform' ? { scope: 'platform' } : scope === 'organizations' ? {} : scope })
}

function next(cursor: string) {
  if (!pending.value && !cursors.value.includes(cursor)) paging.value = { scope: scopeKey.value, cursors: [...cursors.value, cursor] }
}

function previous() {
  if (!pending.value && cursors.value.length > 1) paging.value = { scope: scopeKey.value, cursors: cursors.value.slice(0, -1) }
}

function resourceLabel(resource: OperatorAuditResource) {
  if (resource.kind === 'software_plan') return `软件套餐 ${resource.key} · v${resource.revision}`
  if (resource.kind === 'brand_template') return `查看模板 v${resource.revision}`
  if (resource.kind === 'workspace_brand') return `查看工作区配置 · 版本 ${resource.settingsRevision}`
  return resource.id
}

function resourcePath(resource: OperatorAuditResource, row: OperatorAuditEvent) {
  if (resource.kind === 'brand_template') return { path: '/operations/brand-templates', query: { templateId: resource.id, revision: resource.revision } }
  if (resource.kind === 'workspace_brand' && row.organizationId) return { path: '/operations/brand-templates', query: {
    organizationId: row.organizationId, workspaceId: resource.id, templateId: resource.templateId, revision: resource.templateRevision,
  } }
}
</script>

<template>
  <ConsolePage title="运营审计" description="按组织或平台查看已记录的运营操作。模型结算、支付与运行日志由各服务各自记录。">
    <UAlert v-if="denied" color="warning" variant="soft" icon="i-lucide-shield-off" title="运营权限已失效" description="当前账号无法继续查看运营资料。" />
    <template v-else>
      <div class="flex flex-wrap gap-2" role="group" aria-label="审计范围">
        <UButton type="button" color="neutral" :variant="platform ? 'solid' : 'outline'" :aria-pressed="platform" @click="chooseScope('platform')">平台操作</UButton>
        <UButton type="button" color="neutral" :variant="platform ? 'outline' : 'solid'" :aria-pressed="!platform" @click="chooseScope('organizations')">组织操作</UButton>
      </div>
      <section v-if="!platform && !selectedId" class="min-w-0 space-y-4" aria-label="选择组织">
        <form class="flex flex-wrap items-end gap-3" @submit.prevent="searchOrganizations">
          <UFormField label="组织名称或标识" :error="searchError" class="w-full max-w-md">
            <UInput v-model="organizationSearch" type="search" maxlength="100" class="w-full" />
          </UFormField>
          <UButton type="submit" color="neutral" variant="outline" icon="i-lucide-search">查找组织</UButton>
        </form>
        <ResourceState :pending="organizations.pending.value" :error="organizations.error.value" @retry="organizations.refresh">
          <EmptyState v-if="organizations.view.value && !organizations.view.value.items.length" title="没有匹配的组织" />
          <ul v-else class="divide-y divide-default">
            <li v-for="item in organizations.view.value?.items" :key="item.id" class="flex min-w-0 flex-wrap items-center justify-between gap-3 py-3">
              <div class="min-w-0"><p class="break-words text-sm font-medium">{{ item.name }}</p><p class="break-all font-mono text-xs text-muted">{{ item.id }}</p></div>
              <UButton type="button" color="neutral" variant="outline" size="sm" :aria-label="`查看${item.name}的审计`" @click="chooseScope({ organizationId: item.id })">查看审计</UButton>
            </li>
          </ul>
          <div class="flex flex-wrap gap-2">
            <UButton v-if="organizationCursors.length > 1" type="button" color="neutral" variant="outline" size="sm" @click="organizationCursors = organizationCursors.slice(0, -1)">上一批组织</UButton>
            <UButton v-if="organizations.view.value?.nextCursor" type="button" color="neutral" variant="outline" size="sm" @click="organizationCursors = [...organizationCursors, organizations.view.value.nextCursor]">下一批组织</UButton>
          </div>
        </ResourceState>
      </section>
      <section v-else class="min-w-0 space-y-4" aria-label="审计记录">
        <div class="flex flex-wrap items-end justify-between gap-3">
          <div class="min-w-0">
            <h2 class="break-words text-base font-semibold text-highlighted">{{ platform ? '平台操作记录' : selectedOrg.view.value?.organization.name ?? '组织操作记录' }}</h2>
            <UButton v-if="selectedId" type="button" size="xs" variant="link" color="neutral" @click="chooseScope('organizations')">更换组织</UButton>
          </div>
          <div class="flex flex-wrap items-end gap-3">
            <UFormField label="操作类型"><USelect v-model="action" :items="actions" class="max-w-full" /></UFormField>
            <UButton type="button" color="neutral" variant="outline" icon="i-lucide-refresh-cw" :disabled="pending" @click="refresh">刷新记录</UButton>
          </div>
        </div>
        <ResourceState :pending="pending" :error="error" @retry="refresh">
          <div v-if="data?.items.length" class="console-table-wrap focus-visible:ring-2 focus-visible:ring-primary" tabindex="0" role="region" aria-label="运营审计表格">
            <table class="console-table" aria-label="已记录的运营操作">
              <thead><tr><th scope="col">时间</th><th scope="col">操作</th><th scope="col">操作者标识</th><th scope="col">关联记录</th></tr></thead>
              <tbody><tr v-for="row in data.items" :key="row.id">
                <td><time :datetime="row.createdAt" :title="row.createdAt">{{ formatDate(row.createdAt) }}</time></td>
                <td>{{ labels[row.action] }}</td>
                <td class="font-mono text-muted">{{ row.actorId ?? '系统或不可用' }}</td>
                <td>
                  <NuxtLink v-if="row.resource && resourcePath(row.resource, row)" :to="resourcePath(row.resource, row)" class="text-primary underline">{{ resourceLabel(row.resource) }}</NuxtLink>
                  <span v-else class="font-mono text-muted">{{ row.resource ? resourceLabel(row.resource) : '无关联记录' }}</span>
                </td>
              </tr></tbody>
            </table>
          </div>
          <EmptyState v-else-if="data" title="没有匹配的记录" description="可更改操作类型，或切换审计范围。" icon="i-lucide-clipboard-list" />
          <nav v-if="cursors.length > 1 || data?.nextCursor" class="flex flex-wrap items-center gap-3" aria-label="审计分页">
            <UButton type="button" color="neutral" variant="outline" :disabled="cursors.length === 1" @click="previous">上一页</UButton>
            <span class="text-sm text-muted">第 {{ cursors.length }} 页</span>
            <UButton type="button" color="neutral" variant="outline" :disabled="!data?.nextCursor" @click="data?.nextCursor && next(data.nextCursor)">下一页</UButton>
          </nav>
        </ResourceState>
      </section>
    </template>
  </ConsolePage>
</template>
