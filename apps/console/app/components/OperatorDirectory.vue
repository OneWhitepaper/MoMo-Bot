<script setup lang="ts">
import type { OperatorOrganization, OperatorPage, OperatorUser } from '@momo/platform-contracts'
import { formatDate } from '~/utils/platform'

const props = defineProps<{ kind: 'users' | 'organizations' }>()
const { session } = usePlatform()
if (!session.value?.platformOperator || session.value.oidc) throw createError({ statusCode: 403, statusMessage: '需要平台运营权限。', fatal: true })
const isUsers = computed(() => props.kind === 'users')
const title = computed(() => isUsers.value ? '平台用户' : '平台组织')
const draft = ref(''), filter = ref(''), issue = ref('')
const cursors = ref<Array<string | null>>([null])
const selected = ref<string | null>(null)
const path = computed(() => {
  const query = new URLSearchParams({ limit: '25' })
  if (filter.value) query.set('q', filter.value)
  const cursor = cursors.value.at(-1)
  if (cursor) query.set('cursor', cursor)
  return `/api/platform/v1/operations/${props.kind}?${query}`
})
type Entry = OperatorUser | OperatorOrganization
const { view, pending, error, authorized, actorId, refresh } = useOperatorResource<OperatorPage<Entry>>(path)
const detailPath = computed(() => selected.value ? `/api/platform/v1/operations/${props.kind}/${selected.value}` : null)
const detail = useOperatorResource<{ user?: OperatorUser; organization?: OperatorOrganization }>(detailPath)
const subject = computed(() => detail.view.value?.user ?? detail.view.value?.organization ?? null)
const operatorLabels = { none: '普通账号', active: '运营管理员', revoked: '运营权限已撤销' } as const

function search() {
  const value = draft.value.trim()
  if (value && (value.length < 2 || value.length > 100 || /[\p{Cc}\p{Cf}]/u.test(value))) { issue.value = '请输入 2–100 个字符。'; return }
  issue.value = ''; selected.value = null; cursors.value = [null]; filter.value = value
  void refresh()
}
function next() { if (view.value?.nextCursor) { selected.value = null; cursors.value = [...cursors.value, view.value.nextCursor] } }
function previous() { if (cursors.value.length > 1) { selected.value = null; cursors.value = cursors.value.slice(0, -1) } }
watch(actorId, () => { draft.value = ''; filter.value = ''; issue.value = ''; selected.value = null; cursors.value = [null] }, { flush: 'sync' })
</script>

<template>
  <ConsolePage :title="title" :description="isUsers ? '按邮箱前缀或完整账号标识查找用户。' : '按组织名称前缀或完整组织标识查找组织。'">
    <UAlert v-if="!authorized" color="error" title="运营权限不可用" description="请重新登录或联系平台管理员。" />
    <template v-else>
      <form class="flex flex-wrap items-end gap-3" @submit.prevent="search">
        <UFormField :label="isUsers ? '搜索用户' : '搜索组织'" :error="issue" class="min-w-0 flex-1">
          <UInput v-model="draft" :placeholder="isUsers ? '邮箱前缀或账号标识' : '组织名称前缀或组织标识'" :maxlength="100" class="w-full" autocomplete="off" />
        </UFormField>
        <UButton type="submit" :loading="pending">查找</UButton>
      </form>
      <ResourceState :pending="pending" :error="error" @retry="refresh">
        <div v-if="view?.items.length" class="console-table-wrap" tabindex="0" :aria-label="`${title}列表`">
          <table class="console-table">
            <thead><tr><th scope="col">{{ isUsers ? '邮箱' : '组织名称' }}</th><th scope="col">{{ isUsers ? '账号状态' : '成员 / 工作区' }}</th><th scope="col">创建时间</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead>
            <tbody><tr v-for="item in view.items" :key="item.id">
              <td class="max-w-72 break-all"><p class="font-medium text-highlighted">{{ 'email' in item ? item.email : item.name }}</p><p class="mt-1 font-mono text-xs text-muted">{{ item.id }}</p></td>
              <td><template v-if="'emailVerified' in item"><p>{{ item.emailVerified ? '邮箱已验证' : '邮箱未验证' }}</p><p class="text-xs text-muted">{{ operatorLabels[item.operatorStatus] }}</p></template><span v-else>{{ item.memberCount }} 人 / {{ item.workspaceCount }} 个</span></td>
              <td class="text-muted">{{ formatDate(item.createdAt) }}</td>
              <td class="actions"><UButton color="neutral" variant="outline" size="sm" :aria-label="`查看 ${'email' in item ? item.email : item.name} 的详情`" @click="selected = item.id">查看详情</UButton></td>
            </tr></tbody>
          </table>
        </div>
        <EmptyState v-else title="没有匹配的记录" description="可调整搜索内容后重新查找。" icon="i-lucide-search" />
      </ResourceState>
      <nav class="flex flex-wrap items-center gap-3" aria-label="目录分页">
        <UButton color="neutral" variant="outline" :disabled="pending || cursors.length < 2" @click="previous">上一页</UButton>
        <span class="text-sm text-muted">第 {{ cursors.length }} 页</span>
        <UButton color="neutral" variant="outline" :disabled="pending || !view?.nextCursor" @click="next">下一页</UButton>
      </nav>
      <section v-if="selected" aria-label="记录详情" class="space-y-4 rounded-xl border border-default p-5">
        <div class="flex items-center justify-between gap-3"><h2 class="font-semibold text-highlighted">记录详情</h2><UButton color="neutral" variant="ghost" @click="selected = null">收起</UButton></div>
        <ResourceState :pending="detail.pending.value" :error="detail.error.value" @retry="detail.refresh">
          <dl v-if="subject" class="grid gap-3 text-sm sm:grid-cols-2">
            <div><dt class="text-muted">标识</dt><dd class="mt-1 break-all font-mono">{{ subject.id }}</dd></div>
            <div><dt class="text-muted">{{ 'email' in subject ? '邮箱' : '名称' }}</dt><dd class="mt-1 break-all">{{ 'email' in subject ? subject.email : subject.name }}</dd></div>
            <div><dt class="text-muted">创建时间</dt><dd class="mt-1">{{ formatDate(subject.createdAt) }}</dd></div>
            <div v-if="'memberCount' in subject"><dt class="text-muted">已加入成员 / 工作区</dt><dd class="mt-1">{{ subject.memberCount }} 人 / {{ subject.workspaceCount }} 个</dd></div>
          </dl>
          <nav v-if="subject && 'memberCount' in subject" aria-label="组织管理" class="flex flex-wrap gap-2">
            <UButton :to="{ path: '/operations/brand-templates', query: { organizationId: subject.id } }" color="neutral" variant="outline">应用品牌模板</UButton>
            <UButton :to="{ path: '/operations/software-plans', query: { organizationId: subject.id } }" color="neutral" variant="outline">管理软件套餐</UButton>
            <UButton :to="{ path: '/operations/audit', query: { organizationId: subject.id } }" color="neutral" variant="outline">查看组织操作记录</UButton>
          </nav>
          <OperatorDeletedWorkspaces v-if="subject && 'memberCount' in subject" :key="subject.id" :organization-id="subject.id" />
        </ResourceState>
      </section>
    </template>
  </ConsolePage>
</template>
