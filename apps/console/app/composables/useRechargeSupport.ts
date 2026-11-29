import type { RechargeAttentionItem, RechargeCase, RechargeCaseAction, RechargeCaseQueueItem, RechargePage } from '@momo/platform-contracts'
import { errorStatus } from '~/utils/platform'
import { parseCaseQueue, parseRechargeAttention, parseRechargeCases, parseRechargeCommand, rechargeErrorDetails, rechargeOperationErrors, rechargeOperationsPath } from '~/utils/recharge'
import { isRechargeId, isRecord } from '~/utils/recharge-receipts'

export type RechargeTarget = { accountId: string; receiptId: string }
export type RechargeSupportAction = { kind: RechargeCase['kind'] } | { caseId: string; action: RechargeCaseAction }
type QueueName = 'attention' | 'cases'
type Command = { path: string; body: { operationId: string } & ({ kind: RechargeCase['kind'] } | { action: RechargeCaseAction }); receiptId: string; caseId?: string }
const casePath = (target: RechargeTarget) => `${rechargeOperationsPath}/accounts/${target.accountId}/orders/${target.receiptId}/cases`
const denied = (error: unknown) => [401, 403].includes(errorStatus(error) ?? 0)
const errorMessage = (code: string | null) => code && Object.hasOwn(rechargeOperationErrors, code)
  ? rechargeOperationErrors[code as keyof typeof rechargeOperationErrors] : '操作未完成，请刷新工单核对。'

