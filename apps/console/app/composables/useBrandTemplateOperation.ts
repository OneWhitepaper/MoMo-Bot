import type { BrandTemplateReceipt } from '@momo/platform-contracts'
import { brandIntentBody, brandIntentForStorage, brandIntentPath, brandIntentStoragePrefix, brandReceiptMatches,
  operatorBase, operatorErrorCode, operatorPagePath, parseStoredBrandIntent, type BrandIntent, type StoredBrandIntent } from '~/utils/operator-console'
import { errorStatus, platformError } from '~/utils/platform'

export function useBrandTemplateOperation() {
  const { session, request, invalidateOperatorSession } = usePlatform()
  const actor = computed(() => !session.value?.oidc && session.value?.platformOperator === true ? session.value.user.id : null)
  const descriptor = shallowRef<StoredBrandIntent | null>(null)
  const body = shallowRef<BrandIntent | null>(null)
  const receipt = shallowRef<BrandTemplateReceipt | null>(null)
  const busy = ref(false)
  const issue = ref('')
  const conflict = shallowRef<{ intent: BrandIntent; code: string } | null>(null)
  let controller: AbortController | undefined
  const storageKey = (id: string) => brandIntentStoragePrefix + id
  function persist(value: StoredBrandIntent | null) {
    const id = actor.value
    if (!id || !import.meta.client) return
    try {
      if (value) sessionStorage.setItem(storageKey(id), JSON.stringify(value))
      else sessionStorage.removeItem(storageKey(id))
    } catch {}
  }
  function dispose() {
    controller?.abort()
    controller = undefined
  }
  function complete(result: BrandTemplateReceipt) {
    persist(null)
    descriptor.value = body.value = null
    issue.value = ''
    receipt.value = result
  }
  function readState() {
    dispose()
    descriptor.value = body.value = receipt.value = conflict.value = null
    busy.value = false
    issue.value = ''
    const id = actor.value
    if (!id || !import.meta.client) return
    try { descriptor.value = parseStoredBrandIntent(sessionStorage.getItem(storageKey(id))) } catch {}
    if (descriptor.value) void recover()
  }
  async function execute(mode: 'write' | 'recover') {
    const id = actor.value
    const selected = descriptor.value
    const operation = body.value
    if (!id || !selected || busy.value || (mode === 'write' && !operation)) return
    const current = controller = new AbortController()
    const isCurrent = () => current === controller && !current.signal.aborted && actor.value === id && descriptor.value === selected
    const options = () => ({ credentials: 'same-origin' as const, retry: 0, signal: AbortSignal.any([current.signal, AbortSignal.timeout(10_000)]) })
    async function recoverOnce() {
      const endpoint = operatorPagePath(`${operatorBase}/brand-template-operations/${selected!.requestId}`, { scope: selected!.scope })
      const result = await request<unknown>(endpoint, options())
      if (isCurrent() && brandReceiptMatches(result, selected!, operation ?? undefined)) complete(result)
      else if (isCurrent()) issue.value = '返回的回执与本次操作不一致。请稍后重新核对。'
    }
    function denied(reason: unknown) {
      const status = errorStatus(reason)
      if (status === 401 || status === 403 && operatorErrorCode(reason) === 'operator_required') {
        invalidateOperatorSession(id!, status)
        return true
      }
      return false
    }
    busy.value = true
    issue.value = ''
    try {
      if (mode === 'write' && operation) {
        try {
          const result = await request(brandIntentPath(selected), { ...options(), method: 'POST', body: brandIntentBody(operation) })
          if (!isCurrent()) return
          if (brandReceiptMatches(result, selected, operation)) { complete(result); return }
        } catch (reason) {
          if (!isCurrent() || denied(reason)) return
          const status = errorStatus(reason)
          const code = operatorErrorCode(reason)
          if (status && status < 500 && status !== 408 && status !== 429) {
            persist(null)
            descriptor.value = body.value = null
            if (status === 409 && code) conflict.value = { intent: operation, code }
            issue.value = platformError(reason, '这次操作没有保存。请检查后重试。')
            return
          }
        }
      }
      if (isCurrent()) await recoverOnce()
    } catch (reason) {
      if (isCurrent() && !denied(reason)) {
        issue.value = errorStatus(reason) === 404 ? '暂未查到已保存的回执。可以再次核对；若原请求仍在此页，也可用相同内容重试。'
          : '暂时无法核对回执。请稍后重试。'
      }
    } finally {
      if (controller === current) { busy.value = false; controller = undefined }
    }
  }
  function begin(intent: BrandIntent) {
    if (!actor.value || descriptor.value || busy.value) return
    receipt.value = conflict.value = null
    body.value = intent
    descriptor.value = brandIntentForStorage(intent)
    persist(descriptor.value)
    return execute('write')
  }
  function recover() { return execute('recover') }
  function retry() { if (body.value) return execute('write') }
  function dismiss() {
    if (busy.value) return
    persist(null)
    descriptor.value = body.value = null
    issue.value = ''
  }
  watch(actor, readState, { flush: 'sync' })
  onMounted(readState)
  onScopeDispose(dispose)
  return { actor, descriptor, receipt, busy, issue, conflict, canRetry: computed(() => body.value !== null), begin, recover, retry, dismiss }
}
