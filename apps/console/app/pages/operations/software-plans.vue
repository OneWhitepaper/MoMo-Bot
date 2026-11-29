<script setup lang="ts">
import type { SoftwareFeature, SoftwareGrantHistoryResponse, SoftwarePlanRevision, SoftwarePlansResponse, SoftwareWorkspacesResponse, WorkspaceSummary } from '@momo/platform-contracts'
import { formatDate, workspaceLabels } from '~/utils/platform'
import { canonicalSoftwareExpiry, planDraftIssue, softwareFeatureLabels, softwareGrantLabels, softwareId, softwareOperatorBase, type SoftwareIntent, type SoftwarePlanDraft } from '~/utils/software-plans'

useSeoMeta({ title: '软件套餐 · MoMo bot' })
const { session, scopedOidc } = usePlatform()
const route = useRoute()
if (session.value?.platformOperator !== true || scopedOidc.value) throw createError({ statusCode: 403, statusMessage: '需要平台运营权限。', fatal: true })
const actor = computed(() => session.value?.platformOperator === true && !scopedOidc.value ? session.value.user.id : null)
const { active, receipt, busy, error, conflict, submit } = useSoftwareOperation(actor)
const planEndpoint = computed(() => `${softwareOperatorBase}/plans`)
const planAfter = ref<string | null>(null)
const { view: plans, pending: plansPending, error: plansError, refresh: refreshPlans } = useSoftwarePage<SoftwarePlansResponse>(actor, planEndpoint, planAfter)
const linkedOrganization = computed(() => softwareId(route.query.organizationId) ? route.query.organizationId : '')
const organizationInput = ref(linkedOrganization.value)
const organizationId = ref(linkedOrganization.value)
const organizationError = ref('')
const selectedWorkspace = ref<WorkspaceSummary | null>(null)
const workspaceAfter = ref<string | null>(null)
const grantsAfter = ref<string | null>(null)
const workspacesEndpoint = computed(() => organizationId.value ? `${softwareOperatorBase}/workspaces?organizationId=${organizationId.value}` : null)
const grantsEndpoint = computed(() => selectedWorkspace.value ? `${softwareOperatorBase}/workspaces/${selectedWorkspace.value.id}/grants` : null)
const { view: workspaces, pending: workspacesPending, error: workspacesError, refresh: refreshWorkspaces } = useSoftwarePage<SoftwareWorkspacesResponse>(actor, workspacesEndpoint, workspaceAfter)
const { view: grants, pending: grantsPending, error: grantsError, refresh: refreshGrants } = useSoftwarePage<SoftwareGrantHistoryResponse>(actor, grantsEndpoint, grantsAfter)

const initialDraft = (): SoftwarePlanDraft => ({ planKey: '', label: '', features: [], maxGrantDays: 30 })
const draft = reactive(initialDraft())
const planBaseline = ref<number | null>(0)
const editingExisting = ref(false)
const planIssue = ref('')
const chosenPlan = shallowRef<SoftwarePlanRevision | null>(null)
const expiration = ref('')
const grantIssue = ref('')
const revokeOpen = ref(false)
const revokeTarget = shallowRef<{ workspace: WorkspaceSummary; revision: number; planLabel: string; planRevision: number } | null>(null)
const now = ref(0)
const featureNames = Object.keys(softwareFeatureLabels) as SoftwareFeature[]
let ticker: ReturnType<typeof setInterval> | undefined
onMounted(() => { now.value = Date.now(); ticker = setInterval(() => { now.value = Date.now() }, 10_000) })
onScopeDispose(() => { if (ticker) clearInterval(ticker) })
const locked = computed(() => !actor.value || busy.value || active.value !== null)
const grant = computed(() => grants.value?.currentGrant && Date.parse(grants.value.currentGrant.expiresAt) > now.value ? grants.value.currentGrant : null)

