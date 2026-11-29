<script setup lang="ts">
import type { WorkspaceMembersView } from '@momo/platform-contracts'
import type { Member } from '~/types/platform'
import { errorStatus, platformError } from '~/utils/platform'
import { createWorkspaceMemberIntent, workspaceMemberIntentPrefix, workspaceMemberReceiptMatches, type WorkspaceMemberIntent } from '~/utils/workspace-member-intent'

const props = defineProps<{ view: WorkspaceMembersView }>()
const emit = defineEmits<{ changed: [] }>()
const { session, organization, canManage, scopedOidc, request, loadSession } = usePlatform()
const directory = ref<Member[]>([])
const loading = ref(false)
const directoryError = ref('')
const actionError = ref('')
const message = ref('')
const selectedUser = ref('')
const selectedRole = ref<'admin' | 'member'>('member')
const pending = shallowRef<WorkspaceMemberIntent | null>(null)
const busy = ref(false)
const storageReady = ref(false)
const authorityBlocked = ref(false)
const workspaceUserIds = shallowRef(new Set<string>())
const roles = [{ label: '成员', value: 'member' }, { label: '管理员', value: 'admin' }]
const scope = computed(() => `${session.value?.user.id ?? ''}:${props.view.workspace.organizationId}:${props.view.workspace.id}`)
const permitted = computed(() => canManage.value && !scopedOidc.value && organization.value?.id === props.view.workspace.organizationId)
const key = computed(() => `${workspaceMemberIntentPrefix}${scope.value}`)
const choices = computed(() => directory.value.filter(member => !workspaceUserIds.value.has(member.userId))
  .map(member => ({ label: `${member.name || member.email} · ${member.email}`, value: member.userId })))
const disabled = computed(() => busy.value || !!pending.value || !storageReady.value || authorityBlocked.value)
let active: AbortController | undefined
let mounted = false

function clearIntent() {
  pending.value = null
  try { sessionStorage.removeItem(key.value) } catch { storageReady.value = false }
}

async function loadDirectory(controller = active) {
  if (!controller || !permitted.value) return
  loading.value = true
  directoryError.value = ''
  try {
    const result = await request<{ members: Member[] }>(`/api/platform/v1/organizations/${props.view.workspace.organizationId}/members`,
      { retry: 0, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]) })
    const ids = new Set<string>()
    let after: string | null = null
    do {
      const page: WorkspaceMembersView = await request(`/api/platform/v1/workspaces/${props.view.workspace.id}/members${after ? `?${new URLSearchParams({ after })}` : ''}`,
        { retry: 0, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]) })
      if (controller.signal.aborted) return
      if (page.workspace.id !== props.view.workspace.id || page.workspace.organizationId !== props.view.workspace.organizationId || page.members.length > 50) throw new Error('Invalid member directory')
      for (const member of page.members) {
        if (ids.has(member.userId) || after && member.userId <= after) throw new Error('Invalid member directory')
        ids.add(member.userId)
      }
      if (ids.size > result.members.length || page.nextAfter && page.nextAfter !== page.members.at(-1)?.userId) throw new Error('Invalid member directory')
      after = page.nextAfter
    } while (after)
    if (!controller.signal.aborted) { directory.value = result.members; workspaceUserIds.value = ids }
  } catch (error) { if (!controller.signal.aborted) directoryError.value = platformError(error) }
  finally { if (controller === active) loading.value = false }
}

function reset() {
  active?.abort()
  active = undefined
  directory.value = []
  workspaceUserIds.value = new Set()
  directoryError.value = actionError.value = message.value = selectedUser.value = ''
  pending.value = null
  busy.value = loading.value = false
  storageReady.value = false
  authorityBlocked.value = false
  if (!mounted || !permitted.value || !session.value) return
  active = new AbortController()
  try {
    const raw = sessionStorage.getItem(key.value)
    if (raw) {
      const value = createWorkspaceMemberIntent(JSON.parse(raw))
      if (value.actorUserId !== session.value.user.id || value.organizationId !== props.view.workspace.organizationId || value.workspaceId !== props.view.workspace.id) throw new Error()
      pending.value = value
    }
    const probe = `${key.value}:probe`
    sessionStorage.setItem(probe, '1')
    sessionStorage.removeItem(probe)
    storageReady.value = true
  } catch { actionError.value = '无法保存操作记录。请恢复浏览器会话存储后刷新。' }
  void loadDirectory()
}

async function refreshAuthority(controller = active) {
  if (!controller || controller.signal.aborted) return
  authorityBlocked.value = true
  try {
    await loadSession({ signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]), isCurrent: () => controller === active })
    if (!controller.signal.aborted) emit('changed')
  } catch {
    if (!controller.signal.aborted) actionError.value = '无法确认当前管理权限，请重试权限检查。'
  }
}

