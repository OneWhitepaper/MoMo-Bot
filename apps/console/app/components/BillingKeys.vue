<script setup lang="ts">
import type { BillingAccountSummary, BillingKey, BillingKeyDelivery, BillingKeyInput, BillingKeyPage, BillingKeyRevocation, BillingModelPage, BillingOperation, BillingOperationResponse, BillingOperationsResponse } from '@momo/platform-contracts'
import { copyDelivery, createRequestScope, formatQuota, keyDraftError, operationLabel, parseKeyIntent } from '~/utils/billing'
import { errorStatus, formatDate, platformError } from '~/utils/platform'
const props = defineProps<{ account: BillingAccountSummary; models: BillingModelPage | null; canManage: boolean }>()
const emit = defineEmits<{ accessError: [error: unknown] }>()
const { request, session } = usePlatform()
const accountRef = computed(() => props.account)
const keyCursors = ref<string[]>([''])
const keyPageIndex = ref(0)
const keyQuery = computed(() => ({ limit: 100, cursor: keyCursors.value[keyPageIndex.value] ?? '' }))
const keys = useBillingResource<BillingKeyPage>('keys', accountRef, '/keys', keyQuery)
const operations = useBillingResource<BillingOperationsResponse>('operations', accountRef, '/operations')
await Promise.all([keys.ready, operations.ready])
const formOpen = ref(false)
const name = ref('')
const selectedModels = ref<string[]>([])
const quota = ref('')
const expiresAt = ref('')
const intent = shallowRef<BillingKeyInput | null>(null)
const busy = ref('')
const message = ref('')
const delivery = shallowRef<(BillingKeyDelivery & { operationId: string }) | null>(null)
const deliveryMessage = ref('')
const scope = createRequestScope()
const deliveryScope = createRequestScope()
const deliveryTarget = shallowRef<{ operationId: string; keyId?: string } | null>(null)
let expiryTimer: ReturnType<typeof setTimeout> | undefined
const path = computed(() => `/api/platform/v1/billing-accounts/${encodeURIComponent(props.account.id)}`)
const storageKey = computed(() => `momo:key-intent:${session.value?.user.id ?? 'none'}:${props.account.id}`)
const keyLabels = { active: '已启用', inactive: '已停用', revocation_pending: '等待确认撤销', revoked: '已确认撤销' }
const availableModels = computed(() => props.models?.items.map(model => ({ label: model.name, value: model.id })) ?? [])

function clearDelivery() {
  deliveryScope.invalidate()
  delivery.value = null
  deliveryMessage.value = ''
  if (expiryTimer) clearTimeout(expiryTimer)
  expiryTimer = undefined
  if (busy.value === 'copy') busy.value = ''
}
function finishDelivery(outcome: string) {
  clearDelivery()
  deliveryMessage.value = outcome
}
function reconcileDeliveryMetadata(result?: BillingOperation) {
  const target = deliveryTarget.value
  if (!target) return
  const operation = result?.id === target.operationId ? result : operations.data.value?.operations.find(item => item.id === target.operationId)
  const key = keys.data.value?.items.find(item => item.id === target.keyId)
  if (key?.status === 'revoked' || operation?.deliveryStatus === 'revoked') finishDelivery('密钥已确认撤销。')
  else if (key?.status === 'revocation_pending' || operation?.deliveryStatus === 'revocation_pending') finishDelivery('密钥等待确认撤销，已清除本次交付。')
  else if (operation?.deliveryStatus === 'acknowledged') finishDelivery('密钥交付已确认。')
  else if (operation?.deliveryStatus === 'unavailable' || operation?.status === 'failed') finishDelivery('密钥交付已不可用。')
  else if (key?.status === 'inactive') finishDelivery('密钥已停用，已清除本次交付。')
}
watch(() => [keys.data.value, operations.data.value], () => reconcileDeliveryMetadata(), { flush: 'sync' })
function clearTransient() {
  scope.invalidate()
  deliveryTarget.value = null
  clearDelivery()
  message.value = ''
  busy.value = ''
  formOpen.value = false
}
watch(() => [props.account.id, props.canManage, session.value?.user.id], clearTransient, { flush: 'sync' })
onBeforeUnmount(clearTransient)
watch(() => [keys.error.value, operations.error.value], errors => {
  const denied = errors.find(error => [401, 403, 404].includes(errorStatus(error) ?? 0))
  if (denied) { clearTransient(); emit('accessError', denied) }
})
onMounted(() => {
  try { intent.value = parseKeyIntent(sessionStorage.getItem(storageKey.value)) } catch {}
})