function editPlan(plan: SoftwarePlanRevision) {
  if (locked.value) return
  const preserveDraft = conflict.value && planBaseline.value === null && draft.planKey === plan.planKey
  if (!preserveDraft) Object.assign(draft, { ...plan, features: [...plan.features] })
  planBaseline.value = plan.revision
  editingExisting.value = true
  planIssue.value = ''
}
function newPlan() {
  if (locked.value) return
  Object.assign(draft, initialDraft())
  planBaseline.value = 0
  editingExisting.value = false
  planIssue.value = ''
}
function setFeature(feature: SoftwareFeature, checked: unknown) {
  if (checked === true) draft.features = [...new Set([...draft.features, feature])]
  else draft.features = draft.features.filter(item => item !== feature)
}
function selectPlan(plan: SoftwarePlanRevision) {
  if (locked.value) return
  chosenPlan.value = plan
  grantIssue.value = ''
}
function resetWorkspaceSelection() {
  selectedWorkspace.value = null
  revokeOpen.value = false
  grantsAfter.value = null
  workspaceAfter.value = null
}
function loadOrganization() {
  if (busy.value) return
  const id = organizationInput.value.trim()
  organizationError.value = ''
  if (!softwareId(id)) { organizationError.value = '请输入有效的组织 ID。'; return }
  if (id === organizationId.value && !workspaceAfter.value) { void refreshWorkspaces(); return }
  resetWorkspaceSelection()
  organizationId.value = id
}
watch(linkedOrganization, (id) => {
  resetWorkspaceSelection()
  organizationId.value = id
  organizationInput.value = id
  organizationError.value = ''
}, { flush: 'sync' })
function selectWorkspace(workspace: WorkspaceSummary) {
  if (!actor.value || busy.value || workspace.organizationId !== organizationId.value) return
  if (selectedWorkspace.value?.id === workspace.id) return
  selectedWorkspace.value = workspace
  grantsAfter.value = null
  expiration.value = ''
  grantIssue.value = ''
  revokeOpen.value = false
}
function workspacePage(cursor: string | null) { selectedWorkspace.value = null; grantsAfter.value = null; workspaceAfter.value = cursor }

async function send(intent: SoftwareIntent) {
  const result = await submit(intent)
  if (!actor.value) return
  if (result?.kind === 'plan') {
    const saved = result.result.plan
    if (!chosenPlan.value || chosenPlan.value.planKey === saved.planKey) chosenPlan.value = saved
    Object.assign(draft, { ...saved, features: [...saved.features] })
    editingExisting.value = true
    planBaseline.value = saved.revision
    if (planAfter.value) planAfter.value = null
    else await refreshPlans()
  } else if (result?.kind === 'grant' && selectedWorkspace.value?.id === result.intent.workspaceId) {
    if (grantsAfter.value) grantsAfter.value = null
    else await refreshGrants()
  } else if (conflict.value && !result) {
    if (intent.kind === 'plan') {
      planBaseline.value = null
      if (planAfter.value) planAfter.value = null
      else await refreshPlans()
      planIssue.value = '草稿已保留。请在套餐列表中选择该套餐的最新版本，再确认提交。'
    } else if (selectedWorkspace.value?.id === intent.workspaceId) {
      if (grantsAfter.value) grantsAfter.value = null
      else await refreshGrants()
      grantIssue.value = '当前授权已刷新。请核对后重新提交。'
    }
  }
}
async function savePlan() {
  if (locked.value || planBaseline.value === null) return
  const input = { planKey: draft.planKey.trim(), label: draft.label.trim(), features: [...draft.features], maxGrantDays: Number(draft.maxGrantDays) }
  planIssue.value = planDraftIssue(input) ?? ''
  if (!planIssue.value) await send({ kind: 'plan', body: { ...input, expectedLatestRevision: planBaseline.value, requestId: crypto.randomUUID() } })
}
async function issueGrant() {
  const workspace = selectedWorkspace.value
  const plan = chosenPlan.value
  const current = grants.value
  if (locked.value || grantsPending.value || !workspace || !plan || !current) return
  const expiresAt = canonicalSoftwareExpiry(expiration.value, plan.maxGrantDays)
  grantIssue.value = expiresAt ? '' : `请选择未来 ${plan.maxGrantDays} 天内的 UTC 到期时间。`
  if (!expiresAt) return
  await send({ kind: 'grant', organizationId: workspace.organizationId, workspaceId: workspace.id, body: {
    intent: 'grant', requestId: crypto.randomUUID(), expectedRevision: current.revision, planKey: plan.planKey, planRevision: plan.revision, expiresAt,
  } })
}
function confirmRevoke() {
  if (locked.value || grantsPending.value || !selectedWorkspace.value || !grants.value || !grant.value) return
  revokeTarget.value = { workspace: selectedWorkspace.value, revision: grants.value.revision, planLabel: grant.value.plan.label, planRevision: grant.value.plan.revision }
  revokeOpen.value = true
}
async function revoke() {
  const target = revokeTarget.value
  if (locked.value || !target || target.workspace.id !== selectedWorkspace.value?.id || grantsPending.value || !grant.value || target.revision !== grants.value?.revision) return
  revokeOpen.value = false
  await send({ kind: 'grant', organizationId: target.workspace.organizationId, workspaceId: target.workspace.id, body: {
    intent: 'revoke', requestId: crypto.randomUUID(), expectedRevision: target.revision,
  } })
}
</script>

