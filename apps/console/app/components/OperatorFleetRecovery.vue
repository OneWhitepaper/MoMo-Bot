<script setup lang="ts">
import type { FleetJobSummary } from '@momo/platform-contracts'
import { operatorBase } from '~/utils/operator-console'
import { fleetJobPresentation, fleetRegistrationStoragePrefix } from '~/utils/operator-fleet'
import { fleetRecoveryIntent, fleetRecoveryReceipt, parseFleetRecoveryIntent } from '~/utils/operator-fleet-recovery'
import { errorStatus } from '~/utils/platform'

const props = defineProps<{ job: FleetJobSummary }>()
type Intent = NonNullable<ReturnType<typeof parseFleetRecoveryIntent>>
type Receipt = NonNullable<ReturnType<typeof fleetRecoveryReceipt>>
const { session, scopedOidc, organization, request, invalidateOperatorSession } = usePlatform()
const actor = computed(() => !scopedOidc.value && session.value?.platformOperator === true ? session.value.user.id : null)
const scope = computed(() => actor.value ? `${fleetRegistrationStoragePrefix}recovery:${actor.value}:${organization.value?.id ?? '-'}:${props.job.id}` : null)
const intent = shallowRef<Intent | null>(null)
const receipt = shallowRef<Receipt | null>(null)
const busy = ref(false)
const message = ref('')
const refusedJob = shallowRef<FleetJobSummary | null>(null)
const refused = computed(() => refusedJob.value === props.job)
const available = computed(() => !refused.value && fleetRecoveryIntent(props.job, props.job.id) !== null)
let mounted = false
let operation: AbortController | undefined

function restore() {
  if (!mounted || !scope.value || refused.value) return
  try { intent.value = parseFleetRecoveryIntent(sessionStorage.getItem(scope.value), props.job) } catch {}
}

watch(scope, () => {
  operation?.abort()
  operation = undefined
  intent.value = null
  receipt.value = null
  busy.value = false
  message.value = ''
  restore()
}, { flush: 'sync' })
onMounted(() => { mounted = true; restore() })
onScopeDispose(() => { mounted = false; operation?.abort() })

function register() {
  if (!actor.value || refused.value) return
  const next = intent.value ?? fleetRecoveryIntent(props.job, crypto.randomUUID())
  if (next) void send(next)
}

async function send(next: Intent) {
  const key = scope.value, userId = actor.value, job = props.job
  if (!key || !userId || busy.value || intent.value && next !== intent.value || !intent.value && !available.value) return
  try { sessionStorage.setItem(key, next.body) }
  catch { message.value = '浏览器无法保存请求。启用会话存储后再登记。'; return }
  const controller = operation = new AbortController()
  const current = () => operation === controller && !controller.signal.aborted && scope.value === key
  const clear = () => { intent.value = null; try { sessionStorage.removeItem(key) } catch {} }
  intent.value = next
  busy.value = true
  message.value = ''
  try {
    const response = await request.raw(`${operatorBase}/fleet/jobs`, { method: 'POST', body: next.body, retry: 0,
      credentials: 'same-origin', headers: { 'content-type': 'application/json' }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) })
    if (!current()) return
    const result = response.status === 202 && fleetRecoveryReceipt(next, response._data)
    if (!result) throw new Error('Fleet recovery receipt did not match')
    clear()
    receipt.value = result
  } catch (failure) {
    if (!current()) return
    const status = errorStatus(failure)
    if (status === 401 || status === 403) { invalidateOperatorSession(userId, status); return }
    if (status === 400 || status === 409 || status === 413) {
      clear()
      refusedJob.value = job
    } else message.value = status === 404 ? '登记服务当前不可用。恢复后可重试原请求。' : '登记结果尚未确认。重试会核对同一次登记。'
  } finally {
    if (current()) { operation = undefined; busy.value = false }
  }
}
</script>

<template>
  <section v-if="actor && (available || intent || receipt || refused || message)" aria-labelledby="fleet-recovery-title" class="space-y-3 rounded-lg border border-default p-4">
    <h2 id="fleet-recovery-title" class="font-semibold text-highlighted">恢复创建任务</h2>
    <template v-if="receipt">
      <p role="status" class="text-sm text-highlighted">已登记恢复任务：{{ fleetJobPresentation(receipt).status }}。</p>
      <p class="text-sm text-muted">工作区的恢复结果仍需等待主机和平台确认。</p>
      <UButton :to="`/operations/fleet/jobs/${receipt.id}`" color="neutral" variant="outline" icon="i-lucide-arrow-right">查看恢复任务</UButton>
    </template>
    <template v-else-if="intent">
      <p role="status" class="text-sm text-muted">{{ busy ? '正在登记恢复任务…' : message || '登记结果尚未确认。重试会核对同一次登记。' }}</p>
      <UButton v-if="!busy" type="button" color="neutral" variant="outline" @click="register">重试原请求</UButton>
    </template>
    <template v-else-if="available">
      <p class="text-sm text-muted">为这次未完成的创建登记恢复任务。</p>
      <p v-if="message" role="status" class="text-sm text-muted">{{ message }}</p>
      <UButton type="button" color="neutral" variant="outline" @click="register">登记恢复任务</UButton>
    </template>
    <p v-else-if="refused" role="status" class="text-sm text-muted">无法登记恢复任务。请刷新后再试。</p>
    <p v-else-if="message" role="status" class="text-sm text-muted">{{ message }}</p>
  </section>
</template>
