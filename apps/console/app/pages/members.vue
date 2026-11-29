<script setup lang="ts">
import type { Member, Invitation } from '~/types/platform'
import { formatDate, platformError, roleLabels } from '~/utils/platform'
useSeoMeta({ title: '成员 · MoMo bot' })
const { organization, canManage, session, request } = usePlatform()
const { data, pending, error, refresh } = await useOrganizationResource<{ members: Member[] }>('members', id => `/api/platform/v1/organizations/${encodeURIComponent(id)}/members`)
const invitations = await useAsyncData(computed(() => `platform-invitations-${organization.value?.id ?? 'none'}`), async () => {
  const id = organization.value?.id
  return id && canManage.value ? request<{ invitations: Invitation[] }>(`/api/platform/v1/organizations/${encodeURIComponent(id)}/invitations`) : null
})
const inviting = ref(false)
const email = ref('')
const role = ref<'admin' | 'member'>('member')
const saving = ref(false)
const busyId = ref('')
const formError = ref('')
const toast = useToast()
const roles = [{ label: '成员', value: 'member' }, { label: '管理员', value: 'admin' }]
const invitationLabels = { pending: '待接受', accepted: '已加入', revoked: '已撤销', expired: '已过期' }
watch(() => organization.value?.id, () => { inviting.value = false; formError.value = ''; role.value = 'member'; email.value = '' })

async function invite() {
  const id = organization.value?.id
  if (!id || saving.value) return
  saving.value = true
  formError.value = ''
  try {
    await request(`/api/platform/v1/organizations/${encodeURIComponent(id)}/invitations`, { method: 'POST', body: { email: email.value.trim(), role: role.value } })
    inviting.value = false
    email.value = ''
    await invitations.refresh()
    toast.add({ title: '邀请已发送', description: '对方可以通过邀请邮件加入组织。', color: 'success' })
  } catch (reason) { formError.value = platformError(reason) }
  finally { saving.value = false }
}

async function memberAction(member: Member, nextRole?: 'admin' | 'member') {
  const id = organization.value?.id
  if (!id || busyId.value) return
  busyId.value = member.userId
  try {
    await request(`/api/platform/v1/organizations/${encodeURIComponent(id)}/members/${encodeURIComponent(member.userId)}`, nextRole
      ? { method: 'PATCH', body: { role: nextRole } } : { method: 'DELETE' })
    await refresh()
    toast.add({ title: nextRole ? '成员角色已更新' : '成员已移除', color: 'success' })
  } catch (reason) { toast.add({ title: '操作失败', description: platformError(reason), color: 'error' }) }
  finally { busyId.value = '' }
}

async function revokeInvitation(invitation: Invitation) {
  const id = organization.value?.id
  if (!id || busyId.value) return
  busyId.value = invitation.id
  try {
    await request(`/api/platform/v1/organizations/${encodeURIComponent(id)}/invitations/${encodeURIComponent(invitation.id)}`, { method: 'DELETE' })
    await invitations.refresh()
    toast.add({ title: '邀请已撤销', color: 'success' })
  } catch (reason) { toast.add({ title: '撤销失败', description: platformError(reason), color: 'error' }) }
  finally { busyId.value = '' }
}
</script>

<template>
  <ConsolePage title="成员" description="管理组织成员及访问权限。">
    <template v-if="organization && canManage" #actions><UButton icon="i-lucide-user-plus" @click="inviting = true">邀请成员</UButton></template>
    <OrganizationRequired v-if="!organization" />
    <template v-else>
      <ResourceState :pending="pending" :error="error" @retry="refresh">
        <div v-if="data?.members.length" class="console-table-wrap"><table class="console-table">
          <thead><tr><th scope="col">成员</th><th scope="col">角色</th><th scope="col">加入时间</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead>
          <tbody><tr v-for="member in data.members" :key="member.userId">
            <td><div class="flex items-center gap-3"><UAvatar :alt="member.name || member.email" size="sm" /><div><p class="font-medium text-highlighted">{{ member.name || member.email }}<span v-if="member.userId === session?.user.id" class="ml-2 font-normal text-muted">你</span></p><p class="text-xs text-muted">{{ member.email }}</p></div></div></td>
            <td><USelect v-if="organization?.role === 'owner' && member.role !== 'owner' && member.userId !== session?.user.id" :model-value="member.role" :items="roles" :disabled="!!busyId" :aria-label="`${member.email} 的角色`" size="sm" class="w-28" @update:model-value="memberAction(member, $event as 'admin' | 'member')" /><UBadge v-else color="neutral" variant="subtle">{{ roleLabels[member.role] }}</UBadge></td>
            <td class="text-muted">{{ formatDate(member.joinedAt) }}</td>
            <td class="actions"><UButton v-if="canManage && member.role !== 'owner' && member.userId !== session?.user.id && (organization?.role === 'owner' || member.role === 'member')" color="error" variant="ghost" size="sm" :loading="busyId === member.userId" :disabled="!!busyId && busyId !== member.userId" :aria-label="`移除 ${member.email}`" @click="memberAction(member)">移除</UButton></td>
          </tr></tbody>
        </table></div>
        <EmptyState v-else title="没有成员记录" icon="i-lucide-users" />
      </ResourceState>
      <section v-if="canManage" class="space-y-4">
        <h2 class="text-base font-semibold text-highlighted">邀请记录</h2>
        <ResourceState :pending="invitations.pending.value" :error="invitations.error.value" @retry="invitations.refresh()">
          <div v-if="invitations.data.value?.invitations.length" class="console-table-wrap"><table class="console-table">
            <thead><tr><th scope="col">邮箱</th><th scope="col">角色</th><th scope="col">状态</th><th scope="col">有效期至</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead>
            <tbody><tr v-for="invitation in invitations.data.value.invitations" :key="invitation.id"><td>{{ invitation.email }}</td><td>{{ roleLabels[invitation.role] }}</td><td><UBadge color="neutral" variant="subtle">{{ invitationLabels[invitation.status] }}</UBadge></td><td class="text-muted">{{ formatDate(invitation.expiresAt) }}</td><td class="actions"><UButton v-if="invitation.status === 'pending'" color="neutral" variant="ghost" size="sm" :loading="busyId === invitation.id" :disabled="!!busyId && busyId !== invitation.id" @click="revokeInvitation(invitation)">撤销邀请</UButton></td></tr></tbody>
          </table></div>
          <p v-else class="rounded-lg border border-dashed border-default p-8 text-center text-sm text-muted">还没有发送过邀请。</p>
        </ResourceState>
      </section>
    </template>
    <UModal v-model:open="inviting" title="邀请成员" description="发送邮件邀请对方加入当前组织。">
      <template #body><form class="space-y-5" @submit.prevent="invite">
        <UFormField label="邮箱" required><UInput v-model="email" type="email" autocomplete="email" required autofocus class="w-full" placeholder="colleague@example.com" /></UFormField>
        <UFormField label="角色" required><USelect v-model="role" :items="organization?.role === 'owner' ? roles : roles.slice(0, 1)" class="w-full" /></UFormField>
        <UAlert v-if="formError" color="error" variant="soft" :description="formError" />
        <div class="flex justify-end gap-2"><UButton color="neutral" variant="ghost" :disabled="saving" @click="inviting = false">取消</UButton><UButton type="submit" :loading="saving">发送邀请</UButton></div>
      </form></template>
    </UModal>
  </ConsolePage>
</template>