<template>
  <ConsolePage title="软件套餐" description="发布不可修改的套餐版本，为具体工作区发放或撤销软件权益。">
    <UAlert v-if="!actor" color="error" variant="soft" title="运营权限已失效" description="请重新登录具有运营权限的账号。" />
    <template v-else>
      <UAlert color="neutral" variant="soft" title="由平台运营发放" description="软件权益有独立的有效期。模型余额、扣费及当前组织成员单独管理。" />
      <div v-if="active" role="status" class="space-y-2 rounded-lg border border-warning/40 bg-warning/5 p-4">
        <p class="font-medium">{{ busy ? '正在确认操作' : '有一项请求待确认' }}</p>
        <p v-if="active.kind === 'plan'" class="break-words text-sm">套餐：{{ active.body.label }}（{{ active.body.planKey }}）</p>
        <p v-else class="break-all text-sm">{{ active.body.intent === 'grant' ? '发放权益' : '撤销权益' }} · 工作区 {{ active.workspaceId }}</p>
        <p class="break-all font-mono text-xs text-muted">请求：{{ active.body.requestId }}</p>
        <UButton :loading="busy" color="warning" variant="outline" @click="send(active)">重试原请求</UButton>
      </div>
      <UAlert v-if="error" color="error" variant="soft" :title="conflict ? '版本冲突' : '操作状态'" :description="error" />
      <div v-if="receipt" role="status" class="space-y-1 rounded-lg border border-success/40 bg-success/5 p-4 text-sm">
        <p v-if="receipt.kind === 'plan'">套餐版本已保存：{{ receipt.result.plan.label }} · v{{ receipt.result.plan.revision }}。</p>
        <p v-else>{{ receipt.result.grant ? '权益已发放' : '撤销请求已完成' }} · 工作区权益版本 {{ receipt.result.revision }}。</p>
        <p class="break-all font-mono text-xs text-muted">请求：{{ receipt.intent.body.requestId }}</p>
      </div>

      <div class="grid min-w-0 gap-6 xl:grid-cols-2">
        <section aria-labelledby="software-plan-list" class="min-w-0 space-y-4 rounded-lg border border-default p-4">
          <h2 id="software-plan-list" class="text-base font-semibold text-highlighted">套餐版本</h2>
          <ResourceState :pending="plansPending" :error="plansError" @retry="refreshPlans()">
            <EmptyState v-if="plans && !plans.items.length" icon="i-lucide-package-open" title="暂无套餐版本" description="发布首个版本后可为工作区发放。" />
            <ul v-else-if="plans" class="divide-y divide-default">
              <li v-for="plan in plans.items" :key="`${plan.planKey}:${plan.revision}`" class="space-y-2 py-3">
                <div class="flex flex-wrap items-start justify-between gap-2">
                  <div class="min-w-0"><h3 class="break-words text-sm font-medium">{{ plan.label }} · v{{ plan.revision }}</h3><p class="break-all text-xs text-muted">{{ plan.planKey }} · 最长 {{ plan.maxGrantDays }} 天</p></div>
                  <UBadge v-if="chosenPlan?.planKey === plan.planKey && chosenPlan?.revision === plan.revision" color="primary" variant="soft">已选用于发放</UBadge>
                </div>
                <p class="text-xs text-muted">{{ plan.features.map(feature => softwareFeatureLabels[feature]).join('、') }}</p>
                <div class="flex flex-wrap gap-2">
                  <UButton color="neutral" variant="outline" size="sm" :disabled="locked" @click="selectPlan(plan)">选择此版本</UButton>
                  <UButton color="neutral" variant="ghost" size="sm" :disabled="locked" @click="editPlan(plan)">基于此版本编辑</UButton>
                </div>
              </li>
            </ul>
            <div v-if="plans && (planAfter || plans.nextCursor)" class="flex flex-wrap gap-2">
              <UButton v-if="planAfter" color="neutral" variant="ghost" size="sm" @click="planAfter = null">返回套餐首页</UButton>
              <UButton v-if="plans.nextCursor" color="neutral" variant="outline" size="sm" @click="planAfter = plans.nextCursor">下一页套餐</UButton>
            </div>
          </ResourceState>
        </section>
        <section aria-labelledby="software-plan-draft" class="min-w-0 space-y-4 rounded-lg border border-default p-4">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 id="software-plan-draft" class="text-base font-semibold text-highlighted">{{ editingExisting ? '发布新版本' : '新建套餐' }}</h2>
            <UButton v-if="editingExisting" color="neutral" variant="ghost" icon="i-lucide-plus" size="sm" :disabled="locked" @click="newPlan()">新建套餐</UButton>
          </div>
          <form class="space-y-4" @submit.prevent="savePlan">
            <UFormField label="套餐标识" description="例如 workspace-standard，创建后保持不变。" required>
              <UInput v-model="draft.planKey" name="plan-key" class="w-full" maxlength="31" :readonly="editingExisting" :disabled="locked" required />
            </UFormField>
            <UFormField label="套餐名称" required><UInput v-model="draft.label" name="plan-label" class="w-full" maxlength="80" :disabled="locked" required /></UFormField>
            <UFormField label="最长发放天数" required><UInput v-model.number="draft.maxGrantDays" name="max-days" type="number" min="1" max="365" :disabled="locked" required /></UFormField>
            <fieldset :disabled="locked" class="space-y-2">
              <legend class="mb-2 text-sm font-medium">包含权益</legend>
              <UCheckbox v-for="feature in featureNames" :key="feature" :model-value="draft.features.includes(feature)" :label="softwareFeatureLabels[feature]" :disabled="locked" @update:model-value="setFeature(feature, $event)" />
            </fieldset>
            <p v-if="editingExisting && planBaseline !== null" class="text-sm text-muted">基于版本 v{{ planBaseline }}；已发放的套餐继续使用当时的版本。</p>
            <p v-if="planIssue" role="alert" class="text-sm text-error">{{ planIssue }}</p>
            <UButton type="submit" :disabled="locked || planBaseline === null">{{ editingExisting ? '发布新版本' : '创建首个版本' }}</UButton>
          </form>
        </section>
      </div>
      <section aria-labelledby="software-grant-workspaces" class="min-w-0 space-y-4 rounded-lg border border-default p-4">
        <h2 id="software-grant-workspaces" class="text-base font-semibold text-highlighted">工作区发放</h2>
        <form class="flex flex-wrap items-end gap-3" @submit.prevent="loadOrganization">
          <UFormField label="组织 ID" description="可在平台组织目录查看组织 ID。" :error="organizationError" class="max-w-full flex-1 sm:max-w-sm" required>
            <UInput v-model="organizationInput" name="organization-id" class="w-full min-w-0" maxlength="36" required />
          </UFormField>
          <UButton type="submit" color="neutral" variant="outline" :loading="workspacesPending">查找工作区</UButton>
        </form>
        <ResourceState v-if="organizationId" :pending="workspacesPending" :error="workspacesError" @retry="refreshWorkspaces()">
          <EmptyState v-if="workspaces && !workspaces.items.length" title="没有可发放的工作区" />
          <ul v-else-if="workspaces" class="divide-y divide-default">
            <li v-for="workspace in workspaces.items" :key="workspace.id" class="flex flex-wrap items-center justify-between gap-2 py-3">
              <div class="min-w-0"><p class="break-words text-sm font-medium">{{ workspace.name }}</p><p class="break-all text-xs text-muted">{{ workspaceLabels[workspace.status] }} · {{ workspace.id }}</p></div>
              <UButton color="neutral" variant="outline" size="sm" :aria-pressed="selectedWorkspace?.id === workspace.id" @click="selectWorkspace(workspace)">查看工作区权益</UButton>
            </li>
          </ul>
          <div v-if="workspaces && (workspaceAfter || workspaces.nextCursor)" class="flex flex-wrap gap-2">
            <UButton v-if="workspaceAfter" color="neutral" variant="ghost" size="sm" @click="workspacePage(null)">返回工作区首页</UButton>
            <UButton v-if="workspaces.nextCursor" color="neutral" variant="outline" size="sm" @click="workspacePage(workspaces.nextCursor)">下一页工作区</UButton>
          </div>
        </ResourceState>
        <div v-if="selectedWorkspace" class="min-w-0 space-y-4 border-t border-default pt-4">
          <h3 class="break-words text-sm font-semibold">{{ selectedWorkspace.name }}：软件权益</h3>
          <ResourceState :pending="grantsPending" :error="grantsError" @retry="refreshGrants()">
            <template v-if="grants">
              <div class="flex flex-wrap items-center gap-3">
                <p v-if="grant" class="break-words text-sm">当前套餐：{{ grant.plan.label }} · v{{ grant.plan.revision }}，{{ formatDate(grant.expiresAt) }} 到期</p>
                <p v-else class="text-sm text-muted">当前没有生效的套餐发放记录。</p>
                <UButton v-if="grant" color="error" variant="outline" size="sm" :disabled="locked" @click="confirmRevoke">撤销当前权益</UButton>
              </div>
              <form class="flex flex-wrap items-end gap-3 rounded-md border border-default p-3" @submit.prevent="issueGrant">
                <div class="min-w-0 basis-full text-sm">
                  <p v-if="chosenPlan" class="break-words">发放套餐：{{ chosenPlan.label }} · v{{ chosenPlan.revision }}（最长 {{ chosenPlan.maxGrantDays }} 天）</p>
                  <p v-else class="text-muted">请先从套餐列表选择具体版本。</p>
                  <p v-if="grant" class="text-xs text-muted">新套餐生效后会替换本工作区当前的套餐发放记录。</p>
                </div>
                <UFormField label="到期时间（UTC）" :error="grantIssue" required><UInput v-model="expiration" name="expires-at" type="datetime-local" :disabled="locked || !chosenPlan" required /></UFormField>
                <UButton type="submit" :disabled="locked || !chosenPlan || grantsPending">发放权益</UButton>
              </form>
              <div class="space-y-2">
                <h4 class="text-sm font-medium">授权与审计记录</h4>
                <p v-if="!grants.items.length" class="text-sm text-muted">暂无发放记录。</p>
                <ol v-else class="divide-y divide-default text-sm">
                  <li v-for="entry in grants.items" :key="entry.id" class="space-y-1 py-3">
                    <div class="flex flex-wrap gap-2"><span class="break-words">{{ entry.plan.label }} · v{{ entry.plan.revision }}</span><UBadge color="neutral" variant="soft">{{ softwareGrantLabels[entry.status === 'active' && Date.parse(entry.expiresAt) <= now ? 'expired' : entry.status] }}</UBadge></div>
                    <p class="break-all text-xs text-muted">发放：{{ formatDate(entry.issuedAt) }} · 运营者 {{ entry.issuedBy }}</p>
                    <p class="text-xs text-muted">到期：{{ formatDate(entry.expiresAt) }}</p>
                    <p v-if="entry.endedAt" class="break-all text-xs text-muted">结束：{{ formatDate(entry.endedAt) }} · {{ entry.endedBy ? `运营者 ${entry.endedBy}` : '工作区退役' }}</p>
                    <p class="break-all font-mono text-xs text-muted">记录：{{ entry.id }}</p>
                  </li>
                </ol>
                <div v-if="grantsAfter || grants.nextCursor" class="flex flex-wrap gap-2">
                  <UButton v-if="grantsAfter" color="neutral" variant="ghost" size="sm" @click="grantsAfter = null">返回首条记录</UButton>
                  <UButton v-if="grants.nextCursor" color="neutral" variant="outline" size="sm" @click="grantsAfter = grants.nextCursor">更早的记录</UButton>
                </div>
              </div>
            </template>
          </ResourceState>
        </div>
      </section>
      <UModal v-model:open="revokeOpen" title="撤销软件权益" description="撤销后，工作区将重新计算仍由其他授权来源覆盖的权益。">
        <template #body>
          <p v-if="revokeTarget" class="break-words text-sm">确认撤销「{{ revokeTarget.workspace.name }}」的「{{ revokeTarget.planLabel }}」v{{ revokeTarget.planRevision }}？</p>
          <div class="mt-5 flex flex-wrap justify-end gap-2"><UButton color="neutral" variant="ghost" @click="revokeOpen = false">取消</UButton><UButton color="error" :disabled="locked" @click="revoke">确认撤销</UButton></div>
        </template>
      </UModal>
    </template>
  </ConsolePage>
</template>
