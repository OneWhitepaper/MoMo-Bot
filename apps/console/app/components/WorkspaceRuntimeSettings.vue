<script setup lang="ts">
import type { SaveSettings, SettingsResponse, SettingsSection } from '@momo/platform-contracts'
import { errorStatus, platformError } from '~/utils/platform'
import { buildSettingsDraft, mergeSettingsDraft, sameSettings, settingsForm, settingsSectionLabel, settingsSections, type WorkspaceSettingsForm } from '~/utils/workspace-settings'

type Desired = NonNullable<SettingsResponse['desired']>
type Draft = { base: Desired; form: WorkspaceSettingsForm }
const props = defineProps<{
  desired: Desired; editable: SettingsSection[]; draftKey: string; pending: boolean; saving: boolean
  save: (body: SaveSettings) => Promise<SettingsResponse | null>; refresh: () => Promise<SettingsResponse | null>
}>()
const drafts = useState<Record<string, Draft>>('workspace-runtime-drafts', () => ({}))
const stored = drafts.value[props.draftKey]
const base = shallowRef<Desired>(stored?.base ?? props.desired)
const form = ref(stored ? JSON.parse(JSON.stringify(stored.form)) as WorkspaceSettingsForm : settingsForm(base.value.value))
const changed = computed(() => !sameSettings(form.value, settingsForm(base.value.value)))
const candidate = computed(() => changed.value ? buildSettingsDraft(base.value.value, form.value) : { value: base.value.value, errors: {} })
const inaccessibleChanges = computed(() => settingsSections.filter(section => !props.editable.includes(section) && !sameSettings(base.value.value[section], candidate.value.value?.[section])))
const isOutdated = computed(() => props.desired.revision !== base.value.revision)
const comparison = computed(() => isOutdated.value && candidate.value.value ? mergeSettingsDraft(base.value.value, props.desired.value, candidate.value.value) : null)
const showErrors = ref(false)
const errors = computed(() => showErrors.value ? candidate.value.errors : {})
const status = ref('')
const failure = ref('')
const compare = ref(false)
const formElement = ref<HTMLFormElement | null>(null)
let handlingSave = false
let accessible = true

watch([base, form], () => {
  if (import.meta.server) return
  if (changed.value) drafts.value[props.draftKey] = { base: base.value, form: JSON.parse(JSON.stringify(form.value)) }
  else delete drafts.value[props.draftKey]
}, { deep: true, flush: 'sync' })
watch(() => props.desired, next => {
  if (!changed.value && !handlingSave && isOutdated.value) reset(next)
}, { flush: 'sync' })
onScopeDispose(() => { accessible = false })

function reset(next: Desired, draft = next.value) {
  base.value = next
  form.value = settingsForm(draft)
  showErrors.value = false
  failure.value = ''
  compare.value = false
}
function discard() { reset(props.desired); status.value = '已舍弃草稿。' }
function rebase() {
  if (!comparison.value || props.pending || props.saving) return
  reset(props.desired, comparison.value.value)
  status.value = changed.value ? '草稿已合并。请核对后保存。' : '草稿与当前设置一致。'
}

async function submit() {
  if (!changed.value || props.saving || props.pending || isOutdated.value || inaccessibleChanges.value.length) return
  status.value = ''
  failure.value = ''
  showErrors.value = true
  const value = candidate.value.value
  if (!value) {
    await nextTick()
    formElement.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
    return
  }
  handlingSave = true
  const body = { expectedRevision: base.value.revision, value }
  try {
    const answer = await props.save(body)
    if (!accessible || !answer?.desired) return
    reset(answer.desired)
    status.value = '设置已保存。'
  } catch (error) {
    if (!accessible) return
    const httpStatus = errorStatus(error)
    const committedMayBeUnknown = httpStatus === undefined || httpStatus >= 500
    const canRecheck = committedMayBeUnknown || httpStatus === 401 || httpStatus === 403 || httpStatus === 404 || httpStatus === 409
    const latest = canRecheck ? await props.refresh() : null
    if (!accessible) return
    if (latest?.desired && sameSettings(body.value, latest.desired.value)) {
      reset(latest.desired)
      status.value = '已核对平台设置，保存成功。'
    } else {
      failure.value = committedMayBeUnknown ? '未能确认保存结果。草稿已保留，请重新查看当前设置。' : platformError(error)
    }
  } finally { handlingSave = false }
}
</script>

