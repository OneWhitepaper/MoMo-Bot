<script setup lang="ts">
import type { BrandTemplateDetail, BrandTemplateHead, BrandTemplateRevision, BrandTemplateTarget, OperatorPage } from '@momo/platform-contracts'
import { brandTemplatesPath, operatorPagePath, operatorUuid, templateFields, type BrandIntent, type TemplateBrand } from '~/utils/operator-console'
import { formatDate } from '~/utils/platform'

useSeoMeta({ title: '品牌模板 · MoMo bot' })
const operation = useBrandTemplateOperation()
const { actor, descriptor, receipt, busy, issue, conflict, canRetry, begin, recover, retry, dismiss } = operation
const route = useRoute()
const revision = (value: unknown) => typeof value === 'string' && /^[1-9][0-9]{0,9}$/u.test(value) && Number(value) <= 2_147_483_647 ? Number(value) : null
const deep = computed(() => ({ templateId: operatorUuid(route.query.templateId) ? route.query.templateId : null, revision: revision(route.query.revision),
  organizationId: operatorUuid(route.query.organizationId) ? route.query.organizationId : undefined, workspaceId: operatorUuid(route.query.workspaceId) ? route.query.workspaceId : undefined }))
const templateId = ref<string | null>(deep.value.templateId)
const version = ref<number | null>(deep.value.revision)
const head = shallowRef<BrandTemplateHead | null>(null)
const templateCursors = ref<string[]>(['']), revisionCursors = ref<string[]>([''])
const templates = useOperatorResource<OperatorPage<BrandTemplateHead>>(computed(() => operatorPagePath(brandTemplatesPath, { cursor: templateCursors.value.at(-1) })))
const revisions = useOperatorResource<OperatorPage<BrandTemplateRevision>>(computed(() => templateId.value ? operatorPagePath(`${brandTemplatesPath}/${templateId.value}/revisions`, { cursor: revisionCursors.value.at(-1) }) : null))
const detail = useOperatorResource<BrandTemplateDetail>(computed(() => templateId.value && version.value ? `${brandTemplatesPath}/${templateId.value}/revisions/${version.value}` : null))
const selected = computed(() => detail.view.value?.templateId === templateId.value && detail.view.value.revision === version.value ? detail.view.value : null)
const editor = ref<'new' | 'revise' | null>(null)
const formEpoch = ref(0)
const initial = shallowRef<{ label: string; brand: TemplateBrand }>()
const revisionBaseline = ref<number | null>(null)
const archiveConfirm = ref(false)
const target = shallowRef<BrandTemplateTarget | null>(null)
const picker = ref<{ refresh: () => Promise<void> } | null>(null)
const locked = computed(() => !actor.value || busy.value || descriptor.value !== null)
const archiveReady = computed(() => !locked.value && selected.value && !selected.value.archived && head.value?.headRevision)
const readyToApply = computed(() => !locked.value && selected.value && !selected.value.archived && target.value?.brandingAllowed &&
  target.value.workspace.status === 'running' && !['not_bound', 'unavailable'].includes(target.value.sync.state))
const titles = { created: '模板已保存', revised: '新版本已保存', archived: '模板已归档', already_archived: '模板已归档' } as const

function chooseTemplate(id: string | null, value: number | null, current: BrandTemplateHead | null = null, keepDraft = false) {
  if (templateId.value !== id || version.value !== value) target.value = null
  if (templateId.value !== id) revisionCursors.value = ['']
  templateId.value = id
  version.value = value
  head.value = current
  archiveConfirm.value = false
  if (!keepDraft) editor.value = null
}
watch(deep, (value, previous) => {
  if (value.organizationId !== previous.organizationId || value.workspaceId !== previous.workspaceId) target.value = null
  if (!locked.value) chooseTemplate(value.templateId, value.revision)
})
watch(actor, () => {
  chooseTemplate(null, null)
  templateCursors.value = ['']
  initial.value = undefined
  revisionBaseline.value = null
}, { flush: 'sync' })
watch(() => revisions.view.value, page => {
  if (!templateId.value || revisionCursors.value.length !== 1 || !page?.items[0] || page.items[0].templateId !== templateId.value) return
  const current = page.items[0]
  if (!head.value || head.value.headRevision !== current.revision) head.value = { id: current.templateId, headRevision: current.revision, label: current.label, createdAt: current.createdAt, archivedAt: null }
  if (!version.value) version.value = current.revision
})

