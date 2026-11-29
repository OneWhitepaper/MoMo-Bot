<script setup lang="ts">
import type { FleetAccountAction, FleetRegistrationTarget } from '@momo/platform-contracts'
import { operatorBase, operatorUuid } from '~/utils/operator-console'
import { fleetActionLabels, fleetJobPresentation, fleetRegistrationConfirmation, fleetRegistrationIntent, fleetRegistrationReceipt, fleetRegistrationStoragePrefix, fleetRegistrationTarget, parseFleetRegistrationIntent } from '~/utils/operator-fleet'
import { errorStatus, platformError, workspaceLabels } from '~/utils/platform'

type Intent = NonNullable<ReturnType<typeof parseFleetRegistrationIntent>>
type Receipt = NonNullable<ReturnType<typeof fleetRegistrationReceipt>>
const { session, scopedOidc, organization, request, invalidateOperatorSession } = usePlatform()
const actor = computed(() => !scopedOidc.value && session.value?.platformOperator === true ? session.value.user.id : null)
const scope = computed(() => actor.value ? `${fleetRegistrationStoragePrefix}${actor.value}:${organization.value?.id ?? '-'}` : null)
const workspaceInput = ref('')
const invalid = ref(false)
const lookup = shallowRef<{ scope: string; workspaceId: string } | null>(null)
const workspaceId = computed(() => lookup.value?.scope === scope.value ? lookup.value?.workspaceId : undefined)
const endpoint = computed(() => workspaceId.value ? `${operatorBase}/fleet/targets/${workspaceId.value}` : null)
const { view, pending, error, refresh } = useOperatorResource<unknown>(endpoint)
const target = computed(() => workspaceId.value ? fleetRegistrationTarget(view.value, workspaceId.value) : null)
const unavailable = computed(() => errorStatus(error.value) === 404 || view.value !== null && !target.value)
const intent = shallowRef<Intent | null>(null)
const receipt = shallowRef<Receipt | null>(null)
const busy = ref(false)
const message = ref('')
const confirmation = shallowRef<{ action: FleetAccountAction; target: FleetRegistrationTarget } | null>(null)
const confirmedName = ref('')
const mayConfirm = computed(() => confirmation.value != null && (confirmation.value.action !== 'purge' || confirmedName.value === confirmation.value.target.workspace.name))
const cancelArea = useTemplateRef<HTMLElement>('cancelArea')
const feedback = useTemplateRef<HTMLElement>('feedback')
let trigger: HTMLElement | null = null
let operation: AbortController | undefined
let mounted = false

function restore() {
  if (!mounted || !scope.value) return
  try { intent.value = parseFleetRegistrationIntent(sessionStorage.getItem(scope.value)) } catch { return }
  if (intent.value) {
    workspaceInput.value = intent.value.workspaceId
    lookup.value = { scope: scope.value, workspaceId: intent.value.workspaceId }
  }
}

watch(scope, () => {
  operation?.abort()
  operation = undefined
  lookup.value = null
  workspaceInput.value = ''
  invalid.value = false
  confirmation.value = null
  confirmedName.value = ''
  trigger = null
  intent.value = null
  receipt.value = null
  busy.value = false
  message.value = ''
  restore()
}, { flush: 'sync' })
onMounted(() => { mounted = true; restore() })
onScopeDispose(() => { mounted = false; operation?.abort() })

function findWorkspace() {
  const key = scope.value
  if (!key || busy.value) return
  const id = workspaceInput.value.trim().toLowerCase()
  invalid.value = !operatorUuid(id)
  if (invalid.value || intent.value && intent.value.workspaceId !== id) return
  receipt.value = null
  message.value = ''
  if (workspaceId.value === id) void refresh()
  else lookup.value = { scope: key, workspaceId: id }
}

function startConfirmation(action: FleetAccountAction, event: MouseEvent) {
  if (!target.value?.allowedActions.includes(action) || intent.value || busy.value) return
  trigger = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  confirmedName.value = ''
  confirmation.value = { action, target: target.value }
}

function closeConfirmation() {
  confirmation.value = null
  confirmedName.value = ''
}

function focusCancel(event: Event) {
  const cancel = cancelArea.value?.querySelector('button')
  if (cancel) { event.preventDefault(); cancel.focus() }
}

function restoreFocus(event: Event) {
  event.preventDefault()
  if (trigger?.isConnected) trigger.focus()
  else feedback.value?.focus()
  trigger = null
}

function confirmRegistration() {
  const selected = confirmation.value
  if (!selected || target.value !== selected.target || !mayConfirm.value || intent.value || busy.value) return
  const next = fleetRegistrationIntent(selected.target, selected.action, crypto.randomUUID(), confirmedName.value)
  closeConfirmation()
  if (next) void send(next)
}

function retryRegistration() {
  if (intent.value) void send(intent.value)
}

