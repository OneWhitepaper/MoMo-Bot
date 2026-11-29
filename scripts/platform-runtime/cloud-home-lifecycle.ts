export function createCloudHomeLifecycle(parent: AbortSignal | undefined, finish: (failures: unknown[]) => Promise<void>) {
  const controller = new AbortController(), signal = controller.signal;
  const running = new Set<Promise<unknown>>(), cleanup: Array<() => Promise<unknown>> = [];
  let closing: Promise<void> | undefined, registrationClosed = false;
  function close(reason?: unknown): Promise<void> {
    if (closing) return closing;
    closing = Promise.resolve().then(async () => {
      await Promise.allSettled(running);
      registrationClosed = true;
      parent?.removeEventListener("abort", onAbort);
      const failures: unknown[] = [];
      for (const action of cleanup.reverse()) try { await action(); } catch (error) { failures.push(error); }
      await finish(failures);
    });
    controller.abort(reason);
    return closing;
  }
  function onAbort() { void close(parent?.reason).catch(() => {}); }
  parent?.addEventListener("abort", onAbort, { once: true });
  if (parent?.aborted) onAbort();
  return {
    signal, close,
    run<T>(work: () => Promise<T>): Promise<T> {
      if (signal.aborted) return Promise.reject(signal.reason);
      const job = Promise.resolve().then(() => { signal.throwIfAborted(); return work(); });
      running.add(job);
      const settled = () => { running.delete(job); };
      void job.then(settled, settled);
      return job;
    },
    registerCleanup(action: () => Promise<unknown>) {
      if (registrationClosed) throw new Error("Cloud fixture cleanup registration closed");
      cleanup.push(action);
    },
  };
}
