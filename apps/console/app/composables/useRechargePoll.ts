import type { Ref } from 'vue'

export function useRechargePoll(scope: Readonly<Ref<unknown>>, ready: Readonly<Ref<boolean>>, refresh: () => Promise<unknown>) {
  const delays = [2_000, 5_000, 15_000]
  let timer: ReturnType<typeof setTimeout> | undefined
  let next = 0
  let mounted = false
  function stop() { if (timer !== undefined) clearTimeout(timer); timer = undefined }
  function schedule() {
    stop()
    const delay = delays[next]
    if (!mounted || document.visibilityState !== 'visible' || !ready.value || delay === undefined) return
    timer = setTimeout(() => {
      if (!ready.value || document.visibilityState !== 'visible') return
      next++
      void refresh().catch(() => {}).finally(schedule)
    }, delay)
  }
  watch(scope, () => { next = 0; schedule() }, { flush: 'sync' })
  watch(ready, schedule)
  onMounted(() => { mounted = true; document.addEventListener('visibilitychange', schedule); schedule() })
  onBeforeUnmount(() => { mounted = false; document.removeEventListener('visibilitychange', schedule); stop() })
}