async function send(next: Intent) {
  const key = scope.value, userId = actor.value, selected = target.value
  if (!key || !userId || busy.value) return
  if (intent.value ? next !== intent.value : !selected || selected.workspace.id !== next.workspaceId || selected.host.id !== next.hostId
    || !selected.allowedActions.includes(next.action)) return
  try { sessionStorage.setItem(key, next.body) }
  catch { message.value = '浏览器无法保存请求。启用会话存储后再登记。'; return }
  const controller = operation = new AbortController()
  const isCurrent = () => operation === controller && !controller.signal.aborted && scope.value === key
  const clearIntent = () => {
    intent.value = null
    try { sessionStorage.removeItem(key) } catch {}
  }
  intent.value = next
  busy.value = true
  message.value = ''
  try {
    const response = await request.raw(`${operatorBase}/fleet/jobs`, { method: 'POST', body: next.body, retry: 0,
      credentials: 'same-origin', headers: { 'content-type': 'application/json' }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) })
    if (!isCurrent()) return
    const job = response.status === 202 && fleetRegistrationReceipt(next, response._data)
    if (!job) throw new Error('Fleet registration receipt did not match')
    clearIntent()
    receipt.value = job
  } catch (failure) {
    if (!isCurrent()) return
    const status = errorStatus(failure)
    if (status === 401 || status === 403) { invalidateOperatorSession(userId, status); return }
    if (status === 400 || status === 409 || status === 413) {
      clearIntent()
      message.value = platformError(failure, '无法登记任务。请重新查找工作区。')
      if (status === 409) void refresh()
    } else {
      message.value = status === 404 ? '登记服务当前不可用。恢复后可重试原请求。' : ''
    }
  } finally {
    if (isCurrent()) { operation = undefined; busy.value = false }
  }
}
</script>

<template>
  <section v-if="actor" class="space-y-4 rounded-lg border border-default p-4" aria-labelledby="fleet-registration-title">
    <h2 id="fleet-registration-title" class="font-semibold text-highlighted">工作区主机操作</h2>
    <form class="flex flex-wrap items-start gap-3" @submit.prevent="findWorkspace">
      <UFormField label="工作区 ID" :error="invalid ? '请输入有效的工作区 ID。' : undefined" class="w-full max-w-md">
        <UInput v-model="workspaceInput" :disabled="Boolean(intent)" type="text" maxlength="64" autocomplete="off" spellcheck="false" class="w-full" @update:model-value="invalid = false" />
      </UFormField>
      <UButton type="submit" color="neutral" variant="outline" icon="i-lucide-search" class="mt-6" :disabled="busy" :loading="pending">查找工作区</UButton>
    </form>
    <ResourceState :pending="pending" :error="unavailable ? null : error" @retry="refresh">
      <EmptyState v-if="unavailable" title="找不到可操作的工作区" description="请核对工作区 ID，或稍后再查。" />
      <div v-else-if="target" class="space-y-4">
        <dl class="grid min-w-0 gap-4 border-t border-default pt-4 text-sm sm:grid-cols-2">
          <div><dt class="text-muted">工作区</dt><dd class="break-words font-medium text-highlighted" dir="auto">{{ target.workspace.name }}</dd></div>
          <div><dt class="text-muted">所属组织</dt><dd class="break-words" dir="auto">{{ target.workspace.organizationName }}</dd></div>
          <div><dt class="text-muted">所属主机</dt><dd class="break-words" dir="auto">{{ target.host.name }}</dd></div>
          <div><dt class="text-muted">当前工作区状态</dt><dd>{{ workspaceLabels[target.workspace.status] }}</dd></div>
        </dl>
        <template v-if="!intent && !receipt">
          <div v-if="target.allowedActions.length" class="flex flex-wrap gap-2">
            <UButton v-for="action in target.allowedActions" :key="action" type="button" :color="action === 'purge' ? 'error' : 'neutral'" variant="outline" @click="startConfirmation(action, $event)">{{ fleetActionLabels[action] }}…</UButton>
          </div>
          <p v-else class="text-sm text-muted">此工作区目前没有可登记的主机操作。</p>
        </template>
      </div>
    </ResourceState>
    <div v-show="intent || receipt || message" ref="feedback" tabindex="-1" class="space-y-3 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
      <template v-if="receipt">
        <p role="status" class="text-sm text-highlighted">已取得登记记录：{{ fleetJobPresentation(receipt).status }}。</p>
        <p class="break-all font-mono text-xs text-muted">{{ receipt.id }}</p>
        <UButton :to="`/operations/fleet/jobs/${receipt.id}`" color="neutral" variant="outline" icon="i-lucide-arrow-right">查看任务详情</UButton>
      </template>
      <template v-else-if="intent">
        <p role="status" class="text-sm text-muted">{{ busy ? '正在登记…' : message || '登记结果尚未确认。重试会核对同一次登记。' }}</p>
        <UButton v-if="!busy" type="button" color="neutral" variant="outline" @click="retryRegistration">重试原请求</UButton>
      </template>
      <p v-else-if="message" role="status" class="text-sm text-muted">{{ message }}</p>
    </div>
    <UModal :open="Boolean(confirmation)" :title="confirmation ? fleetActionLabels[confirmation.action] : '确认主机操作'" :close="false"
      :content="{ onOpenAutoFocus: focusCancel, onCloseAutoFocus: restoreFocus }" @update:open="open => { if (!open) closeConfirmation() }">
      <template #body>
        <div v-if="confirmation" class="space-y-4 text-sm">
          <p class="break-words">工作区「<bdi>{{ confirmation.target.workspace.name }}</bdi>」 · <bdi>{{ confirmation.target.workspace.organizationName }}</bdi> · <bdi>{{ confirmation.target.host.name }}</bdi></p>
          <p>{{ fleetRegistrationConfirmation[confirmation.action] }}</p>
          <UFormField v-if="confirmation.action === 'purge'" label="输入完整工作区名称" required>
            <UInput v-model="confirmedName" type="text" dir="auto" autocomplete="off" spellcheck="false" class="w-full" />
          </UFormField>
        </div>
      </template>
      <template #footer>
        <div ref="cancelArea" class="flex w-full flex-wrap justify-end gap-2">
          <UButton type="button" color="neutral" variant="ghost" @click="closeConfirmation">取消</UButton>
          <UButton v-if="confirmation" type="button" :color="confirmation.action === 'purge' ? 'error' : 'primary'" :disabled="!mayConfirm" @click="confirmRegistration">确认登记</UButton>
        </div>
      </template>
    </UModal>
  </section>
</template>
