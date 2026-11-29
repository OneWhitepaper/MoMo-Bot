<script setup lang="ts">
import type { OrganizationDesktop } from '@momo/platform-contracts'
import type { Installation } from '~/types/platform'
import { formatDate, platformError } from '~/utils/platform'
useSeoMeta({ title: '我的设备 · MoMo bot' })
const { request, organization } = usePlatform()
const { data, pending, error, refresh } = await useAsyncData('platform-installations', () => request<{ installations: Installation[] }>('/api/platform/v1/installations'))
const desktops = await useOrganizationResource<{ devices: OrganizationDesktop[] }>('desktop-devices', id => `/api/platform/v1/desktop-devices?organizationId=${encodeURIComponent(id)}`)
const busyId = ref('')
const desktopBusy = ref('')
const now = useState('platform-devices-now', () => Date.now())
onMounted(() => { now.value = Date.now() })
watch(desktops.data, () => { now.value = Date.now() })
const toast = useToast()
const platforms = { darwin: 'macOS', windows: 'Windows', linux: 'Linux' }

async function revoke(device: Installation) {
  if (busyId.value) return
  busyId.value = device.id
  try {
    await request(`/api/platform/v1/installations/${encodeURIComponent(device.id)}`, { method: 'DELETE' })
    await refresh()
    toast.add({ title: '设备访问已撤销', description: '该设备需要重新登录才能访问平台。', color: 'success' })
  } catch (reason) { toast.add({ title: '撤销失败', description: platformError(reason), color: 'error' }) }
  finally { busyId.value = '' }
}

async function revokeDesktop(device: OrganizationDesktop) {
  if (desktopBusy.value) return
  desktopBusy.value = device.id
  try {
    await request(`/api/platform/v1/desktop-devices/${encodeURIComponent(device.id)}`, { method: 'DELETE', query: { organizationId: device.organizationId } })
    await desktops.refresh()
    toast.add({ title: '组织访问已撤销', color: 'success' })
  } catch (reason) { toast.add({ title: '撤销失败', description: platformError(reason), color: 'error' }) }
  finally { desktopBusy.value = '' }
}
</script>

<template>
  <ConsolePage title="我的设备" description="管理组织桌面和关联个人账号的设备。">
    <section aria-labelledby="organization-device-heading" class="space-y-4">
      <h2 id="organization-device-heading" class="text-lg font-semibold text-highlighted">组织桌面</h2>
      <ResourceState v-if="organization" :pending="desktops.pending.value" :error="desktops.error.value" @retry="desktops.refresh">
        <div v-if="desktops.data.value?.devices.length" class="console-table-wrap"><table class="console-table">
          <thead><tr><th scope="col">设备</th><th scope="col">系统</th><th scope="col">账号</th><th scope="col">最后在线</th><th scope="col">状态</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead>
          <tbody><tr v-for="device in desktops.data.value.devices" :key="device.id">
            <td class="break-words font-medium text-highlighted">{{ device.name }}</td><td>{{ platforms[device.platform] }}</td><td class="break-words">{{ device.email }}</td><td class="text-muted">{{ formatDate(device.lastSeenAt ? new Date(device.lastSeenAt).toISOString() : null) }}</td>
            <td><UBadge :color="device.revokedAt || device.expiresAt <= now ? 'neutral' : 'success'" variant="subtle">{{ device.revokedAt ? '已撤销' : device.expiresAt <= now ? '已过期' : '已连接' }}</UBadge></td>
            <td class="actions"><UButton v-if="device.canRevoke && !device.revokedAt" color="error" variant="ghost" size="sm" :loading="desktopBusy === device.id" :disabled="!!desktopBusy && desktopBusy !== device.id" :aria-label="`撤销 ${device.name} 的组织访问`" @click="revokeDesktop(device)">撤销访问</UButton></td>
          </tr></tbody>
        </table></div>
        <EmptyState v-else title="此组织还没有可查看的桌面" description="在 MoMo 桌面端发起连接，再在控制台批准。" icon="i-lucide-monitor" />
      </ResourceState>
      <EmptyState v-else title="没有可查看的组织" icon="i-lucide-building-2" />
    </section>
    <section aria-labelledby="personal-device-heading" class="space-y-4">
      <h2 id="personal-device-heading" class="text-lg font-semibold text-highlighted">个人设备</h2>
      <ResourceState :pending="pending" :error="error" @retry="refresh">
        <div v-if="data?.installations.length" class="console-table-wrap"><table class="console-table">
          <thead><tr><th scope="col">设备</th><th scope="col">系统</th><th scope="col">应用版本</th><th scope="col">最后在线</th><th scope="col">状态</th><th scope="col"><span class="sr-only">操作</span></th></tr></thead>
          <tbody><tr v-for="device in data.installations" :key="device.id">
            <td><div class="flex items-center gap-3"><UIcon name="i-lucide-monitor" class="size-4 text-muted" /><span class="font-medium text-highlighted">{{ device.name }}</span></div></td><td>{{ platforms[device.platform] }}</td><td class="font-mono text-muted">{{ device.appVersion || '未提供' }}</td><td class="text-muted">{{ formatDate(device.lastSeenAt) }}</td><td><UBadge :color="device.revokedAt ? 'neutral' : 'success'" variant="subtle">{{ device.revokedAt ? '已撤销' : '已授权' }}</UBadge></td><td class="actions"><UButton v-if="!device.revokedAt" color="error" variant="ghost" size="sm" :loading="busyId === device.id" :disabled="!!busyId && busyId !== device.id" :aria-label="`撤销 ${device.name} 的访问`" @click="revoke(device)">撤销访问</UButton></td>
          </tr></tbody>
        </table></div>
        <EmptyState v-else title="还没有关联设备" description="在 MoMo 桌面端登录这个账号后，设备会显示在这里。" icon="i-lucide-monitor" />
      </ResourceState>
    </section>
  </ConsolePage>
</template>
