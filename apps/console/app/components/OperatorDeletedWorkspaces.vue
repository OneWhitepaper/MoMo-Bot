<script setup lang="ts">
import type { OperatorDeletedWorkspace, OperatorPage } from '@momo/platform-contracts'
import { operatorBase, operatorPagePath } from '~/utils/operator-console'
import { formatDate } from '~/utils/platform'

const props = defineProps<{ organizationId: string }>()
const opened = ref(false)
const cursors = ref<Array<string | null>>([null])
watch(() => props.organizationId, () => { opened.value = false; cursors.value = [null] }, { flush: 'sync' })
const endpoint = computed(() => opened.value ? operatorPagePath(`${operatorBase}/organizations/${encodeURIComponent(props.organizationId)}/deleted-workspaces`, { limit: 25, cursor: cursors.value.at(-1) }) : null)
const { view, pending, error, authorized, actorId, refresh } = useOperatorResource<OperatorPage<OperatorDeletedWorkspace>>(endpoint)
const regionId = computed(() => `deleted-workspaces-${props.organizationId}`)
watch(actorId, () => { opened.value = false; cursors.value = [null] }, { flush: 'sync' })

function toggle() {
  if (!authorized.value) return
  cursors.value = [null]
  opened.value = !opened.value
}
function next() { if (view.value?.nextCursor) cursors.value = [...cursors.value, view.value.nextCursor] }
function previous() { if (cursors.value.length > 1) cursors.value = cursors.value.slice(0, -1) }
</script>

<template>
  <section class="space-y-4" aria-label="已删除工作区">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h3 class="font-semibold text-highlighted">已删除工作区</h3>
      <UButton color="neutral" variant="outline" :disabled="!authorized" :aria-expanded="opened" :aria-controls="regionId" @click="toggle">{{ opened ? '收起已删除工作区' : '查看已删除工作区' }}</UButton>
    </div>
    <p v-if="!authorized" role="status" class="text-sm text-muted">运营权限不可用，请重新登录或联系平台管理员。</p>
    <div v-else-if="opened" :id="regionId" class="space-y-4">
      <div class="flex justify-end"><UButton color="neutral" variant="ghost" :loading="pending" @click="refresh">刷新已删除工作区</UButton></div>
      <ResourceState :pending="pending" :error="error" @retry="refresh">
        <div v-if="view?.items.length" class="console-table-wrap" tabindex="0" aria-label="已删除工作区列表">
          <table class="console-table">
            <thead><tr><th scope="col">工作区名称</th><th scope="col">工作区短标识</th><th scope="col">删除时间</th></tr></thead>
            <tbody><tr v-for="item in view.items" :key="item.id">
              <td><p class="max-w-64 truncate font-medium text-highlighted" :title="item.name">{{ item.name }}</p><p class="mt-1 font-mono text-xs text-muted">{{ item.id }}</p></td>
              <td class="font-mono text-muted">{{ item.slug }}</td>
              <td class="text-muted"><time :datetime="item.deletedAt" :title="item.deletedAt">{{ formatDate(item.deletedAt) }}</time></td>
            </tr></tbody>
          </table>
        </div>
        <p v-else role="status" class="py-6 text-sm text-muted">该组织暂无已删除的工作区。</p>
      </ResourceState>
      <nav class="flex flex-wrap items-center gap-3" aria-label="已删除工作区分页">
        <UButton color="neutral" variant="outline" :disabled="pending || cursors.length < 2" @click="previous">上一页</UButton>
        <span class="text-sm text-muted">第 {{ cursors.length }} 页</span>
        <UButton color="neutral" variant="outline" :disabled="pending || !view?.nextCursor" @click="next">下一页</UButton>
      </nav>
    </div>
  </section>
</template>
