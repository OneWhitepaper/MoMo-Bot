<script setup lang="ts">
import type { RechargeCase, RechargeCaseAction } from '@momo/platform-contracts'
import { formatDate } from '~/utils/platform'
import { approvalAction, caseActionLabels, caseOutcomeLabels, caseStateLabels, evidenceAction, writeOffReasons } from '~/utils/recharge'
import { formatRechargeCny, rechargeRecoveryLabels } from '~/utils/recharge-receipts'

const props = defineProps<{ entry: RechargeCase; actor: string; locked: boolean }>()
const emit = defineEmits<{ submit: [action: RechargeCaseAction] }>()
const action = ref<RechargeCaseAction['type'] | ''>('')
const outcomeId = useId()
const reasonId = useId()
const error = ref('')
const draft = reactive({ outcome: '' as NonNullable<RechargeCase['evidence']>['outcome'] | '', evidenceId: '', digest: '', amountMinor: '', observedAt: '',
  artifactRef: '', settlementDomain: '', originalTradeNo: '', providerTradeId: '', merchantId: '', originalAmountMinor: '', reason: '' as NonNullable<RechargeCase['writeOff']>['reason'] | '', confirmed: false })
const actions = computed<RechargeCaseAction['type'][]>(() => {
  const result: RechargeCaseAction['type'][] = []
  const entry = props.entry
  if (entry.state === 'open' && !entry.evidence) result.push('submit_evidence')
  if (entry.state === 'evidence_review' && entry.evidence && !entry.evidence.approvedBy && entry.evidence.submittedBy !== props.actor) result.push('approve_evidence')
  if (entry.recovery === 'due' && !entry.writeOff) result.push('retry_recovery', 'propose_write_off')
  if (entry.recovery === 'due' && entry.writeOff && !entry.writeOff.approvedBy && entry.writeOff.proposedBy !== props.actor) result.push('approve_write_off')
  if (entry.state === 'open' || entry.state === 'evidence_review' || entry.state === 'closed_no_return') result.push('requery')
  return result
})
const evidenceFields = [
  { key: 'evidenceId', label: '外部凭证编号', max: 96 }, { key: 'artifactRef', label: '凭证档案引用', max: 96 },
  { key: 'digest', label: '凭证 SHA-256 摘要', max: 64 }, { key: 'settlementDomain', label: '结算域', max: 64 },
  { key: 'originalTradeNo', label: '原商户订单号', max: 32 }, { key: 'providerTradeId', label: '支付机构交易号', max: 128 },
  { key: 'merchantId', label: '商户编号', max: 64 }, { key: 'originalAmountMinor', label: '原订单金额（分）', max: 9 },
  { key: 'amountMinor', label: '凭证金额（分）', max: 9 }, { key: 'observedAt', label: '核实时间（UTC，例 2026-11-22T08:00:00.000Z）', max: 24 },
] as const
const reasonLabels = { policy: '按政策核销', insufficient_quota_irrecoverable: '剩余额度不足且无法追回' } as const
const nowLabel = computed(() => props.entry.kind === 'refund' ? '退款工单' : '拒付工单')
function choose(next: typeof action.value) {
  action.value = next; error.value = ''
  Object.assign(draft, { outcome: '', evidenceId: '', digest: '', amountMinor: '', observedAt: '', artifactRef: '', settlementDomain: '', originalTradeNo: '',
    providerTradeId: '', merchantId: '', originalAmountMinor: '', reason: '', confirmed: false })
}
function send() {
  const type = action.value, entry = props.entry
  if (!type || props.locked || !actions.value.includes(type)) return
  const expectedRevision = entry.revision
  let value: RechargeCaseAction | null = null
  if (type === 'submit_evidence' && draft.outcome && (draft.outcome === 'no_return' || (draft.outcome === 'dispute_loss') === (entry.kind === 'dispute'))) {
    value = evidenceAction({ outcome: draft.outcome, evidenceId: draft.evidenceId, digest: draft.digest, amountMinor: draft.amountMinor, observedAt: draft.observedAt,
      attestation: { sourceKind: 'provider_final_record', artifactRef: draft.artifactRef, settlementDomain: draft.settlementDomain,
        originalTradeNo: draft.originalTradeNo, providerTradeId: draft.providerTradeId, merchantId: draft.merchantId, currency: 'CNY', originalAmountMinor: draft.originalAmountMinor,
        finalStatus: draft.outcome === 'dispute_loss' ? 'dispute_loss_final' : draft.outcome === 'no_return' ? 'no_return_final' : 'return_final' } })
  } else if (type === 'approve_evidence' && draft.confirmed) value = approvalAction(entry, props.actor, draft.artifactRef, draft.digest)
  else if (type === 'propose_write_off' && draft.reason && draft.confirmed) value = { type, expectedRevision, reason: draft.reason }
  else if (type === 'approve_write_off' && draft.confirmed) value = { type, expectedRevision }
  else if (type === 'requery' || type === 'retry_recovery') value = { type, expectedRevision }
  if (!value) { error.value = '请核对必填字段、原始档案、金额和确认选项。'; return }
  error.value = ''
  emit('submit', value)
}
</script>