async function send() {
  const intent = pending.value, controller = active
  if (!intent || !controller || controller.signal.aborted || busy.value || !permitted.value) return
  busy.value = true
  actionError.value = message.value = ''
  try {
    const result = await request(intent.path, { method: intent.method, body: intent.body, retry: 0,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]) })
    if (controller.signal.aborted) return
    if (!workspaceMemberReceiptMatches(result, intent)) throw new Error('成员操作回执不匹配，请重试原操作。')
    clearIntent()
    message.value = '成员操作已记录，正在刷新当前成员。'
    selectedUser.value = ''
    emit('changed')
  } catch (error) {
    if (controller.signal.aborted) return
    const status = errorStatus(error)
    actionError.value = platformError(error)
    if (status && status >= 400 && status < 500) {
      clearIntent()
      directory.value = []
      if ([401, 403, 404].includes(status)) await refreshAuthority(controller)
      else void loadDirectory(controller)
    }
  } finally { if (controller === active) busy.value = false }
}

function mutate(userId: string, expectedRole: 'admin' | 'member' | null, role: 'admin' | 'member' | null) {
  if (disabled.value || !permitted.value || !session.value) return
  const intent = createWorkspaceMemberIntent({ requestId: crypto.randomUUID(), organizationId: props.view.workspace.organizationId,
    workspaceId: props.view.workspace.id, actorUserId: session.value.user.id, userId, expectedRole, role })
  try { sessionStorage.setItem(key.value, JSON.stringify(intent)) }
  catch { storageReady.value = false; actionError.value = '无法保存操作记录，请刷新后重试。'; return }
  pending.value = intent
  void send()
}

watch([scope, permitted], reset, { flush: 'sync' })
onMounted(() => { mounted = true; reset() })
onScopeDispose(() => { mounted = false; active?.abort() })
</script>

<template>
  <section v-if="permitted" class="space-y-4" aria-label="管理工作区成员">
    <p v-if="message" role="status" class="text-sm text-muted">{{ message }}</p>
    <UAlert v-if="actionError" color="error" variant="soft" :description="actionError">
      <template v-if="!pending" #actions>
        <UButton v-if="authorityBlocked" color="neutral" variant="outline" :loading="busy" @click="refreshAuthority()">重试权限检查</UButton>
        <UButton v-else color="neutral" variant="outline" @click="emit('changed')">刷新成员</UButton>
      </template>
    </UAlert>
    <div v-if="pending" class="flex flex-wrap items-center gap-3" role="status">
      <p class="text-sm text-muted">成员操作结果待确认，请重试原操作。</p>
      <UButton color="neutral" variant="outline" :loading="busy" @click="send">重试原操作</UButton>
    </div>
    <form class="flex flex-wrap items-end gap-3" @submit.prevent="mutate(selectedUser, null, selectedRole)">
      <UFormField label="组织成员" required class="min-w-0 grow basis-64">
        <USelect v-model="selectedUser" :items="choices" :loading="loading" :disabled="disabled || loading || !!directoryError" aria-label="组织成员" class="w-full" placeholder="选择组织成员" />
      </UFormField>
      <UFormField label="工作区角色" required>
        <USelect v-model="selectedRole" :items="roles" :disabled="disabled" aria-label="工作区角色" class="w-32" />
      </UFormField>
      <UButton type="submit" :disabled="disabled || !selectedUser || loading || !!directoryError">添加成员</UButton>
    </form>
    <div v-if="directoryError" class="flex flex-wrap items-center gap-3">
      <p role="alert" class="text-sm text-error">{{ directoryError }}</p>
      <UButton color="neutral" variant="ghost" @click="loadDirectory()">重试成员列表</UButton>
    </div>
    <div v-if="view.members.length" class="console-table-wrap">
      <table class="console-table">
        <thead><tr><th scope="col">成员</th><th scope="col">邮箱</th><th scope="col">角色</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead>
        <tbody><tr v-for="member in view.members" :key="member.userId">
          <td class="font-medium text-highlighted">{{ member.name }}</td><td>{{ member.email }}</td>
          <td><USelect :model-value="member.role" :items="roles" :disabled="disabled" :aria-label="`${member.email} 的工作区角色`" class="w-32" @update:model-value="mutate(member.userId, member.role, $event as 'admin' | 'member')" /></td>
          <td class="actions"><UButton color="error" variant="ghost" :disabled="disabled" :aria-label="`移除 ${member.email}`" @click="mutate(member.userId, member.role, null)">移除</UButton></td>
        </tr></tbody>
      </table>
    </div>
    <EmptyState v-else title="没有工作区成员" icon="i-lucide-users" />
  </section>
</template>