function saveIntent(value: BillingKeyInput | null) {
  intent.value = value
  try {
    if (value) sessionStorage.setItem(storageKey.value, JSON.stringify(value))
    else sessionStorage.removeItem(storageKey.value)
  } catch {}
}
function fail(reason: unknown) {
  message.value = platformError(reason, '无法确认操作结果，请恢复这次操作或刷新查看。')
  if ([401, 403, 404].includes(errorStatus(reason) ?? 0)) {
    clearDelivery()
    emit('accessError', reason)
  }
}
function nextKeys() {
  const cursor = keys.data.value?.nextCursor
  if (!cursor || keys.pending.value) return
  keyCursors.value = [...keyCursors.value.slice(0, keyPageIndex.value + 1), cursor]
  keyPageIndex.value++
}
async function refresh() {
  await Promise.all([keys.refresh(), operations.refresh()])
}
async function createKey() {
  if (busy.value || !props.canManage) return
  message.value = ''
  if (!intent.value) {
    const expiration = new Date(expiresAt.value)
    const validation = keyDraftError({ name: name.value, models: selectedModels.value, quota: quota.value, expiresAt: expiresAt.value })
    if (validation) { message.value = validation; return }
    saveIntent({ operationId: crypto.randomUUID(), name: name.value.trim(), models: [...selectedModels.value], quota: quota.value, expiresAt: expiration.toISOString() })
  }
  const input = intent.value!
  const current = scope.capture()
  const base = path.value
  busy.value = 'create'
  try {
    const result = await request<BillingOperationResponse>(`${base}/keys`, { method: 'POST', body: input, retry: 0 })
    if (!current()) return
    saveIntent(null)
    formOpen.value = false
    name.value = ''; selectedModels.value = []; quota.value = ''; expiresAt.value = ''
    message.value = result.operation.status === 'pending' ? '创建结果正在核对。请在操作记录中恢复，避免重复创建。' : ''
    await refresh()
  } catch (reason) {
    if (current()) {
      if (errorStatus(reason) === 400) {
        name.value = input.name; selectedModels.value = [...input.models]; quota.value = input.quota
        formOpen.value = true
        saveIntent(null)
      }
      fail(reason)
    }
  } finally { if (current()) busy.value = '' }
}
async function recoverIntent() {
  if (!intent.value || busy.value) return
  const current = scope.capture()
  const base = path.value
  const id = intent.value.operationId
  busy.value = 'recover-intent'
  message.value = ''
  try {
    await request<BillingOperationResponse>(`${base}/operations/${encodeURIComponent(id)}`)
    if (!current()) return
    saveIntent(null)
    formOpen.value = false
    await refresh()
  } catch (reason) {
    if (!current()) return
    if (errorStatus(reason) === 404) {
      busy.value = ''
      await createKey()
    } else fail(reason)
  } finally { if (current()) busy.value = '' }
}
async function reconcile(operation: BillingOperation) {
  if (busy.value || !props.canManage) return
  const current = scope.capture()
  busy.value = operation.id
  message.value = ''
  try {
    const result = await request<BillingOperationResponse>(`${path.value}/operations/${encodeURIComponent(operation.id)}`)
    if (current()) { reconcileDeliveryMetadata(result.operation); await refresh() }
  } catch (reason) { if (current()) fail(reason) }
  finally { if (current()) busy.value = '' }
}
async function receive(operation: BillingOperation) {
  if (busy.value || !props.canManage) return
  const current = scope.capture()
  busy.value = operation.id
  message.value = ''
  clearDelivery()
  deliveryTarget.value = { operationId: operation.id }
  const currentDelivery = deliveryScope.capture()
  try {
    const result = await request<BillingKeyDelivery>(`${path.value}/operations/${encodeURIComponent(operation.id)}/delivery`, { method: 'POST', body: {}, retry: 0 })
    if (!current() || !currentDelivery()) return
    const remaining = Date.parse(result.expiresAt) - Date.now()
    if (remaining <= 0 || !Number.isFinite(remaining)) {
      deliveryMessage.value = '密钥交付窗口已过期。请确认撤销旧密钥后重新创建。'
      return
    }
    deliveryTarget.value = { operationId: operation.id, keyId: result.keyId }
    delivery.value = { ...result, operationId: operation.id }
    reconcileDeliveryMetadata()
    if (!delivery.value) return
    expiryTimer = setTimeout(() => {
      finishDelivery('密钥交付窗口已过期。请确认撤销旧密钥后重新创建。')
    }, remaining)
  } catch (reason) { if (current()) { fail(reason); await operations.refresh() } }
  finally { if (current()) busy.value = '' }
}
async function copyAndAcknowledge() {
  const delivered = delivery.value
  if (!delivered || busy.value || !props.canManage) return
  const current = scope.capture()
  const currentDelivery = deliveryScope.capture()
  const base = path.value
  busy.value = 'copy'
  deliveryMessage.value = ''
  const result = await copyDelivery({
    copy: () => navigator.clipboard.writeText(delivered.secret),
    acknowledge: () => request(`${base}/operations/${encodeURIComponent(delivered.operationId)}/acknowledge`, { method: 'POST', body: {}, retry: 0 }),
    isCurrent: () => current() && currentDelivery() && Date.parse(delivered.expiresAt) > Date.now(),
  })
  if (result.status === 'stale') return
  if (result.status === 'copied') {
    finishDelivery('密钥已复制，交付已确认。')
    await operations.refresh()
  } else if (result.status === 'copy_failed') {
    deliveryMessage.value = '复制失败，密钥仍可在有效期内领取。请重试复制。'
  } else {
    deliveryMessage.value = '密钥已复制，交付确认尚未完成。请再次复制并确认。'
    if ([401, 403, 404].includes(errorStatus(result.error) ?? 0)) { clearDelivery(); emit('accessError', result.error) }
  }
  if (current()) busy.value = ''
}
async function revoke(key: BillingKey) {
  if (busy.value || !props.canManage || key.status === 'revoked') return
  const current = scope.capture()
  busy.value = key.id
  message.value = ''
  if (delivery.value?.keyId === key.id) clearDelivery()
  try {
    const result = await request<BillingKeyRevocation>(`${path.value}/keys/${encodeURIComponent(key.id)}`, { method: 'DELETE', retry: 0 })
    if (!current()) return
    message.value = result.status === 'revoked' ? '网关已确认撤销此密钥。' : '撤销已提交，等待网关确认。此时不能视为已经失效。'
    await refresh()
  } catch (reason) { if (current()) fail(reason) }
  finally { if (current()) busy.value = '' }
}
</script>

