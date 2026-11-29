import type { RechargeMethod, RechargeOffer, RechargeOperation, RechargeQuote, RechargeReceipt } from '@momo/platform-contracts'
import type { Ref } from 'vue'
import { errorStatus } from '~/utils/platform'
import { checkoutPathFor, openRechargeOrder, parseRechargeIntent, parseRechargeOffers, parseRechargeOperation, parseRechargeQuote, rechargeErrorDetails, rechargeIntentKey, rechargeOperationErrors, rechargePathFor } from '~/utils/recharge'
import type { RechargeIntent } from '~/utils/recharge'
import { isRechargeId, isRecord, parseRechargeReceipt, parseRechargeReceiptPage } from '~/utils/recharge-receipts'

type OfferState = 'loading' | 'ready' | 'inactive' | 'forbidden' | 'unavailable'
export function useRechargePurchase(account: Readonly<Ref<string>>, historyReady: Readonly<Ref<boolean>>, historyHasOpen: Readonly<Ref<boolean>>, refreshHistory: () => Promise<unknown>) {
  const { session, request } = usePlatform()
  const actor = computed(() => session.value?.user.id ?? '')
  const key = computed(() => actor.value && isRechargeId(account.value) ? rechargeIntentKey(actor.value, account.value) : '')
  const offers = shallowRef<RechargeOffer[]>([])
  const offerState = ref<OfferState>('loading')
  const quote = shallowRef<RechargeQuote | null>(null)
  const submitted = shallowRef<RechargeReceipt | null>(null)
  const intent = shallowRef<RechargeIntent | null>(null)
  const blocked = ref(false)
  const storageReady = ref(false)
  const mayRetry = ref(false)
  const busy = ref(false)
  const notice = ref('')
  const checking = computed(() => intent.value !== null)
  const enabled = computed(() => !!key.value && storageReady.value && historyReady.value && !historyHasOpen.value && !blocked.value && !intent.value && offerState.value === 'ready')
  let controller = new AbortController()
  let offerRequest = 0
  let mounted = false
  function scope() {
    const id = account.value, storage = key.value, current = controller
    return { id, storage, current: () => mounted && !!storage && storage === key.value && !current.signal.aborted,
      options: () => ({ retry: 0 as const, credentials: 'same-origin' as const, signal: AbortSignal.any([current.signal, AbortSignal.timeout(12_000)]) }) }
  }

  async function loadOffers() {
    const current = scope(), seq = ++offerRequest
    if (!current.current()) return
    offerState.value = 'loading'
    offers.value = []
    try {
      const response = await request<unknown>(`${rechargePathFor(current.id)}/offers`, current.options())
      if (seq !== offerRequest || !current.current()) return
      const parsed = parseRechargeOffers(response)
      offerState.value = parsed ? 'ready' : 'unavailable'
      offers.value = parsed?.items ?? []
    } catch (error) {
      if (seq !== offerRequest || !current.current()) return
      const status = errorStatus(error)
      offerState.value = status === 409 ? 'inactive' : status === 401 || status === 403 ? 'forbidden' : 'unavailable'
    }
  }

  function restore() {
    const current = scope()
    if (!current.current()) return
    try {
      const raw = sessionStorage.getItem(current.storage)
      intent.value = raw === null ? null : parseRechargeIntent(raw, current.id)
      if (raw !== null && !intent.value) throw new Error('session storage intent')
      storageReady.value = true
    } catch { notice.value = '浏览器无法读取充值请求记录。请检查此站点的会话存储后刷新。'; return }
    void loadOffers()
    if (intent.value) void resolve('read')
  }
  function reset() {
    controller.abort(); controller = new AbortController()
    offerState.value = 'loading'; offers.value = []; quote.value = null; submitted.value = null; intent.value = null
    blocked.value = false; storageReady.value = false; mayRetry.value = false; busy.value = false; notice.value = ''
  }
  watch(key, () => { reset(); restore() }, { flush: 'sync' })
  onMounted(() => { mounted = true; restore() })
  onBeforeUnmount(() => { mounted = false; reset() })
  watch(historyHasOpen, value => { if (value) quote.value = null }, { flush: 'sync' })

  async function getQuote(offerId: string, method: RechargeMethod) {
    if (!enabled.value || busy.value || !offers.value.some(offer => offer.offerId === offerId && offer.methods.includes(method))) return
    const current = scope()
    if (!current.current()) return
    quote.value = null; submitted.value = null; notice.value = ''; busy.value = true
    try {
      const value = parseRechargeQuote(await request(`${rechargePathFor(current.id)}/quotes`, { ...current.options(), method: 'POST', body: { offerId, method } }))
      if (!current.current()) return
      if (!value || value.offerId !== offerId || value.method !== method || Date.parse(value.expiresAt) <= Date.now()) throw new Error('quote validation')
      if (enabled.value) quote.value = value
    } catch (error) {
      if (current.current()) notice.value = errorStatus(error) === 403 ? '当前账号无法为该计费账户报价。' : '暂时无法取得有效报价，请重试。'
    } finally { if (current.current()) busy.value = false }
  }

  async function complete(current: ReturnType<typeof scope>, operation: RechargeOperation) {
    if (operation.status === 'pending') { mayRetry.value = false; return }
    const receiptId = operation.receiptId
    if (operation.status === 'mapped' && receiptId) {
      mayRetry.value = false
      const value = parseRechargeReceipt(await request<unknown>(`${rechargePathFor(current.id)}/orders/${receiptId}`, current.options()))
      if (!current.current()) return
      if (!value || value.receiptId !== receiptId || !checkoutPathFor(current.id, receiptId)) throw new Error('receipt validation')
      submitted.value = value
    } else if (operation.errorCode === 'open_order_exists' || operation.errorCode === 'operation_conflict') {
      const page = parseRechargeReceiptPage(await request<unknown>(`${rechargePathFor(current.id)}/orders`, { ...current.options(), query: { limit: '25' } }))
      if (!current.current()) return
      if (!page?.items.length || page.nextCursor && !page.items.some(openRechargeOrder)) return
      notice.value = rechargeOperationErrors[operation.errorCode]
    } else {
      notice.value = operation.errorCode && Object.hasOwn(rechargeOperationErrors, operation.errorCode)
        ? rechargeOperationErrors[operation.errorCode as keyof typeof rechargeOperationErrors]
        : '原创建请求已结束，没有创建新订单。'
    }
    blocked.value = true
    await refreshHistory()
    if (!current.current()) return
    try { sessionStorage.removeItem(current.storage) }
    catch { notice.value = '浏览器无法清除原充值记录，请刷新后查看原订单。'; return }
    intent.value = null
    blocked.value = false
    mayRetry.value = false
  }

  async function resolve(mode: 'read' | 'submit') {
    const current = scope(), original = intent.value
    if (!current.current() || !original || original.accountId !== current.id || busy.value) return
    const { operationId, quoteId } = original
    const path = rechargePathFor(current.id)
    busy.value = true; notice.value = ''
    let known = false
    try {
      const result = mode === 'submit'
        ? await request(`${path}/orders`, { ...current.options(), method: 'POST', body: { operationId, quoteId } })
        : await request<unknown>(`${path}/operations/${operationId}`, current.options())
      if (!current.current()) return
      const operation = parseRechargeOperation(result, operationId)?.operation
      if (!operation) throw new Error('operation validation')
      known = true
      await complete(current, operation)
    } catch (error) {
      if (!current.current()) return
      const status = errorStatus(error)
      const code = isRecord(error) ? rechargeErrorDetails(error.data) : null
      if (!known && mode === 'submit' && status === 400 && code === 'invalid_request') {
        await complete(current, { operationId, status: 'rejected', receiptId: null, errorCode: code })
      } else {
        mayRetry.value = !known && status !== 401 && status !== 403
        notice.value = status === 401 || status === 403 ? '当前账号无法查看原充值请求。请恢复访问权限后再核对。'
          : '订单结果尚未确认。请先查询原请求；如需重试，会使用原编号和报价。'
      }
    } finally { if (current.current()) busy.value = false }
  }
  useRechargePoll(computed(() => intent.value?.operationId), computed(() => !!intent.value && !busy.value), () => resolve('read'))

  async function confirm() {
    const current = scope(), accepted = quote.value
    if (!current.current() || !accepted || !enabled.value || busy.value) return
    if (Date.parse(accepted.expiresAt) <= Date.now()) { quote.value = null; notice.value = rechargeOperationErrors.quote_expired; return }
    try {
      const existing = sessionStorage.getItem(current.storage)
      const next = existing === null ? { accountId: current.id, quoteId: accepted.quoteId, operationId: crypto.randomUUID() } : parseRechargeIntent(existing, current.id)
      if (!next) throw new Error('pending recharge intent')
      if (existing === null) sessionStorage.setItem(current.storage, JSON.stringify(next))
      intent.value = next
      quote.value = null
      await resolve(existing === null ? 'submit' : 'read')
    } catch { notice.value = '浏览器无法保留充值请求编号。请检查此站点的会话存储后刷新。' }
  }

  return { offers, offerState, quote, submitted, intent, busy, notice, checking, enabled, storageReady, mayRetry, loadOffers, getQuote, confirm,
    dismissQuote: () => { quote.value = null; submitted.value = null }, check: () => resolve('read'), retry: () => { if (mayRetry.value) return resolve('submit') } }
}