<template>
  <form ref="formElement" novalidate class="min-w-0 space-y-6" @submit.prevent="submit">
    <UAlert v-if="!editable.length" color="neutral" variant="soft" icon="i-lucide-lock" title="目前只能查看设置" description="当前工作区未启用可编辑功能，或运行状态不允许修改。" />
    <WorkspaceBrandSettings v-model="form.brand" :errors="errors" :disabled="saving || !editable.includes('brand')" />
    <section class="min-w-0 space-y-4 border-t border-default pt-5" aria-labelledby="workspace-budget-title">
      <div>
        <h2 id="workspace-budget-title" class="text-base font-semibold text-highlighted">月度预算</h2>
        <p class="mt-1 text-sm text-muted">按 UTC 自然月合计已报告和估算的美元成本，未知成本不计入。达到上限后，新的手动和自动任务将停止；已开始的调用仍可能超出上限。</p>
      </div>
      <div class="grid gap-4 sm:grid-cols-2">
        <UFormField label="每月上限（USD）" name="monthlyUsd" :error="errors.monthlyUsd" description="留空时不指定上限；填 0 会明确关闭上限，以运行环境确认为准。">
          <UInput v-model="form.budgets.monthlyUsd" maxlength="30" inputmode="decimal" class="w-full tabular-nums" :disabled="saving || !editable.includes('budgets')" />
        </UFormField>
        <UFormField label="提醒阈值（%）" name="warnAtPercent" :error="errors.warnAtPercent" description="留空时使用运行环境的默认提醒阈值。">
          <UInput v-model="form.budgets.warnAtPercent" maxlength="3" inputmode="numeric" class="w-full tabular-nums" :disabled="saving || !editable.includes('budgets')" />
        </UFormField>
      </div>
    </section>
    <WorkspacePriceSettings v-model="form.billing" :errors="errors" :disabled="saving || !editable.includes('billing')" />
    <div class="space-y-3 border-t border-default pt-5">
      <UAlert v-if="isOutdated" color="warning" variant="soft" icon="i-lucide-git-compare" title="平台上的设置已更新" description="草稿已保留。请比较后重新保存，或舍弃草稿并使用当前版本。">
        <template #actions><UButton type="button" variant="outline" color="neutral" size="sm" :aria-expanded="compare" @click="compare = !compare">{{ compare ? '收起比较' : '比较设置' }}</UButton></template>
      </UAlert>
      <div v-if="isOutdated && compare" class="space-y-3 rounded-lg border border-default p-4 text-sm">
        <div class="flex flex-wrap gap-x-5 gap-y-1"><span>草稿基于版本 {{ base.revision }}</span><span>平台当前版本 {{ desired.revision }}</span></div>
        <dl v-if="comparison" class="grid gap-x-4 gap-y-1 sm:grid-cols-[max-content_1fr]">
          <template v-for="section in settingsSections" :key="section">
            <dt class="font-medium text-highlighted">{{ settingsSectionLabel[section] }}</dt>
            <dd class="text-muted">{{ comparison.conflicts.includes(section) ? '两边均有不同修改，合并将保留草稿' : sameSettings(base.value[section], candidate.value?.[section]) ? '使用平台当前设置' : '保留草稿设置' }}</dd>
          </template>
        </dl>
        <p v-else class="text-muted">完成草稿中的无效字段后，可以合并；也可以舍弃草稿。</p>
        <UButton v-if="comparison" type="button" color="neutral" variant="outline" size="sm" :disabled="pending || saving" @click="rebase">{{ comparison.conflicts.length ? '保留冲突项中的草稿' : '合并当前版本' }}</UButton>
      </div>
      <UAlert v-if="changed && candidate.value && inaccessibleChanges.length" color="warning" variant="soft" title="草稿含有当前不可编辑的设置" :description="`${inaccessibleChanges.map(section => settingsSectionLabel[section]).join('、')}的编辑权限已变化。`" />
      <UAlert v-if="failure || errors.form" role="alert" color="error" variant="soft" title="暂未保存" :description="failure || errors.form" />
      <p v-if="status" role="status" class="text-sm text-muted">{{ status }}</p>
      <div v-if="changed || editable.length" class="flex flex-wrap items-center gap-3">
        <UButton type="submit" :loading="saving" :disabled="!changed || pending || isOutdated || !!(candidate.value && inaccessibleChanges.length)">保存设置</UButton>
        <UButton v-if="changed" type="button" color="neutral" variant="ghost" :disabled="saving" @click="discard">舍弃草稿</UButton>
      </div>
    </div>
  </form>
</template>
