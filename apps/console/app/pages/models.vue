<script setup lang="ts">
import type { BillingModelPage } from '@momo/platform-contracts'
useSeoMeta({ title: '模型服务 · MoMo bot' })
const wallet = useBillingAccount()
await wallet.ready
const { account, accounts, canManage, activating, actionError } = wallet
const { session } = usePlatform()
const search = ref('')
const modelCursors = ref<string[]>([''])
const modelPageIndex = ref(0)
const modelQuery = computed(() => ({ limit: 100, cursor: modelCursors.value[modelPageIndex.value] ?? '' }))
const modelPage = useBillingResource<BillingModelPage>('models', account, '/models', modelQuery)
await modelPage.ready
const models = computed(() => modelPage.data.value?.items.filter(model => `${model.name} ${model.id} ${model.provider ?? ''}`.toLowerCase().includes(search.value.trim().toLowerCase())) ?? [])
const expandedModelId = ref<string | null>(null)
const disclosureId = useId()
const visibleModelIds = computed(() => models.value.map(model => model.id))
const pricingAvailable = computed(() => !wallet.pending.value && !wallet.error.value && wallet.state.data.value?.status === 'ready' && !wallet.state.pending.value && !wallet.state.error.value && modelPage.data.value?.status === 'ready' && !modelPage.error.value)
const modelPrice = useBillingModelPrice({ account, modelId: expandedModelId, query: modelQuery, visibleModelIds, available: pricingAvailable, catalogPending: modelPage.pending, refreshCatalog: () => modelPage.refresh(), checkAccess: wallet.checkAccess })
watch(() => [session.value?.user.id, account.value?.id, JSON.stringify(modelQuery.value)], () => { expandedModelId.value = null }, { flush: 'sync' })
watch(() => [pricingAvailable.value, visibleModelIds.value], () => { if (!pricingAvailable.value || !visibleModelIds.value.includes(expandedModelId.value ?? '')) expandedModelId.value = null }, { flush: 'sync' })
watch(() => account.value?.id, () => { search.value = ''; modelCursors.value = ['']; modelPageIndex.value = 0 }, { flush: 'sync' })
function togglePrice(modelId: string) { expandedModelId.value = expandedModelId.value === modelId ? null : modelId }
function nextModels() {
  const cursor = modelPage.data.value?.nextCursor
  if (!cursor || modelPage.pending.value) return
  modelCursors.value = [...modelCursors.value.slice(0, modelPageIndex.value + 1), cursor]
  modelPageIndex.value++
  search.value = ''
}
async function activate() { expandedModelId.value = null; await wallet.activate(); await modelPage.refresh() }
async function refreshModels() { expandedModelId.value = null; await modelPage.refresh() }
async function refresh() { expandedModelId.value = null; await Promise.all([wallet.refresh(), modelPage.refresh()]) }
</script>

<template>
  <ConsolePage title="模型服务" description="选择计费账户，管理授权模型和 API 密钥。">
    <ResourceState :pending="wallet.pending.value" :error="wallet.error.value" @retry="wallet.refresh()">
      <BillingAccountSelector :accounts="accounts" :account="account" :can-manage="canManage" @select="wallet.select" />
      <UAlert v-if="actionError" color="error" variant="soft" :description="actionError" />
      <ResourceState :pending="wallet.state.pending.value" :error="wallet.state.error.value" @retry="refresh">
        <BillingAccountState v-if="wallet.state.data.value" :status="wallet.state.data.value.status" :can-manage="canManage" :activating="activating" @activate="activate" @refresh="refresh">
          <BillingQuota :quota="wallet.state.data.value.quota" />
          <section class="space-y-4">
            <div class="flex flex-wrap items-center justify-between gap-3"><h2 class="text-base font-semibold text-highlighted">允许模型</h2><UInput v-model="search" aria-label="搜索本页模型" icon="i-lucide-search" placeholder="搜索本页模型" /></div>
            <ResourceState :pending="modelPage.pending.value" :error="modelPage.error.value" @retry="refreshModels">
              <p v-if="modelPage.data.value?.status !== 'ready'" class="text-sm text-muted">模型目录暂不可读取。</p>
              <div v-else-if="models.length" class="console-table-wrap">
                <table class="console-table">
                  <thead><tr><th scope="col">模型</th><th scope="col">模型 ID</th><th scope="col">提供方</th><th scope="col">价格</th></tr></thead>
                  <tbody>
                    <template v-for="(model, index) in models" :key="model.id">
                      <tr>
                        <td class="font-medium text-highlighted">{{ model.name }}</td><td class="font-mono text-xs">{{ model.id }}</td><td>{{ model.provider || '未提供' }}</td>
                        <td><UButton color="neutral" variant="ghost" size="sm" :aria-label="`${model.name}的价格说明`" :aria-expanded="expandedModelId === model.id" :aria-controls="`${disclosureId}-price-${index}`" @click="togglePrice(model.id)">价格说明</UButton></td>
                      </tr>
                      <tr :hidden="expandedModelId !== model.id"><td colspan="4" class="whitespace-normal"><div :id="`${disclosureId}-price-${index}`"><BillingModelPricing v-if="expandedModelId === model.id" :model-name="model.name" :price="modelPrice.data.value" :pending="modelPrice.pending.value" :error="modelPrice.error.value" @retry="modelPrice.refresh()" /></div></td></tr>
                    </template>
                  </tbody>
                </table>
              </div>
              <EmptyState v-else :title="search ? '没有匹配的模型' : '暂无允许模型'" :description="search ? '试试其他模型名称或 ID。' : '该账户没有可用的授权模型。'" />
              <nav v-if="modelPageIndex > 0 || modelPage.data.value?.nextCursor" class="flex items-center justify-between gap-3" aria-label="模型分页"><UButton color="neutral" variant="outline" size="sm" :disabled="modelPageIndex === 0" @click="modelPageIndex--; search = ''">上一页模型</UButton><p class="text-sm text-muted">第 {{ modelPageIndex + 1 }} 页</p><UButton color="neutral" variant="outline" size="sm" :disabled="!modelPage.data.value?.nextCursor" @click="nextModels">下一页模型</UButton></nav>
            </ResourceState>
          </section>
          <BillingKeys v-if="account && canManage" :key="`${session?.user.id}:${account.id}`" :account="account" :models="modelPage.data.value" :can-manage="canManage" @access-error="wallet.checkAccess" />
          <p v-else class="text-sm text-muted">当前为只读权限。组织所有者和管理员可以管理 API 密钥。</p>
        </BillingAccountState>
      </ResourceState>
    </ResourceState>
  </ConsolePage>
</template>