function openEditor(mode: 'new' | 'revise') {
  if (locked.value || mode === 'revise' && (!selected.value || selected.value.archived || !head.value)) return
  archiveConfirm.value = false
  if (mode === 'revise' && selected.value && head.value) {
    revisionBaseline.value = head.value.headRevision
    initial.value = { label: selected.value.label, brand: selected.value.brand }
  } else { revisionBaseline.value = null; initial.value = undefined }
  editor.value = mode
  formEpoch.value++
}
function save(value: { label: string; brand: TemplateBrand }) {
  if (locked.value) return
  if (editor.value === 'new') return begin({ scope: 'brand-template.create', requestId: crypto.randomUUID(), ...value })
  if (editor.value === 'revise' && templateId.value && revisionBaseline.value !== null) return begin({ scope: 'brand-template.revise', requestId: crypto.randomUUID(), templateId: templateId.value, expectedHeadRevision: revisionBaseline.value, ...value })
}
function apply() {
  if (!readyToApply.value || !selected.value || !target.value) return
  return begin({ scope: 'brand-template.apply', requestId: crypto.randomUUID(), templateId: selected.value.templateId, templateRevision: selected.value.revision,
    workspaceId: target.value.workspace.id, expectedSettingsRevision: target.value.settingsRevision })
}
function archive() {
  if (!archiveConfirm.value || !archiveReady.value || !head.value) return
  return begin({ scope: 'brand-template.archive', requestId: crypto.randomUUID(), templateId: head.value.id, expectedHeadRevision: head.value.headRevision })
}
function confirmNewBaseline() {
  if (!head.value || selected.value?.revision !== head.value.headRevision || selected.value.archived) return
  revisionBaseline.value = head.value.headRevision
  dismiss()
}
function field(value: string | undefined) {
  return value?.startsWith('data:') ? `内嵌图片（${value.length} 字符）` : value || '未设置'
}

watch(receipt, async value => {
  if (!value || value.scope === 'brand-template.apply') return
  editor.value = null
  archiveConfirm.value = false
  chooseTemplate(value.templateId, value.templateRevision)
  await Promise.all([templates.refresh(), revisions.refresh(), detail.refresh()])
})
watch(conflict, async value => {
  if (!value) return
  const intent: BrandIntent = value.intent
  if (value.code === 'settings_revision_conflict') { await picker.value?.refresh(); return }
  if (value.code !== 'template_revision_conflict' && value.code !== 'template_archived') return
  revisionBaseline.value = null
  archiveConfirm.value = false
  if (revisionCursors.value.length !== 1) revisionCursors.value = ['']
  else await revisions.refresh()
  if (intent.scope !== 'brand-template.apply' && 'templateId' in intent && intent.templateId === templateId.value && head.value) version.value = head.value.headRevision
  await Promise.all([templates.refresh(), detail.refresh()])
})
</script>

