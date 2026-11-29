import type { SoftwareGrantChangeResponse, SoftwarePlanResponse } from '@momo/platform-contracts'
import type { Ref } from 'vue'
import { errorStatus, platformError } from '~/utils/platform'
import { parseSoftwareIntent, softwareIntentPath, softwareIntentStoragePrefix, softwareOperationIsUncertain, type SoftwareIntent } from '~/utils/software-plans'

type Receipt = { kind: 'plan'; intent: Extract<SoftwareIntent, { kind: 'plan' }>; result: SoftwarePlanResponse }
  | { kind: 'grant'; intent: Extract<SoftwareIntent, { kind: 'grant' }>; result: SoftwareGrantChangeResponse }

export function useSoftwareOperation(actor: Ref<string | null>) {
  const { request } = usePlatform()
  const active = shallowRef<SoftwareIntent | null>(null)
  const receipt = shallowRef<Receipt | null>(null)
  const busy = ref(false)
  const error = ref('')
  const conflict = ref(false)
  let controller = new AbortController()

  const storageKey = () => actor.value ? `${softwareIntentStoragePrefix}${actor.value}` : null
  function restore() {
    if (!import.meta.client) return
    const key = storageKey()
    if (!key) return
    try {
      active.value = parseSoftwareIntent(sessionStorage.getItem(key))
    } catch {}
  }
  onMounted(restore)
  watch(actor, () => {
    controller.abort(); controller = new AbortController()
    active.value = null; receipt.value = null; busy.value = false; error.value = ''; conflict.value = false
    restore()
  }, { flush: 'sync' })
  onScopeDispose(() => controller.abort())

  async function submit(intent: SoftwareIntent): Promise<Receipt | null> {
    const key = storageKey()
    if (!import.meta.client || !key || busy.value || (active.value && active.value !== intent)) return null
    try { sessionStorage.setItem(key, JSON.stringify(intent)) }
    catch { error.value = '浏览器无法保留请求标识。启用此站点的会话存储后再提交。'; return null }
    const current = controller
    const currentScope = () => !current.signal.aborted && storageKey() === key
    active.value = intent
    error.value = ''
    conflict.value = false
    busy.value = true
    receipt.value = null
    const options = { body: intent.body, credentials: 'same-origin' as const, retry: 0, signal: AbortSignal.any([current.signal, AbortSignal.timeout(15_000)]) }
    const clear = () => {
      active.value = null
      try { sessionStorage.removeItem(key) } catch {}
    }
    try {
      const path = softwareIntentPath(intent)
      const result: Receipt = intent.kind === 'plan'
        ? { kind: 'plan', intent, result: await request<SoftwarePlanResponse>(path, { ...options, method: 'POST' }) }
        : { kind: 'grant', intent, result: await request<SoftwareGrantChangeResponse>(path, { ...options, method: 'PUT' }) }
      if (!currentScope()) return null
      clear()
      receipt.value = result
      return result
    } catch (failure) {
      if (!currentScope()) return null
      const status = errorStatus(failure)
      if (softwareOperationIsUncertain(status)) {
        error.value = '结果尚未确认。请重试原请求，平台会返回已经提交的回执，避免重复发放或撤销。'
      } else {
        clear()
        conflict.value = status === 409
        error.value = platformError(failure, '操作未完成，请检查权限和当前版本。')
      }
      return null
    } finally { if (currentScope()) busy.value = false }
  }
  return { active, receipt, busy, error, conflict, submit }
}