<template>
  <section class="space-y-4" aria-labelledby="key-title">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h2 id="key-title" class="text-base font-semibold text-highlighted">API 密钥</h2>
      <div class="flex gap-2"><UButton color="neutral" variant="ghost" :disabled="!!busy" @click="refresh">刷新密钥</UButton><UButton :disabled="!!intent || !availableModels.length || !!busy" icon="i-lucide-plus" @click="formOpen = !formOpen">创建密钥</UButton></div>
    </div>
    <p class="text-sm text-muted">密钥仅能由创建者在交付窗口内领取。复制成功后确认交付。</p>
    <UAlert v-if="message" color="neutral" variant="soft" :description="message" />
    <UAlert v-if="intent" color="warning" variant="soft" title="有一次创建尚未确认" :description="`密钥：${intent.name}。恢复会使用原操作 ID。`">
      <template #actions><UButton color="warning" variant="outline" :loading="!!busy" @click="recoverIntent">恢复这次创建</UButton></template>
    </UAlert>
    <form v-if="formOpen && !intent" class="grid gap-5 rounded-xl border border-default p-5 sm:grid-cols-2" @submit.prevent="createKey">
      <UFormField label="密钥名称" description="最多 50 字节，中文通常占 3 字节。" required><UInput v-model="name" required maxlength="50" autocomplete="off" class="w-full" /></UFormField>
      <UFormField label="额度上限（原生 quota）" required><UInput v-model="quota" required inputmode="numeric" pattern="[1-9][0-9]{0,9}" placeholder="1–2147483647" class="w-full" /></UFormField>
      <UFormField label="允许模型" required><USelect v-model="selectedModels" multiple :items="availableModels" placeholder="选择允许使用的模型" class="w-full" /></UFormField>
      <UFormField label="有效期至（本地时间）" required><UInput v-model="expiresAt" type="datetime-local" required class="w-full" /></UFormField>
      <div class="flex justify-end gap-2 sm:col-span-2"><UButton color="neutral" variant="ghost" @click="formOpen = false">收起</UButton><UButton type="submit" :loading="busy === 'create'">创建并记录操作</UButton></div>
    </form>
    <section v-if="delivery" class="space-y-3 rounded-xl border border-default p-5" aria-label="临时密钥交付">
      <p class="text-sm font-medium text-highlighted">临时密钥 · {{ formatDate(delivery.expiresAt) }}前可领取</p>
      <label for="key-secret" class="sr-only">本次交付的 API 密钥</label>
      <input id="key-secret" :value="delivery.secret" readonly autocomplete="off" spellcheck="false" class="w-full rounded-lg border border-default bg-default p-3 font-mono text-sm text-highlighted" />
      <UButton icon="i-lucide-copy" :loading="busy === 'copy'" :disabled="!!busy && busy !== 'copy'" @click="copyAndAcknowledge">复制并确认交付</UButton>
    </section>
    <p v-if="deliveryMessage" role="status" class="text-sm text-muted">{{ deliveryMessage }}</p>
    <ResourceState :pending="keys.pending.value" :error="keys.error.value" @retry="keys.refresh()">
      <p v-if="keys.data.value?.status !== 'ready'" class="text-sm text-muted">密钥列表暂不可读取。</p>
      <div v-else-if="keys.data.value.items.length" class="console-table-wrap"><table class="console-table">
        <thead><tr><th scope="col">密钥</th><th scope="col">状态</th><th scope="col">剩余 / 已用 quota</th><th scope="col">有效期至</th><th scope="col">允许模型</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead>
        <tbody><tr v-for="key in keys.data.value.items" :key="key.id"><td><p class="font-medium text-highlighted">{{ key.name }}</p><p class="font-mono text-xs text-muted" aria-label="密钥已隐藏">••••••••</p></td><td>{{ keyLabels[key.status] }}</td><td class="tabular-nums">{{ formatQuota(key.remainingQuota) }} / {{ formatQuota(key.usedQuota) }}<p v-if="key.quotaSource === 'persisted' || key.usedQuotaSource === 'persisted'" class="text-xs text-muted">数据库快照可能延迟</p></td><td>{{ formatDate(key.expiresAt) }}</td><td class="max-w-64 truncate" :title="key.models.join('、')">{{ key.models.join('、') }}</td><td class="actions"><UButton v-if="key.status !== 'revoked'" color="error" variant="ghost" size="sm" :loading="busy === key.id" :disabled="!!busy && busy !== key.id" :aria-label="`撤销 ${key.name}`" @click="revoke(key)">{{ key.status === 'revocation_pending' ? '重试撤销' : '撤销' }}</UButton></td></tr></tbody>
      </table></div>
      <p v-else class="py-5 text-sm text-muted">尚未创建密钥。</p>
      <nav v-if="keyPageIndex > 0 || keys.data.value?.nextCursor" class="flex items-center justify-between gap-3" aria-label="密钥分页"><UButton color="neutral" variant="outline" size="sm" :disabled="keyPageIndex === 0" @click="keyPageIndex--">上一页密钥</UButton><p class="text-sm text-muted">第 {{ keyPageIndex + 1 }} 页</p><UButton color="neutral" variant="outline" size="sm" :disabled="!keys.data.value?.nextCursor" @click="nextKeys">下一页密钥</UButton></nav>
    </ResourceState>
    <section class="space-y-3" aria-labelledby="operations-title">
      <h3 id="operations-title" class="text-sm font-medium text-highlighted">我的操作记录</h3>
      <ResourceState :pending="operations.pending.value" :error="operations.error.value" @retry="operations.refresh()">
        <ul v-if="operations.data.value?.operations.length" class="divide-y divide-default">
          <li v-for="operation in operations.data.value.operations" :key="operation.id" class="flex flex-wrap items-center justify-between gap-3 py-3">
            <div class="min-w-0"><p class="text-sm text-highlighted">{{ operation.kind === 'activate' ? '启用模型服务' : '创建密钥' }} · {{ operationLabel(operation) }}</p><p class="text-xs text-muted">{{ formatDate(operation.createdAt) }}</p></div>
            <div class="flex gap-2"><UButton v-if="operation.kind === 'create_key' && operation.status === 'succeeded' && operation.deliveryStatus === 'available'" color="neutral" variant="outline" size="sm" :disabled="!!busy" @click="receive(operation)">领取密钥</UButton><UButton v-if="operation.status === 'pending' || (operation.kind === 'create_key' && operation.deliveryStatus !== 'acknowledged' && operation.deliveryStatus !== 'revoked')" color="neutral" variant="ghost" size="sm" :loading="busy === operation.id" :disabled="!!busy && busy !== operation.id" @click="reconcile(operation)">检查结果</UButton></div>
          </li>
        </ul>
        <p v-else class="text-sm text-muted">暂无操作记录。</p>
      </ResourceState>
    </section>
  </section>
</template>