<template>
  <ConsolePage title="品牌模板" description="为托管工作区保存品牌版本，并查看指定工作区的实际应用状态。">
    <UAlert v-if="!actor" color="error" icon="i-lucide-lock" title="运营权限不可用" description="请重新登录或联系平台管理员。" />
    <template v-else>
      <div v-if="descriptor || issue" class="space-y-3" aria-label="模板操作回执">
        <UAlert v-if="issue" color="warning" variant="soft" icon="i-lucide-circle-alert" role="alert" title="模板操作需要核对" :description="issue" />
        <div v-if="descriptor" class="flex flex-wrap gap-2">
          <UButton color="neutral" variant="outline" type="button" :loading="busy" @click="recover">查询操作回执</UButton>
          <UButton v-if="canRetry" color="neutral" variant="outline" type="button" :disabled="busy" @click="retry">用相同请求重试</UButton>
          <UButton v-else color="neutral" variant="ghost" type="button" :disabled="busy" @click="dismiss">关闭回执查询</UButton>
        </div>
      </div>
      <OperatorBrandApplicationReceipt v-if="receipt?.scope === 'brand-template.apply'" :key="receipt.requestId" :receipt="receipt" />
      <UAlert v-else-if="receipt && receipt.outcome in titles" role="status" color="success" variant="soft" icon="i-lucide-check" :title="titles[receipt.outcome as keyof typeof titles]" :description="`模板 v${receipt.templateRevision}`" />
      <div class="grid min-w-0 items-start gap-6 xl:grid-cols-[minmax(16rem,1fr)_minmax(0,2fr)]">
        <section aria-label="模板目录" class="min-w-0 space-y-4 rounded-xl border border-default p-4 sm:p-5">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-base font-semibold text-highlighted">模板目录</h2>
            <UButton size="sm" type="button" color="neutral" variant="outline" icon="i-lucide-plus" :disabled="locked" @click="openEditor('new')">新建模板</UButton>
          </div>
          <ResourceState :pending="templates.pending.value" :error="templates.error.value" @retry="templates.refresh">
            <EmptyState v-if="templates.view.value && !templates.view.value.items.length" title="还没有品牌模板" />
            <ul v-else class="divide-y divide-default">
              <li v-for="item in templates.view.value?.items" :key="item.id" class="py-1">
                <UButton type="button" block color="neutral" :variant="templateId === item.id ? 'soft' : 'ghost'" :aria-pressed="templateId === item.id" :disabled="locked" class="justify-start" @click="chooseTemplate(item.id, item.headRevision, item)">
                  <span class="min-w-0 break-words text-left">{{ item.label }} <span class="text-xs text-muted">v{{ item.headRevision }} · {{ item.archivedAt ? '已归档' : '可使用' }}</span></span>
                </UButton>
              </li>
            </ul>
            <div class="flex flex-wrap gap-2">
              <UButton v-if="templateCursors.length > 1" type="button" color="neutral" variant="outline" size="sm" :disabled="locked" @click="templateCursors = templateCursors.slice(0, -1)">上一批模板</UButton>
              <UButton v-if="templates.view.value?.nextCursor" type="button" color="neutral" variant="outline" size="sm" :disabled="locked" @click="templateCursors = [...templateCursors, templates.view.value.nextCursor]">下一批模板</UButton>
            </div>
          </ResourceState>
        </section>
        <div class="min-w-0 space-y-6">
          <section v-if="editor" class="min-w-0 space-y-4 rounded-xl border border-default p-4 sm:p-5" aria-label="编辑品牌模板">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h2 class="text-base font-semibold text-highlighted">{{ editor === 'new' ? '新建品牌模板' : '发布品牌模板新版本' }}</h2>
              <UButton type="button" size="sm" color="neutral" variant="ghost" :disabled="locked" @click="editor = null">取消编辑</UButton>
            </div>
            <div v-if="editor === 'revise' && revisionBaseline === null" class="space-y-2" role="status">
              <p class="text-sm text-muted">草稿已保留。请核对当前模板版本，再决定是否将草稿作为新版本保存。</p>
              <UButton type="button" color="neutral" variant="outline" size="sm" :disabled="!head || selected?.revision !== head.headRevision || selected.archived" @click="confirmNewBaseline">使用当前版本作为基准</UButton>
            </div>
            <OperatorBrandTemplateForm :key="formEpoch" :initial="initial" :disabled="locked || editor === 'revise' && revisionBaseline === null" @save="save" />
          </section>
          <section v-if="templateId" class="min-w-0 space-y-4 rounded-xl border border-default p-4 sm:p-5" aria-label="模板版本">
            <h2 class="text-base font-semibold text-highlighted">模板版本</h2>
            <ResourceState :pending="revisions.pending.value" :error="revisions.error.value" @retry="revisions.refresh">
              <div class="flex min-w-0 flex-wrap gap-2">
                <UButton v-for="item in revisions.view.value?.items" :key="item.revision" type="button" size="sm" color="neutral" :variant="version === item.revision ? 'solid' : 'outline'" :disabled="locked" :aria-pressed="version === item.revision" @click="chooseTemplate(item.templateId, item.revision, head, true)">v{{ item.revision }} · {{ formatDate(item.createdAt) }}</UButton>
              </div>
              <div class="mt-2 flex flex-wrap gap-2">
                <UButton v-if="revisionCursors.length > 1" type="button" color="neutral" variant="outline" size="sm" :disabled="locked" @click="revisionCursors = revisionCursors.slice(0, -1)">上一批版本</UButton>
                <UButton v-if="revisions.view.value?.nextCursor" type="button" color="neutral" variant="outline" size="sm" :disabled="locked" @click="revisionCursors = [...revisionCursors, revisions.view.value.nextCursor]">下一批版本</UButton>
              </div>
            </ResourceState>
            <ResourceState :pending="detail.pending.value" :error="detail.error.value" @retry="detail.refresh">
              <div v-if="selected" class="space-y-3 border-t border-default pt-4">
                <h3 class="break-words font-semibold text-highlighted">{{ selected.label }} · v{{ selected.revision }} <UBadge v-if="selected.archived" color="neutral" variant="soft">已归档</UBadge></h3>
                <dl class="grid min-w-0 gap-3 text-sm sm:grid-cols-2">
                  <div v-for="(label, key) in templateFields" :key="key" class="min-w-0"><dt class="text-muted">{{ label }}</dt><dd class="mt-1 flex min-w-0 items-start gap-2 break-all"><span v-if="key === 'accent' && selected.brand.accent" class="mt-0.5 size-4 shrink-0 rounded border border-default" :style="{ backgroundColor: selected.brand.accent }" aria-hidden="true" />{{ field(selected.brand[key]) }}</dd></div>
                </dl>
                <div v-if="!selected.archived" class="flex flex-wrap gap-2">
                  <UButton type="button" color="neutral" variant="outline" size="sm" icon="i-lucide-pencil" :disabled="locked || !head" @click="openEditor('revise')">编辑新版本</UButton>
                  <UButton type="button" color="neutral" variant="outline" size="sm" icon="i-lucide-archive" :disabled="!archiveReady" @click="archiveConfirm = !archiveConfirm">归档模板</UButton>
                </div>
                <div v-if="archiveConfirm && !selected.archived" class="space-y-2 rounded-lg border border-default p-3">
                  <p class="text-sm text-muted">归档后仍可查看各版本，但不能再应用此模板。已应用的工作区不会因此变化。</p>
                  <UButton type="button" color="warning" variant="soft" :disabled="!archiveReady" @click="archive">确认归档 v{{ head?.headRevision }}</UButton>
                </div>
              </div>
            </ResourceState>
          </section>
          <section v-if="selected && !selected.archived" :key="`${selected.templateId}:${selected.revision}:${deep.organizationId ?? ''}:${deep.workspaceId ?? ''}`" class="min-w-0 space-y-4 rounded-xl border border-default p-4 sm:p-5" aria-label="应用模板到工作区">
            <div><h2 class="text-base font-semibold text-highlighted">应用模板到工作区</h2><p class="mt-1 text-sm text-muted">选择组织和工作区后，核对工作区设置版本。此操作会用模板 v{{ selected.revision }} 替换该工作区的品牌配置。</p></div>
            <OperatorBrandTargetPicker ref="picker" :suggested-organization-id="deep.organizationId" :suggested-workspace-id="deep.workspaceId" :disabled="locked" @selected="target = $event" />
            <UButton type="button" icon="i-lucide-panel-top" :disabled="!readyToApply" @click="apply">应用到工作区</UButton>
          </section>
          <EmptyState v-if="!templateId && !editor" title="选择一个模板查看版本" icon="i-lucide-swatch-book" />
        </div>
      </div>
    </template>
  </ConsolePage>
</template>