<template>
  <article class="min-w-0 space-y-4 rounded-lg border border-default p-4">
    <header class="flex flex-wrap items-center gap-2">
      <h3 class="font-semibold text-highlighted">{{ nowLabel }}</h3>
      <UBadge color="neutral" variant="subtle">{{ caseStateLabels[entry.state] }}</UBadge>
      <span v-if="rechargeRecoveryLabels[entry.recovery]" class="text-sm text-muted">{{ rechargeRecoveryLabels[entry.recovery] }}</span>
    </header>
    <div class="space-y-1 text-sm text-muted">
      <p>工单 <span class="break-all font-mono">{{ entry.caseId }}</span></p>
      <p>{{ formatDate(entry.updatedAt) }} · 版本 {{ entry.revision }}</p>
      <p v-if="entry.evidence">{{ caseOutcomeLabels[entry.evidence.outcome] }} · {{ formatRechargeCny(entry.evidence.amountMinor) }} · {{ entry.evidence.approvedBy ? '已独立复核' : '待独立复核' }}</p>
      <p v-if="entry.evidence">核实时间：<time :datetime="entry.evidence.observedAt">{{ formatDate(entry.evidence.observedAt) }}</time></p>
      <p v-if="entry.writeOff">{{ reasonLabels[entry.writeOff.reason] }} · {{ entry.writeOff.approvedBy ? '已独立复核' : '待独立复核' }}</p>
      <p v-if="entry.state === 'evidence_review' && entry.evidence?.submittedBy === actor || entry.recovery === 'due' && entry.writeOff?.proposedBy === actor">请由另一位已授权的充值运营人员复核。</p>
    </div>
    <div v-if="actions.length && !action" class="flex flex-wrap gap-2">
      <UButton v-for="item in actions" :key="item" type="button" color="neutral" variant="outline" size="sm" :disabled="locked" @click="choose(item)">{{ caseActionLabels[item] }}</UButton>
    </div>
    <form v-if="action" class="space-y-4 rounded-lg border border-default p-4" @submit.prevent="send">
      <h4 class="font-medium text-highlighted">{{ caseActionLabels[action] }}</h4>
      <fieldset :disabled="locked" class="min-w-0 space-y-4">
        <template v-if="action === 'submit_evidence'">
          <p class="text-sm text-muted">填写从支付机构最终记录取得的凭证。如果仍未核实，请先安排查单。</p>
          <div class="grid max-w-sm gap-1.5 text-sm font-medium">
            <label :for="outcomeId">凭证结论</label>
            <select :id="outcomeId" v-model="draft.outcome" required class="rounded-md border border-default bg-default px-2.5 py-1.5 text-highlighted">
              <option value="" disabled>请选择</option>
              <option v-if="entry.kind === 'refund'" value="full_return">全额退款</option><option v-if="entry.kind === 'refund'" value="partial_return">部分退款</option>
              <option v-if="entry.kind === 'dispute'" value="dispute_loss">拒付损失</option><option value="no_return">未发生退款</option>
            </select>
          </div>
          <div class="grid min-w-0 gap-4 lg:grid-cols-2">
            <label v-for="field in evidenceFields" :key="field.key" class="grid min-w-0 gap-1.5 text-sm font-medium">{{ field.label }}
              <input v-model="draft[field.key]" required :maxlength="field.max" autocomplete="off" class="min-w-0 rounded-md border border-default bg-default px-2.5 py-1.5 text-highlighted" />
            </label>
          </div>
        </template>
        <template v-else-if="action === 'approve_evidence' && entry.evidence">
          <p class="text-sm text-muted">独立打开受控档案，核对原订单及外部凭证。请从档案输入引用和摘要。</p>
          <dl class="grid gap-2 text-sm text-muted sm:grid-cols-2">
            <div><dt class="console-label">提交者</dt><dd class="break-all font-mono">{{ entry.evidence.submittedBy }}</dd></div>
            <div><dt class="console-label">凭证编号</dt><dd class="break-all font-mono">{{ entry.evidence.evidenceId }}</dd></div>
            <div><dt class="console-label">原订单金额（人民币）</dt><dd>{{ formatRechargeCny(entry.evidence.attestation.originalAmountMinor) }}</dd></div>
            <div><dt class="console-label">原商户订单号</dt><dd class="break-all font-mono">{{ entry.evidence.attestation.originalTradeNo }}</dd></div>
          </dl>
          <div class="grid gap-4 lg:grid-cols-2">
            <label class="grid min-w-0 gap-1.5 text-sm font-medium">核对后的档案引用<input v-model="draft.artifactRef" required maxlength="96" autocomplete="off" class="min-w-0 rounded-md border border-default bg-default px-2.5 py-1.5" /></label>
            <label class="grid min-w-0 gap-1.5 text-sm font-medium">核对后的 SHA-256 摘要<input v-model="draft.digest" required maxlength="64" autocomplete="off" class="min-w-0 rounded-md border border-default bg-default px-2.5 py-1.5" /></label>
          </div>
        </template>
        <div v-else-if="action === 'propose_write_off'" class="grid max-w-sm gap-1.5 text-sm font-medium">
          <label :for="reasonId">核销原因</label>
          <select :id="reasonId" v-model="draft.reason" required class="rounded-md border border-default bg-default px-2.5 py-1.5 text-highlighted">
            <option value="" disabled>请选择</option><option v-for="reason in writeOffReasons" :key="reason" :value="reason">{{ reasonLabels[reason] }}</option>
          </select>
        </div>
        <p v-if="action === 'requery'" class="text-sm text-muted">安排后台重新核对订单。请刷新队列查看最新结果。</p>
        <p v-if="action === 'retry_recovery'" class="text-sm text-muted">按已记录的原工单重试额度追回。</p>
        <label v-if="action === 'approve_evidence' || action === 'propose_write_off' || action === 'approve_write_off'" class="flex items-start gap-2 text-sm">
          <input v-model="draft.confirmed" type="checkbox" required class="mt-0.5 size-4 accent-primary" />
          <span>{{ action === 'approve_evidence' ? '我已独立核对外部最终凭证。' : '我已核对待追回额度及核销原因。' }}</span>
        </label>
        <p v-if="error" role="alert" class="text-sm text-error">{{ error }}</p>
        <div class="flex flex-wrap gap-2"><UButton type="submit" :disabled="locked">{{ action === 'submit_evidence' ? '提交凭证' : `确认${caseActionLabels[action]}` }}</UButton><UButton type="button" color="neutral" variant="outline" :disabled="locked" @click="choose('')">取消</UButton></div>
      </fieldset>
    </form>
  </article>
</template>
