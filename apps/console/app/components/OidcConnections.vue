<script setup lang="ts">
import { oidcProviderStatus, oidcSelfStatus, oidcStartResponse, type OidcProviderStatus, type OidcSelfStatus } from '@momo/platform-contracts'
import { oidcAuthorizationDestination, oidcNotice } from '~/utils/oidc'
import { errorStatus } from '~/utils/platform'

const props = defineProps<{ organizationId: string; owner: boolean }>()
const route = useRoute()
const { request } = usePlatform()
const path = `/api/platform/v1/organizations/${encodeURIComponent(props.organizationId)}/oidc`
const feedback = ref('')
const action = ref<'approve' | 'link' | 'unlink' | null>(null)
const actionError = ref('')
const status = shallowRef<OidcSelfStatus | null>(null)
const provider = shallowRef<OidcProviderStatus['provider']>(null)
const loading = ref(true)
const loadError = ref(false)
const ownerNeedsOtp = ref(false)
const signupLink = `/login?oidc_org=${encodeURIComponent(props.organizationId)}`
let mounted = true
onBeforeUnmount(() => { mounted = false })

async function refresh() {
  loading.value = true
  loadError.value = false
  ownerNeedsOtp.value = false
  try {
    const [self, owner] = await Promise.all([
      request<unknown>(`${path}/self`, { retry: 0 }).then(response => oidcSelfStatus.parse(response)),
      props.owner ? request<unknown>(path, { retry: 0 }).then(response => oidcProviderStatus.parse(response).provider).catch(error => {
        if (errorStatus(error) !== 403) throw error
        if (mounted) ownerNeedsOtp.value = true
        return null
      }) : Promise.resolve(null),
    ])
    if (!mounted) return
    status.value = self
    provider.value = owner
  } catch { if (mounted) loadError.value = true }
  finally { if (mounted) loading.value = false }
}

onMounted(async () => {
  if (route.query.section === 'oidc') {
    document.getElementById('oidc-connections')?.focus()
    feedback.value = oidcNotice(route.query.oidc)
  }
  await refresh()
  if (mounted && route.query.section === 'oidc' && !route.query.oidc && status.value?.linked) feedback.value = '企业账号已关联。'
})

async function act(kind: 'approve' | 'link' | 'unlink') {
  if (action.value) return
  action.value = kind
  actionError.value = ''
  feedback.value = ''
  let navigating = false
  try {
    if (kind === 'link') {
      const response = oidcStartResponse.parse(await request('/api/auth/momo-oidc/start', { method: 'POST', retry: 0, body: { organizationId: props.organizationId, intent: 'link' } }))
      const target = oidcAuthorizationDestination(response.authorizationUrl, window.location.origin)
      if (!target || !mounted) throw new Error('Invalid sign-in destination')
      window.location.assign(target)
      navigating = true
      return
    }
    if (kind === 'unlink') {
      await request(`${path}/self`, { method: 'DELETE', retry: 0 })
      if (mounted) feedback.value = '已解除企业账号关联。'
    } else {
      const before = provider.value?.enabled === true
      const response = oidcProviderStatus.parse(await request(path, { method: 'PUT', retry: 0, body: { enabled: !before } }))
      if (mounted) feedback.value = response.provider?.enabled ? '已启用组织企业登录。' : '已停用组织企业登录。'
    }
    if (mounted) await refresh()
  } catch (reason) {
    if (mounted) actionError.value = [401, 403].includes(errorStatus(reason) ?? 0)
      ? '请退出后使用邮箱验证码重新登录，再重试此操作。'
      : '企业登录设置暂时无法更改，请稍后重试。'
  } finally { if (mounted && !navigating) action.value = null }
}
</script>

<template>
  <section class="max-w-2xl" aria-labelledby="oidc-connections">
    <h2 id="oidc-connections" tabindex="-1" class="text-base font-semibold text-highlighted">企业登录</h2>
    <p class="mt-2 text-sm leading-6 text-muted">使用邮箱验证码重新登录后，在 5 分钟内启用、关联或解除关联。关联后可使用企业账号访问此组织已授权的工作区。</p>
    <UAlert v-if="feedback" class="mt-4" color="neutral" variant="soft" role="status" :description="feedback" />
    <UAlert v-if="actionError" class="mt-4" color="error" variant="soft" role="alert" :description="actionError" />
    <p v-if="loading" class="mt-4 text-sm text-muted" role="status">正在读取企业登录设置…</p>
    <UAlert v-else-if="loadError" class="mt-4" color="warning" variant="soft" description="暂时无法读取企业登录设置。">
      <template #actions><UButton color="neutral" variant="outline" size="sm" @click="refresh">重试</UButton></template>
    </UAlert>
    <div v-else-if="status" class="mt-4 space-y-4">
      <UCard>
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 class="text-sm font-medium text-highlighted">我的企业账号</h3>
            <p class="mt-1 text-sm text-muted">{{ status.linked ? '已关联' : '未关联' }}</p>
          </div>
          <UButton v-if="status.linked" color="error" variant="outline" :loading="action === 'unlink'" :disabled="action !== null" @click="act('unlink')">解除关联</UButton>
          <UButton v-else-if="status.configured" color="neutral" variant="outline" :loading="action === 'link'" :disabled="action !== null" @click="act('link')">关联企业账号</UButton>
        </div>
        <p v-if="!status.configured" class="mt-3 text-sm text-muted">当前组织尚未启用企业登录。</p>
      </UCard>
      <UCard v-if="owner">
        <h3 class="text-sm font-medium text-highlighted">组织登录设置</h3>
        <p v-if="ownerNeedsOtp" class="mt-2 text-sm text-muted">请退出后使用邮箱验证码重新登录，以查看或更改组织设置。</p>
        <p v-else-if="!provider" class="mt-2 text-sm text-muted">尚未配置企业登录服务。</p>
        <template v-else>
          <dl class="mt-3 space-y-2 text-sm">
            <div class="flex gap-4"><dt class="shrink-0 text-muted">提供方</dt><dd class="min-w-0 break-words">{{ provider.label }}</dd></div>
            <div class="flex gap-4"><dt class="shrink-0 text-muted">签发方</dt><dd class="min-w-0 break-all">{{ provider.issuer }}</dd></div>
            <div class="flex gap-4"><dt class="shrink-0 text-muted">状态</dt><dd>{{ provider.enabled ? '已启用' : provider.needsApproval ? '需要所有者确认' : '已停用' }}</dd></div>
            <div v-if="provider.enabled" class="flex gap-4"><dt class="shrink-0 text-muted">组织代码</dt><dd class="min-w-0 break-all font-mono">{{ organizationId }}</dd></div>
          </dl>
          <div class="mt-4 flex flex-wrap items-center gap-3">
            <UButton :color="provider.enabled ? 'error' : 'neutral'" variant="outline" :loading="action === 'approve'" :disabled="action !== null" @click="act('approve')">{{ provider.enabled ? '停用企业登录' : '启用企业登录' }}</UButton>
            <UButton v-if="provider.enabled" :to="signupLink" external target="_blank" rel="noopener noreferrer" color="neutral" variant="link">打开企业登录入口</UButton>
          </div>
        </template>
      </UCard>
    </div>
  </section>
</template>
