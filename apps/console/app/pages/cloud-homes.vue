<script setup lang="ts">
import type { CloudHomeSummary } from '@momo/platform-contracts'
import { checkedCloudHomeDestination, cloudHomeStateLabels, cloudModelLabels } from '~/utils/cloud-homes'
import { errorStatus, platformError } from '~/utils/platform'

useSeoMeta({ title: '云主机 · MoMo bot', referrer: 'no-referrer' })
const { session, scopedOidc, loadCloudHomes, cloudHomePairing } = usePlatform()
const { data, pending, error, refresh } = await useAsyncData('platform-cloud-homes', () => loadCloudHomes())
const sections = computed(() => [
  { id: 'personal', label: '个人云主机', description: '只向你的账号开放。', homes: data.value?.homes.filter(home => home.role === 'home') ?? [] },
  { id: 'team', label: '团队云主机', description: '按当前组织成员权限进入。', homes: data.value?.homes.filter(home => home.role === 'team') ?? [] },
])
const denied = computed(() => Boolean(scopedOidc.value) || [401, 403].includes(errorStatus(error.value) ?? 0))
const opening = ref('')
const openError = ref('')
let current = true
let controller: AbortController | undefined

function cancelOpening() { controller?.abort(); opening.value = ''; openError.value = '' }
watch(() => session.value?.user.id, cancelOpening)
onBeforeUnmount(() => { current = false; cancelOpening() })

async function openHome(home: CloudHomeSummary) {
  if (opening.value || denied.value || home.state === 'revoked' || !import.meta.client) return
  const accountId = session.value?.user.id
  if (!accountId) return
  controller = new AbortController()
  const signal = controller.signal
  opening.value = home.machineId
  openError.value = ''
  try {
    const grant = await cloudHomePairing(home.machineId, signal)
    if (!current || signal.aborted || session.value?.user.id !== accountId) return
    const destination = checkedCloudHomeDestination(grant, home.publicOrigin)
    if (!destination) throw new Error('invalid_cloud_handoff')
    window.location.assign(destination)
  } catch (reason) {
    if (current && !signal.aborted) openError.value = platformError(reason, '云主机暂时无法打开，请刷新列表后重试。')
  } finally { if (current && !signal.aborted) opening.value = '' }
}
</script>

<template>
  <ConsolePage title="云主机" description="打开你的个人或团队云主机，继续使用云端工作环境。">
    <UAlert v-if="denied" color="warning" variant="soft" title="当前账号无法查看云主机" description="请使用已验证的个人账号登录，团队云主机还需要有效的组织成员权限。" />
    <div v-else-if="pending" role="status" class="py-12 text-center text-muted">正在加载云主机…</div>
    <UAlert v-else-if="error" color="error" variant="soft" title="云主机服务暂不可用" :description="platformError(error, '无法读取云主机，请稍后重试。')">
      <template #actions><UButton color="error" variant="outline" @click="refresh()">重试</UButton></template>
    </UAlert>
    <template v-else>
      <UAlert v-if="openError" color="error" variant="soft" title="暂时无法打开云主机" :description="openError" />
      <section v-for="section in sections" :key="section.id" :aria-labelledby="`${section.id}-cloud-heading`" class="space-y-4">
        <div><h2 :id="`${section.id}-cloud-heading`" class="text-lg font-semibold text-highlighted">{{ section.label }}</h2><p class="mt-1 text-sm text-muted">{{ section.description }}</p></div>
        <div v-if="section.homes.length" class="console-table-wrap"><table class="console-table">
          <thead><tr><th scope="col">云主机</th><th scope="col">状态</th><th scope="col">模型服务</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead>
          <tbody><tr v-for="home in section.homes" :key="home.machineId">
            <td><p class="font-medium text-highlighted">{{ home.machineId }}</p><p class="mt-1 break-all text-xs text-muted">{{ home.publicOrigin }}</p></td>
            <td><UBadge :color="home.state === 'active' ? 'success' : 'neutral'" variant="subtle">{{ cloudHomeStateLabels[home.state] }}</UBadge></td>
            <td>{{ cloudModelLabels[home.models] }}</td>
            <td class="actions"><UButton size="sm" :loading="opening === home.machineId" :disabled="home.state === 'revoked' || Boolean(opening && opening !== home.machineId)" :aria-label="`打开云主机 ${home.machineId}`" @click="openHome(home)">打开云主机</UButton></td>
          </tr></tbody>
        </table></div>
        <EmptyState v-else :title="`还没有可访问的${section.label}`" description="云主机完成登记并授予你的账号访问权限后，会显示在这里。" icon="i-lucide-cloud" />
      </section>
    </template>
  </ConsolePage>
</template>
