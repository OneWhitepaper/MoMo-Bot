<script setup lang="ts">
import { formatDate, platformError, roleLabels } from '~/utils/platform'
useSeoMeta({ title: '设置 · MoMo bot' })
const { session, organization, oidcEnabled, signOut } = usePlatform()
const pending = ref(false)
const toast = useToast()
async function logout() {
  pending.value = true
  try { await signOut() }
  catch (error) { toast.add({ title: '退出失败', description: platformError(error), color: 'error' }) }
  finally { pending.value = false }
}
</script>

<template>
  <ConsolePage title="设置" description="你的账号与当前组织信息。">
    <section class="max-w-2xl">
      <h2 class="text-base font-semibold text-highlighted">账号</h2>
      <dl class="mt-4 divide-y divide-default border-y border-default">
        <div class="flex flex-wrap justify-between gap-3 py-4"><dt class="text-sm text-muted">名称</dt><dd class="text-sm">{{ session?.user.name || '未设置' }}</dd></div>
        <div class="flex flex-wrap justify-between gap-3 py-4"><dt class="text-sm text-muted">邮箱</dt><dd class="break-all text-sm">{{ session?.user.email }}</dd></div>
        <div class="flex flex-wrap justify-between gap-3 py-4"><dt class="text-sm text-muted">账号 ID</dt><dd class="break-all font-mono text-sm">{{ session?.user.id }}</dd></div>
        <div class="flex flex-wrap justify-between gap-3 py-4"><dt class="text-sm text-muted">当前登录有效期</dt><dd class="text-sm">{{ formatDate(session?.expiresAt ?? null) }}</dd></div>
      </dl>
    </section>
    <section v-if="organization" class="max-w-2xl">
      <h2 class="text-base font-semibold text-highlighted">当前组织</h2>
      <dl class="mt-4 divide-y divide-default border-y border-default">
        <div class="flex flex-wrap justify-between gap-3 py-4"><dt class="text-sm text-muted">组织名称</dt><dd class="text-sm">{{ organization.name }}</dd></div>
        <div class="flex flex-wrap justify-between gap-3 py-4"><dt class="text-sm text-muted">组织 ID</dt><dd class="break-all font-mono text-sm">{{ organization.id }}</dd></div>
        <div class="flex flex-wrap justify-between gap-3 py-4"><dt class="text-sm text-muted">我的角色</dt><dd class="text-sm">{{ roleLabels[organization.role] }}</dd></div>
      </dl>
    </section>
    <OidcConnections v-if="oidcEnabled && organization" :key="organization.id" :organization-id="organization.id" :owner="organization.role === 'owner'" />
    <OrganizationSoftwarePlans v-if="organization" :key="`${session?.user.id}:${organization.id}`" :organization-id="organization.id" />
    <section class="max-w-2xl"><UButton color="neutral" variant="outline" icon="i-lucide-log-out" :loading="pending" @click="logout">退出当前账号</UButton></section>
  </ConsolePage>
</template>
