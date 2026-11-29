import { isAbsolute } from "node:path";
import type { RuntimeSnapshot } from "../../packages/platform-contracts/src/runtime-snapshot.ts";
import { hostedWorkspaceConfiguration } from "./runtime-config.ts";
import { createRuntimeSettings, readPrivateRuntimeFile, runtimeSettingsLimit, runtimeTokenPattern, workspaceUuidPattern,
  type RuntimeSnapshotBinding } from "./runtime-settings.ts";

const runtimePath = "/api/platform/v1/runtime/self";
const refreshMs = 10_000;
const requestDeadlineMs = 5_000;

export function runtimeClientConfiguration(env: NodeJS.ProcessEnv): { binding: RuntimeSnapshotBinding; token: string } | null {
  const hosted = hostedWorkspaceConfiguration(env);
  const bindingId = env.MOMO_RUNTIME_BINDING_ID, tokenFile = env.MOMO_RUNTIME_TOKEN_FILE;
  if (!hosted?.workspaceId || !bindingId || !workspaceUuidPattern.test(bindingId) || !tokenFile || !isAbsolute(tokenFile)) return null;
  const token = readPrivateRuntimeFile(tokenFile, 128)?.replace(/\n$/, "");
  if (!token || !runtimeTokenPattern.test(token)) return null;
  return { token, binding: { bindingId, workspaceId: hosted.workspaceId, workspaceSlug: hosted.workspace,
    platformOrigin: hosted.admin.origin, publicOrigin: hosted.tenant.origin } };
}

async function readSnapshot(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > runtimeSettingsLimit)) throw new Error("Invalid runtime response size");
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) throw new Error("Invalid runtime response type");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing runtime response");
  try {
    let size = 0;
    const chunks: Uint8Array<ArrayBufferLike>[] = [];
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > runtimeSettingsLimit) throw new Error("Runtime response is too large");
      chunks.push(value);
    }
    signal.throwIfAborted();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } finally { void reader.cancel().catch(() => {}); }
}

export function createRuntimeSnapshotClient(options: {
  platformOrigin: string;
  token: string;
  state: ReturnType<typeof createRuntimeSettings>;
  beforeInstall?: (snapshot: RuntimeSnapshot) => Promise<void>;
  changed?: () => void | Promise<void>;
}) {
  const { platformOrigin, token, state, beforeInstall, changed } = options;
  const origin = new URL(platformOrigin);
  if (origin.protocol !== "https:" || origin.origin !== platformOrigin || !runtimeTokenPattern.test(token)) {
    throw new Error("A fixed HTTPS platform origin and runtime credential are required");
  }
  const shutdown = new AbortController();
  let interval: ReturnType<typeof setInterval> | undefined, expiry: ReturnType<typeof setTimeout> | undefined, pending: Promise<boolean> | undefined;
  let expiring = Promise.resolve();
  function exchange<T>(path: string, body: string | undefined, handle: (response: Response, signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(requestDeadlineMs)]);
    return (async () => {
      const response = await fetch(new URL(path, origin), {
        method: body === undefined ? "GET" : "POST", cache: "no-store", credentials: "omit", redirect: "error", signal,
        headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body,
      });
      try { return await handle(response, signal); }
      finally { if (response.body && !response.body.locked) void response.body.cancel().catch(() => {}); }
    })();
  }
  const disconnect = async () => {
    clearTimeout(expiry);
    state.disconnected();
    await changed?.();
  };
  async function apply(): Promise<boolean> {
    try {
      const input = await exchange(runtimePath, undefined, (response, signal) => {
        if (response.status !== 200) throw new Error("Runtime snapshot unavailable");
        return readSnapshot(response, signal);
      });
      if (shutdown.signal.aborted) return false;
      const snapshot = state.accept(input);
      if (!snapshot) { await disconnect(); return false; }
      clearTimeout(expiry);
      await expiring;
      await beforeInstall?.(snapshot);
      if (shutdown.signal.aborted) return false;
      const receipt = state.install(snapshot);
      if (!receipt) { await disconnect(); return false; }
      clearTimeout(expiry);
      expiry = setTimeout(() => { expiring = disconnect().catch(() => {}); }, state.leaseRemainingMs());
      expiry.unref();
      await changed?.();
      const accepted = await exchange(`${runtimePath}/applied`, JSON.stringify(receipt), async response => response.status === 204);
      if (!accepted) await disconnect();
      return accepted;
    } catch { await disconnect().catch(() => {}); return false; }
  }
  function refresh(): Promise<boolean> {
    if (shutdown.signal.aborted) return Promise.resolve(false);
    return pending ??= apply().finally(() => { pending = undefined; });
  }
  return {
    refresh,
    start() {
      if (interval || shutdown.signal.aborted) return;
      interval = setInterval(() => { void refresh(); }, refreshMs);
      interval.unref();
      void refresh();
    },
    close() {
      shutdown.abort();
      clearInterval(interval);
      clearTimeout(expiry);
      state.disconnected();
    },
  };
}
