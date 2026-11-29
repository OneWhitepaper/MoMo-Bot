<script setup lang="ts">
import type { HostedConnectCompletion, HostedConnectReview } from '@momo/platform-contracts'
import { errorStatus, platformError } from '~/utils/platform'

useHead({ title: '连接工作区', meta: [{ name: 'referrer', content: 'no-referrer' }] })

const route = useRoute()
const { scopedOidc, request } = usePlatform()
const id = computed(() => typeof route.query.request === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(route.query.request) ? route.query.request : '')
const endpoint = (requestId: string) => `/api/platform/v1/hosted-connect/${requestId}`
const data = shallowRef<HostedConnectReview | null>(null)
const pending = ref(true)
const error = shallowRef<unknown>(null)
let reviewSequence = 0
const submitting = ref<'complete' | 'deny' | null>(null)
const denied = ref(false)
const stale = ref(false)
const decisionError = ref('')
const changed = ref(false)

async function refresh() {
  const sequence = ++reviewSequence
  const requestId = id.value
  data.value = null
  error.value = null
  pending.value = !!requestId
  if (!requestId) return
  try {
    const review = await request<HostedConnectReview>(endpoint(requestId))
    if (sequence === reviewSequence) data.value = review
  } catch (reason) {
    if (sequence === reviewSequence) error.value = reason
  } finally {
    if (sequence === reviewSequence) pending.value = false
  }
}

onMounted(() => { void refresh() })
watch(id, () => {
  denied.value = false
  stale.value = false
  changed.value = false
  decisionError.value = ''
  void refresh()
})
onBeforeUnmount(() => { reviewSequence++ })

async function decide(action: 'complete' | 'deny') {
  if (!id.value || !data.value || submitting.value) return
  if (action === 'deny' && scopedOidc.value) {
    data.value = null
    denied.value = true
    return
  }
  const requestId = id.value
  const { workspace, reviewProof } = data.value
  submitting.value = action
  decisionError.value = ''
  try {
    const result = await request<HostedConnectCompletion | { ok: true }>(`${endpoint(requestId)}/${action}`, { method: 'POST', body: { reviewProof } })
    if (requestId !== id.value) return
    data.value = null
    if (action === 'deny') {
      denied.value = true
      return
    }
    if (!('callback' in result)) throw new Error('Invalid workspace response.')
    const callback = new URL(result.callback)
    if (callback.origin !== workspace.origin || callback.pathname !== '/api/auth/hosted/callback' || callback.username || callback.password || callback.hash) {
      throw new Error('Invalid workspace destination.')
    }
    window.location.assign(callback.href)
  } catch (reason) {
    if (requestId !== id.value) return
    if (errorStatus(reason) === 410) {
      data.value = null
      stale.value = true
    } else if (errorStatus(reason) === 409) {
      changed.value = true
      await refresh()
    } else decisionError.value = platformError(reason)
  } finally { submitting.value = null }
}
</script>

<template>
  <ConsolePage title="连接工作区" description="核对账号、工作区网址和权限，再决定是否进入。">
    <div class="max-w-xl">
      <UAlert v-if="denied" color="neutral" variant="soft" role="status" icon="i-lucide-circle-x" title="已拒绝连接" description="此请求不会打开工作区。" />
      <UAlert v-else-if="!id || stale || errorStatus(error) === 410" color="warning" variant="soft" icon="i-lucide-clock" title="连接请求不可用" description="请从工作区重新发起连接。" />
      <UAlert v-else-if="errorStatus(error) === 403" color="warning" variant="soft" icon="i-lucide-lock" title="没有工作区访问权限" description="请联系组织管理员获取访问权限。" />
      <ResourceState v-else :pending="pending" :error="error" @retry="refresh">
        <UCard v-if="data">
          <dl class="space-y-4 text-sm">
            <div class="flex gap-4"><dt class="w-16 shrink-0 text-muted">工作区</dt><dd class="min-w-0 break-words font-medium text-highlighted">{{ data.workspace.name }}</dd></div>
            <div class="flex gap-4"><dt class="w-16 shrink-0 text-muted">网址</dt><dd class="min-w-0 break-all text-highlighted">{{ data.workspace.origin }}</dd></div>
            <div class="flex gap-4"><dt class="w-16 shrink-0 text-muted">账号</dt><dd class="min-w-0 break-all text-highlighted">{{ data.email }}</dd></div>
            <div class="flex gap-4"><dt class="w-16 shrink-0 text-muted">权限</dt><dd>{{ data.role === 'admin' ? '管理员' : '成员' }}</dd></div>
          </dl>
          <UAlert v-if="changed" class="mt-4" color="warning" variant="soft" role="status" title="连接详情已更新" description="请核对当前账号与权限，然后再次选择是否批准。" />
          <UAlert v-if="decisionError" class="mt-4" color="error" variant="soft" role="alert" title="操作失败" :description="decisionError" />
          <template #footer>
            <div class="flex flex-wrap gap-3">
              <UButton type="button" :loading="submitting === 'complete'" :disabled="submitting === 'deny'" @click="decide('complete')">批准连接</UButton>
              <UButton type="button" color="neutral" variant="outline" :loading="submitting === 'deny'" :disabled="submitting === 'complete'" @click="decide('deny')">拒绝连接</UButton>
            </div>
          </template>
        </UCard>
      </ResourceState>
    </div>
  </ConsolePage>
</template>
