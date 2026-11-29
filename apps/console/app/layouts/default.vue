<script setup lang="ts">
import type { NavigationMenuItem } from '@nuxt/ui'
import { platformError } from '~/utils/platform'
import { rechargeReceiptsEnabled } from '~/utils/recharge-receipts'
const { session, scopedOidc, organization, organizations, selectOrganization, signOut } = usePlatform()
const open = ref(false)
const creating = ref(false)
const signingOut = ref(false)
const toast = useToast()
const route = useRoute()
const items: NavigationMenuItem[] = [
  { label: '概览', icon: 'i-lucide-layout-dashboard', to: '/', exact: true },
  { label: '云主机', icon: 'i-lucide-cloud', to: '/cloud-homes' },
  { label: '我的设备', icon: 'i-lucide-monitor', to: '/devices' },
  { label: '工作区', icon: 'i-lucide-panels-top-left', to: '/workspaces' },
  { label: '成员', icon: 'i-lucide-users', to: '/members' },
  { label: '模型服务', icon: 'i-lucide-sparkles', to: '/models' },
  { label: '用量', icon: 'i-lucide-chart-no-axes-combined', to: '/usage' },
  { label: '账单', icon: 'i-lucide-receipt-text', to: '/billing' },
  { label: '设置', icon: 'i-lucide-settings-2', to: '/settings' },
]
const operatorItems: NavigationMenuItem[] = [
  { label: '平台用户', icon: 'i-lucide-users-round', to: '/operations/users' },
  { label: '平台组织', icon: 'i-lucide-building-2', to: '/operations/organizations' },
  { label: '软件套餐', icon: 'i-lucide-package', to: '/operations/software-plans' },
  { label: '品牌模板', icon: 'i-lucide-swatch-book', to: '/operations/brand-templates' },
  { label: '主机任务', icon: 'i-lucide-server', to: '/operations/fleet' },
  { label: 'Slack 管理', icon: 'i-lucide-messages-square', to: '/operations/slack' },
  ...(rechargeReceiptsEnabled(useRuntimeConfig().public.rechargeOperationsEnabled) ? [{ label: '充值运营', icon: 'i-lucide-receipt-text', to: '/operations/recharge' }] : []),
  { label: '运营审计', icon: 'i-lucide-clipboard-list', to: '/operations/audit' },
]
const isOperator = computed(() => !scopedOidc.value && session.value?.platformOperator === true)
const visibleItems = computed(() => scopedOidc.value ? items.filter(item => item.to === '/workspaces') : items)
const title = computed(() => [...visibleItems.value, ...(isOperator.value ? operatorItems : [])].find(item => item.to === route.path)?.label ?? '控制台')
watch(() => route.fullPath, () => { open.value = false })

async function logout() {
  signingOut.value = true
  try { await signOut() } catch (error) {
    toast.add({ title: '退出失败', description: platformError(error), color: 'error' })
  } finally { signingOut.value = false }
}
</script>

<template>
  <UDashboardGroup unit="rem">
    <UDashboardSidebar id="momo-console" v-model:open="open" :default-size="16" :min-size="15" :max-size="20" class="bg-elevated/40" :ui="{ header: 'h-auto py-5', footer: 'border-t border-default' }">
      <template #header>
        <NuxtLink :to="scopedOidc ? '/workspaces' : '/'" class="flex items-center gap-3 px-2" aria-label="MoMo bot 控制台首页">
          <img src="/momo-bot.png" alt="" width="36" height="36" class="size-9 rounded-xl" />
          <span><span class="block text-base font-semibold tracking-tight text-highlighted">MoMo bot</span><span class="block text-xs text-muted">控制台</span></span>
        </NuxtLink>
      </template>
      <template #default>
        <div v-if="scopedOidc" class="mb-5 space-y-2 px-2">
          <p class="text-xs text-muted">当前组织</p>
          <p class="break-words text-sm font-medium text-highlighted">{{ organization?.name }}</p>
        </div>
        <div v-else class="mb-5 space-y-2 px-2">
          <label for="organization-switcher" class="block text-xs text-muted">当前组织</label>
          <USelect v-if="organizations.length" id="organization-switcher" :model-value="organization?.id" :items="organizations.map(item => ({ label: item.name, value: item.id }))" class="w-full" @update:model-value="selectOrganization(String($event))" />
          <p v-else class="py-1 text-sm text-dimmed">尚未加入组织</p>
          <UButton color="neutral" variant="ghost" size="xs" icon="i-lucide-plus" class="-ml-1" @click="creating = true">创建组织</UButton>
        </div>
        <UNavigationMenu :items="visibleItems" orientation="vertical" :ui="{ link: 'py-2.5' }" />
        <div v-if="isOperator" class="mt-3 border-t border-default pt-4">
          <p class="px-2 text-xs text-muted">平台运营</p>
          <UNavigationMenu :items="operatorItems" orientation="vertical" :ui="{ link: 'py-2.5' }" />
        </div>
      </template>
      <template #footer>
        <div class="flex w-full min-w-0 items-center gap-3 py-2">
          <UAvatar :alt="session?.user.name || session?.user.email" size="sm" />
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium text-highlighted">{{ session?.user.name || '我的账号' }}</p>
            <p class="truncate text-xs text-muted">{{ session?.user.email }}</p>
          </div>
          <UButton color="neutral" variant="ghost" icon="i-lucide-log-out" :loading="signingOut" aria-label="退出登录" @click="logout" />
        </div>
      </template>
    </UDashboardSidebar>
    <UDashboardPanel id="main">
      <template #header>
        <UDashboardNavbar :title="title">
          <template #right><UColorModeButton /></template>
        </UDashboardNavbar>
      </template>
      <template #body><slot /></template>
    </UDashboardPanel>
    <CreateOrganization v-if="!scopedOidc" v-model:open="creating" />
  </UDashboardGroup>
</template>
