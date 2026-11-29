<script setup lang="ts">
import type { Organization } from '~/types/platform'
import { platformError } from '~/utils/platform'
useSeoMeta({ title: '加入组织 · MoMo bot' })
const route = useRoute()
const { request, loadSession, selectOrganization } = usePlatform()
const token = computed(() => typeof route.query.token === 'string' ? route.query.token : '')
const pending = ref(false)
const error = ref('')
async function accept() {
  if (!token.value || pending.value) return
  pending.value = true
  error.value = ''
  try {
    const result = await request<{ organization: Organization }>('/api/platform/v1/invitations/accept', { method: 'POST', body: { token: token.value } })
    await loadSession()
    selectOrganization(result.organization.id)
    await navigateTo('/members', { replace: true })
  } catch (reason) { error.value = platformError(reason, '无法接受邀请，请确认当前登录邮箱与收件邮箱一致。') }
  finally { pending.value = false }
}
</script>

<template>
  <ConsolePage title="加入组织" description="接受邀请后，你可以访问该组织授权的工作区和服务。">
    <section class="max-w-xl space-y-5 rounded-lg border border-default p-6">
      <template v-if="token"><p class="text-sm leading-6 text-muted">请使用收到邀请的邮箱登录。邀请链接仅能使用一次，过期后需要组织管理员重新发送。</p><UAlert v-if="error" color="error" variant="soft" :description="error" /><UButton :loading="pending" @click="accept">接受邀请</UButton></template>
      <UAlert v-else color="warning" variant="soft" title="邀请链接不完整" description="请从邀请邮件中打开完整链接。" />
    </section>
  </ConsolePage>
</template>
