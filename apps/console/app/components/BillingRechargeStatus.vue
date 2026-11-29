<script setup lang="ts">
import type { RechargeReceipt } from '~/utils/recharge-receipts'
import { formatRechargeCny, rechargeRecoveryLabels, rechargeResolutionLabels, rechargeStateColor, rechargeStateLabels } from '~/utils/recharge-receipts'

defineProps<{ receipt: RechargeReceipt }>()
</script>

<template>
  <div class="min-w-0 space-y-1" aria-live="polite" aria-atomic="true">
    <UBadge :color="rechargeStateColor(receipt)" variant="subtle" class="max-w-full whitespace-normal break-words">{{ rechargeStateLabels[receipt.state] }}</UBadge>
    <p v-if="rechargeResolutionLabels[receipt.resolution]" class="text-xs text-muted">
      {{ rechargeResolutionLabels[receipt.resolution] }}<span v-if="receipt.recordedReturnMinor !== '0'" class="break-all tabular-nums">：{{ formatRechargeCny(receipt.recordedReturnMinor) }}</span>
    </p>
    <p v-if="rechargeRecoveryLabels[receipt.recovery]" class="text-xs text-muted">{{ rechargeRecoveryLabels[receipt.recovery] }}</p>
  </div>
</template>