export function useRechargeSupport() {
  const { session, request, scopedOidc } = usePlatform()
  const actor = computed(() => !scopedOidc.value && session.value?.platformOperator ? session.value.user.id : '')
  const access = ref<'loading' | 'ready' | 'denied' | 'unavailable'>('loading')
  const attention = shallowRef<RechargePage<RechargeAttentionItem> | null>(null)
  const cases = shallowRef<RechargePage<RechargeCaseQueueItem> | null>(null)
  const cursors = reactive<Record<QueueName, string[]>>({ attention: [''], cases: [''] })
  const loading = reactive({ attention: false, cases: false })
  const errors = reactive({ attention: false, cases: false })
  const target = shallowRef<RechargeTarget | null>(null)
  const detail = shallowRef<RechargeCase[] | null>(null)
  const detailState = ref<'loading' | 'ready' | 'not_found' | 'unavailable'>('loading')
  const pending = shallowRef<Command | null>(null)
  const busy = ref(false)
  const notice = ref('')
  let controller = new AbortController()
  let detailController: AbortController | undefined
  const queueControllers: Partial<Record<QueueName, AbortController>> = {}
  let mounted = false
  const opts = (signal: AbortSignal) => ({ credentials: 'same-origin' as const, retry: 0 as const, signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })

  function reset(next: typeof access.value) {
    controller.abort(); controller = new AbortController()
    detailController?.abort()
    queueControllers.attention?.abort(); queueControllers.cases?.abort()
    access.value = next; attention.value = null; cases.value = null; target.value = null; detail.value = null
    loading.attention = false; loading.cases = false; errors.attention = false; errors.cases = false
    cursors.attention = ['']; cursors.cases = ['']; detailState.value = 'loading'; pending.value = null; busy.value = false; notice.value = ''
  }

  async function loadQueue(kind: QueueName) {
    if (!mounted || !actor.value || access.value === 'denied') return
    queueControllers[kind]?.abort()
    const active = queueControllers[kind] = new AbortController(), current = controller
    const isCurrent = () => mounted && !active.signal.aborted && !current.signal.aborted
    const cursor = cursors[kind].at(-1)
    loading[kind] = true; errors[kind] = false
    try {
      const response = await request<unknown>(`${rechargeOperationsPath}/${kind}`, { ...opts(active.signal), query: { limit: '20', ...(cursor ? { cursor } : {}) } })
      if (!isCurrent()) return
      if (kind === 'attention') {
        const result = parseRechargeAttention(response)
        if (!result || result.nextCursor === cursor) throw new Error('attention page')
        attention.value = result
      } else {
        const result = parseCaseQueue(response)
        if (!result || result.nextCursor === cursor) throw new Error('case page')
        cases.value = result
      }
    } catch (error) {
      if (!isCurrent()) return
      if (denied(error)) reset('denied')
      else {
        errors[kind] = true
        if (kind === 'attention') attention.value = null
        else cases.value = null
      }
    } finally { if (isCurrent()) loading[kind] = false }
  }

  async function refreshAccess() {
    reset(actor.value ? 'loading' : 'denied')
    if (!mounted || !actor.value) return
    const current = controller
    await Promise.all([loadQueue('attention'), loadQueue('cases')])
    if (!current.signal.aborted) access.value = attention.value || cases.value ? 'ready' : 'unavailable'
  }
  function changePage(kind: QueueName, next?: string) {
    if (loading[kind] || next !== undefined && cursors[kind].includes(next) || next === undefined && cursors[kind].length < 2) return
    cursors[kind] = next ? [...cursors[kind], next] : cursors[kind].slice(0, -1)
    return loadQueue(kind)
  }

  async function loadDetail() {
    const selected = target.value
    if (!selected || access.value !== 'ready') return
    detailController?.abort()
    const active = detailController = new AbortController(), current = controller
    const isCurrent = () => mounted && !active.signal.aborted && !current.signal.aborted && selected === target.value
    detailState.value = 'loading'; detail.value = null
    try {
      const value = parseRechargeCases(await request<unknown>(casePath(selected), opts(active.signal)), selected.receiptId)
      if (!isCurrent()) return
      detail.value = value?.items ?? null
      detailState.value = value ? 'ready' : 'unavailable'
    } catch (error) {
      if (!isCurrent()) return
      if (denied(error)) reset('denied')
      else detailState.value = errorStatus(error) === 404 ? 'not_found' : 'unavailable'
    }
  }
  function select(selected: RechargeTarget) {
    if (access.value !== 'ready' || busy.value || pending.value || !isRechargeId(selected.accountId) || !isRechargeId(selected.receiptId)) return
    target.value = { accountId: selected.accountId, receiptId: selected.receiptId }; notice.value = ''
    return loadDetail()
  }

  async function send() {
    const original = pending.value, selected = target.value, current = controller
    if (!mounted || access.value !== 'ready' || !original || !selected || busy.value) return
    const isCurrent = () => mounted && !current.signal.aborted && target.value === selected
    busy.value = true; notice.value = ''
    try {
      let reply: unknown
      try { reply = await request(original.path, { ...opts(current.signal), method: 'POST', body: original.body }) }
      catch (error) {
        if (!isCurrent()) return
        if (denied(error)) { reset('denied'); return }
        if (errorStatus(error) === 409 && isRecord(error)) reply = error.data
        else throw error
      }
      if (!isCurrent()) return
      const output = parseRechargeCommand(reply, original.body.operationId, original.receiptId, original.caseId)?.command
      if (!output) {
        const code = rechargeErrorDetails(reply)
        if (code === 'operation_conflict') { notice.value = '原请求编号发生冲突，请联系平台管理员核对。'; return }
        throw new Error('command receipt')
      }
      if (output.status === 'pending') { notice.value = '原操作仍在处理。使用相同请求查询或重试。'; return }
      pending.value = null
      notice.value = output.status === 'applied' ? '已收到操作回执，正在刷新工单。' : errorMessage(output.errorCode)
      await Promise.all([loadDetail(), loadQueue('attention'), loadQueue('cases')])
      if (isCurrent() && output.status === 'applied') notice.value = detailState.value === 'ready' ? '工单已刷新。' : '已收到操作回执，暂时无法刷新工单。'
    } catch (error) {
      if (!isCurrent()) return
      const status = errorStatus(error), code = isRecord(error) ? rechargeErrorDetails(error.data) : null
      if (status === 400 && code === 'invalid_request' || status === 404 && (code === 'not_found' || code === 'case_not_found')) {
        pending.value = null
        notice.value = errorMessage(code)
        await loadDetail()
      } else notice.value = '结果尚未确认。使用相同请求查询或重试；不会生成新编号。'
    } finally { if (isCurrent()) busy.value = false }
  }
  function submit(value: RechargeSupportAction) {
    const selected = target.value
    if (!mounted || access.value !== 'ready' || !selected || detailState.value !== 'ready' || busy.value || pending.value) return
    const operationId = crypto.randomUUID()
    if ('caseId' in value) {
      if (!detail.value?.some(entry => entry.caseId === value.caseId)) return
      pending.value = { path: `${casePath(selected)}/${value.caseId}/actions`, body: { operationId, action: value.action }, caseId: value.caseId, receiptId: selected.receiptId }
    } else {
      if (detail.value?.some(entry => entry.kind === value.kind)) return
      pending.value = { path: casePath(selected), body: { operationId, kind: value.kind }, receiptId: selected.receiptId }
    }
    return send()
  }
  onMounted(() => { mounted = true; void refreshAccess() })
  watch(actor, () => { void refreshAccess() }, { flush: 'sync' })
  onBeforeUnmount(() => { mounted = false; reset('denied') })
  return { actor, access, attention, cases, cursors, loading, errors, target, detail, detailState, pending, busy, notice, refreshAccess, loadQueue, changePage, select, loadDetail, send, submit }
}
