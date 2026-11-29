import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { CloudHomeModelSnapshot, CloudHomeSelfIdentity } from "../../packages/platform-contracts/src/cloud-home.ts";
import type { ModelCatalog } from "../../packages/platform-contracts/src/runtime.ts";
import type { CloudHomeModelState } from "../../shared/runtime-capabilities.ts";
import type { InstanceConfigMap, ModelSelection, ProviderInstance } from "../contracts.ts";
import type { ProviderRegistry } from "../harness/registry.ts";
import type { CloudHomeConfig } from "./runtime-config.ts";
import { managedModelInstanceConfigs } from "./managed-model-instances.ts";

export const CLOUD_MODEL_UNAVAILABLE = "Cloud model access is unavailable. Check the Cloud console or choose a personal model.";
export function cloudModelSelectionPinned(enrolled: boolean, supplied: boolean, present: boolean): boolean {
  return supplied || (enrolled && !present);
}
const model = z.string().min(1).max(255).refine(value => Buffer.byteLength(value) <= 255 && value === value.trim() && !/[\p{Cc},*]/u.test(value));
const models = z.array(model).max(100).refine(values => new Set(values).size === values.length);
const catalog = z.strictObject({ anthropic: models, openai: models, openrouter: models });
const positive = z.number().int().positive().safe();
const snapshotSchema = z.strictObject({
  version: z.literal(1), bindingId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
  machineId: z.string(), role: z.enum(["home", "team"]), publicOrigin: z.string(), teamId: z.string().nullable(),
  generation: positive, accessEpoch: positive, modelEpoch: positive, issuedAt: positive, expiresAt: positive,
  models: z.union([
    z.strictObject({ status: z.enum(["unconfigured", "wallet_inactive", "pending", "unavailable"]) }),
    z.strictObject({ status: z.literal("ready"), catalog, token: z.string().regex(/^mchm_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/), tokenExpiresAt: positive }),
  ]),
});

class RefusedLease extends Error {}
async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (response.status !== 200 || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "") || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new RefusedLease();
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 32_768) throw new RefusedLease();
      chunks.push(part.value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new RefusedLease(); }
  } finally { signal.removeEventListener("abort", abort); await reader.cancel().catch(() => {}); }
}

export function createCloudHomeModelSource(options: {
  config: CloudHomeConfig;
  registry: Pick<ProviderRegistry, "get" | "entries" | "load" | "dispose" | "forgetSnapshots">;
  dataDirectory: string;
  fetchImpl?: typeof fetch;
  beforeReplace(ids: string[]): Promise<void>;
  afterReplace(ids: string[]): void;
  acceptMembership(snapshot: CloudHomeModelSnapshot): Promise<boolean>;
  invalidateMembership(reason: "revoked" | "expired"): void;
  now?: () => number;
  cli?: (provider: "anthropic" | "openai") => string;
  providerReady?(instance: ProviderInstance): boolean;
  modelsEnabled?: boolean;
}) {
  const { config, registry } = options, now = options.now ?? Date.now;
  const enrollment = config.enrollment;
  const identity: CloudHomeSelfIdentity = { machineId: config.machineId, role: config.role, publicOrigin: config.publicOrigin, teamId: config.team?.id ?? null };
  let state: CloudHomeModelState = enrollment ? "unavailable" : "unconfigured";
  let closed = false, revoked = false, started = false, revision = 0;
  let watermark: CloudHomeModelSnapshot | undefined, accepted: CloudHomeModelSnapshot | undefined;
  let installed: InstanceConfigMap = {};
  let inFlight: Promise<void> | undefined, closing: Promise<void> | undefined, tail = Promise.resolve();
  let request: AbortController | undefined, poll: NodeJS.Timeout | undefined, expiry: NodeJS.Timeout | undefined;
  const known = new Set<string>();
  const bound = new Map<string, { instance: ProviderInstance; retired: AbortController }>();
  const live = () => !closed && !revoked && state === "ready" && accepted && accepted.expiresAt > now();
  const current = (id: string) => {
    const value = bound.get(id);
    return Boolean(live() && value && !value.retired.signal.aborted && registry.get(id) === value.instance && value.instance.enabled && options.providerReady?.(value.instance) !== false);
  };
  const assigned = (id: string): string[] => {
    if (accepted?.models.status !== "ready") return [];
    for (const provider of Object.keys(accepted.models.catalog) as Array<keyof ModelCatalog>) {
      if (id === `cloud-supplied.${accepted.bindingId}.${provider}`) return accepted.models.catalog[provider];
    }
    return [];
  };
  const allows = (selection: ModelSelection) => current(selection.instanceId) && assigned(selection.instanceId).includes(selection.model);

  function retire(ids: string[]): void {
    for (const id of ids) bound.get(id)?.retired.abort(new Error(CLOUD_MODEL_UNAVAILABLE));
    registry.forgetSnapshots();
  }
  function serialize(work: () => Promise<void>): Promise<void> {
    const run = tail.then(work); tail = run.catch(() => {}); return run;
  }
  async function remove(ids: string[]): Promise<void> {
    if (!ids.length) return;
    try { await options.beforeReplace(ids); } finally {
      await Promise.all(ids.map(async id => {
        const entry = bound.get(id);
        if (entry && registry.get(id) === entry.instance) await registry.dispose(id);
        bound.delete(id); delete installed[id];
      }));
      options.afterReplace(ids);
    }
  }
  function invalidate(reason: "revoked" | "expired", next: CloudHomeModelState): Promise<void> {
    ++revision;
    if (reason === "revoked") revoked = true;
    accepted = undefined; state = next;
    clearTimeout(expiry); expiry = undefined;
    options.invalidateMembership(reason);
    const ids = [...bound.keys()]; retire(ids);
    return serialize(() => remove(ids));
  }
  function arm(next: CloudHomeModelSnapshot): void {
    clearTimeout(expiry);
    const deadline = Math.min(next.expiresAt, accepted?.expiresAt ?? next.expiresAt);
    expiry = setTimeout(() => { void invalidate("expired", "expired").catch(() => {}); }, Math.max(0, deadline - now()));
    expiry.unref?.();
  }
  function valid(next: CloudHomeModelSnapshot): boolean {
    const at = now();
    return next.machineId === identity.machineId && next.role === identity.role && next.publicOrigin === identity.publicOrigin && next.teamId === identity.teamId &&
      next.issuedAt <= at + 5_000 && next.expiresAt > at && next.expiresAt > next.issuedAt && next.expiresAt - next.issuedAt <= 60_000 &&
      (next.models.status !== "ready" || (next.models.tokenExpiresAt >= next.expiresAt && next.models.tokenExpiresAt <= at + 1_205_000)) &&
      (!watermark || (next.bindingId === watermark.bindingId && next.generation >= watermark.generation && next.accessEpoch >= watermark.accessEpoch &&
        next.modelEpoch >= watermark.modelEpoch && next.issuedAt >= watermark.issuedAt));
  }
  function configs(next: CloudHomeModelSnapshot): InstanceConfigMap {
    if (next.models.status !== "ready") return {};
    const home = (provider: keyof ModelCatalog) => {
      let directory = options.dataDirectory;
      for (const part of ["providers", "cloud-supplied", next.bindingId, provider]) {
        directory = join(directory, part); mkdirSync(directory, { recursive: true, mode: 0o700 });
        const stat = lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(CLOUD_MODEL_UNAVAILABLE);
      }
      return directory;
    };
    for (const provider of Object.keys(next.models.catalog) as Array<keyof ModelCatalog>) if (next.models.catalog[provider].length) home(provider);
    return managedModelInstanceConfigs({ catalog: next.models.catalog, baseUrl: `${enrollment!.ready ? enrollment!.platformOrigin : ""}/api/cloud/momo/v1/gateway/${identity.machineId}`,
      modelBearer: next.models.token, ids: { anthropic: `cloud-supplied.${next.bindingId}.anthropic`, openai: `cloud-supplied.${next.bindingId}.openai`, openrouter: `cloud-supplied.${next.bindingId}.openrouter` },
      providerDirectory: home, cli: options.cli ?? (provider => provider === "anthropic" ? "claude" : "codex"), displayPrefix: "MoMo Cloud" });
  }
  function decorate(instance: ProviderInstance): ProviderInstance {
    const id = instance.instanceId, retired = new AbortController();
    const models = assigned(id), driver = instance.adapter, warm = driver.cacheKeepWarm;
    const active = () => !retired.signal.aborted && current(id) && bound.get(id)?.instance === wrapped;
    const guard = (...values: Array<string | undefined>) => {
      if (!active() || values.some(value => value !== undefined && !models.includes(value))) throw new Error(CLOUD_MODEL_UNAVAILABLE);
    };
    const signal = (value?: AbortSignal) => value ? AbortSignal.any([value, retired.signal]) : retired.signal;
    const text = (call?: ProviderInstance["generateText"]): ProviderInstance["generateText"] => call && (async (prompt, opts) => {
      guard(opts?.model, opts?.fallback?.model); const scoped = signal(opts?.signal); scoped.throwIfAborted();
      const result = await call.call(instance, prompt, { ...opts, signal: scoped });
      guard(opts?.model, opts?.fallback?.model); return result;
    });
    const wrapped: ProviderInstance = {
      ...instance, models: { default: models[0], options: models.map(id => ({ id, label: id })) }, refreshModels: async () => {},
      installRuntime: undefined, startAuthentication: undefined, getAuthentication: undefined, completeAuthentication: undefined, cancelAuthentication: undefined, signOut: undefined,
      snapshot: async () => {
        if (!active()) return { state: "unavailable", authenticated: false, reason: CLOUD_MODEL_UNAVAILABLE };
        const result = await instance.snapshot();
        return active() ? { ...result, authenticated: true, billing: "metered" } : { state: "unavailable", authenticated: false, reason: CLOUD_MODEL_UNAVAILABLE };
      },
      generateText: text(instance.generateText), generateMemoryText: text(instance.generateMemoryText),
      reviewPermission: instance.reviewPermission && (async (prompt, abort) => { guard(); const result = await instance.reviewPermission!(prompt, signal(abort)); guard(); return result; }),
      adapter: { ...driver, prestart: undefined,
        sendTurn: async input => { guard(input.model ?? ""); return driver.sendTurn(input); },
        steer: driver.steer && (async (...args) => active() ? driver.steer!(...args) : "refused"),
        respondToRequest: async (...args) => active() ? driver.respondToRequest(...args) : "unavailable",
        cacheKeepWarm: warm && {
          hold: (threadId, until) => (until === null || active()) && warm.hold(threadId, until),
          ping: async (threadId, opts) => active() ? warm.ping(threadId, { signal: signal(opts?.signal) }) : { ok: false, reason: CLOUD_MODEL_UNAVAILABLE },
          compact: warm.compact && (async (threadId, opts) => active() ? warm.compact!(threadId, { ...opts, signal: signal(opts.signal) }) : { ok: false, reason: CLOUD_MODEL_UNAVAILABLE }),
        },
        contextBreakdown: driver.contextBreakdown && (async (threadId, opts) => active() ? driver.contextBreakdown!(threadId, { signal: signal(opts?.signal) }) : null),
      },
      dispose: async () => { retired.abort(new Error(CLOUD_MODEL_UNAVAILABLE)); await instance.dispose(); },
    };
    bound.set(id, { instance: wrapped, retired }); return wrapped;
  }
  async function install(next: CloudHomeModelSnapshot, checking: number, previous?: CloudHomeModelSnapshot): Promise<void> {
    const offered = configs(next);
    const changed = [...new Set([...Object.keys(installed), ...Object.keys(offered)])].filter(id => !isDeepStrictEqual(installed[id], offered[id]) || previous?.modelEpoch !== next.modelEpoch || previous?.generation !== next.generation || previous?.accessEpoch !== next.accessEpoch);
    if (Object.keys(offered).some(id => registry.entries().some(entry => entry.instanceId === id) && registry.get(id) !== bound.get(id)?.instance)) throw new Error(CLOUD_MODEL_UNAVAILABLE);
    retire(changed);
    await serialize(async () => {
      await remove(changed);
      if (checking !== revision || closed || next.expiresAt <= now()) return;
      const loading = Object.fromEntries(changed.filter(id => offered[id]).map(id => [id, offered[id]]));
      for (const id of Object.keys(loading)) known.add(id);
      await registry.load(loading, decorate);
      const loaded = Object.keys(loading);
      if (checking !== revision || closed || next.expiresAt <= now()) {
        retire(loaded); await remove(loaded);
        for (const id of loaded) if (!registry.get(id)) await registry.dispose(id);
        return;
      }
      for (const id of loaded) {
        if (bound.has(id)) installed[id] = offered[id];
        else await registry.dispose(id);
      }
      options.afterReplace(changed);
    });
  }
  async function read(): Promise<void> {
    if (closed || revoked || !enrollment?.ready) return;
    if (accepted && accepted.expiresAt <= now()) {
      await invalidate("expired", "expired");
      if (closed || revoked) return;
    }
    if (!accepted) state = "connecting";
    const checking = ++revision;
    request = new AbortController();
    const timeout = setTimeout(() => request?.abort(), 5_000); timeout.unref?.();
    const signal = request.signal;
    let received = false;
    try {
      const response = await (options.fetchImpl ?? fetch)(`${enrollment.platformOrigin}/api/cloud/momo/v1/self`, {
        method: "POST", redirect: "error", cache: "no-store", signal, headers: { authorization: `Bearer ${enrollment.machineToken}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(identity),
      });
      if (response.status >= 500 || response.status === 429) { await response.body?.cancel().catch(() => {}); throw new Error(); }
      const parsed = snapshotSchema.safeParse(await boundedJson(response, signal));
      if (checking !== revision || closed) return;
      if (!parsed.success || !valid(parsed.data)) throw new RefusedLease();
      received = true;
      const next: CloudHomeModelSnapshot = options.modelsEnabled === false ? { ...parsed.data, models: { status: "unconfigured" } } : parsed.data;
      const previous = watermark;
      watermark = next; arm(next);
      if (previous && !isDeepStrictEqual(previous.models, next.models)) state = "connecting";
      const changedEpoch = previous && (next.generation !== previous.generation || next.accessEpoch !== previous.accessEpoch || next.modelEpoch !== previous.modelEpoch);
      const affected = [...bound.keys()].filter(id => {
        if (changedEpoch || previous?.models.status !== "ready" || next.models.status !== "ready" || previous.models.token !== next.models.token) return true;
        const provider = id.slice(id.lastIndexOf(".") + 1) as keyof ModelCatalog;
        return !isDeepStrictEqual(previous.models.catalog[provider], next.models.catalog[provider]);
      });
      if (affected.length) { state = "connecting"; retire(affected); }
      const retiring = affected.length ? serialize(() => remove(affected)) : Promise.resolve();
      const [member] = await Promise.all([options.acceptMembership(next), retiring]);
      if (checking !== revision || closed || next.expiresAt <= now()) return;
      if (!member) { state = "unavailable"; accepted = undefined; retire([...bound.keys()]); await serialize(() => remove([...bound.keys()])); return; }
      accepted = next;
      arm(next);
      await install(next, checking, previous);
      if (checking !== revision || closed || next.expiresAt <= now()) return;
      state = next.models.status === "ready" ? ([...bound.values()].some(value => value.instance.enabled && options.providerReady?.(value.instance) !== false) ? "ready" : "unavailable") : next.models.status;
      registry.forgetSnapshots(); options.afterReplace([]);
    } catch (error) {
      if (checking !== revision || closed) return;
      if (error instanceof RefusedLease) await invalidate("revoked", "unavailable");
      else if (received || !accepted || accepted.expiresAt <= now()) { state = "unavailable"; accepted = undefined; retire([...bound.keys()]); await serialize(() => remove([...bound.keys()])); }
    } finally { clearTimeout(timeout); request = undefined; }
  }
  function refresh(): Promise<void> {
    if (inFlight) return inFlight;
    const run = read().finally(() => { if (inFlight === run) inFlight = undefined; });
    inFlight = run; return run;
  }
  return {
    owns: (id: string) => known.has(id), allows,
    configs: () => ({ ...installed }),
    status: (): CloudHomeModelState => state !== "ready" ? state : !live() ? "expired" : [...bound.keys()].some(current) ? "ready" : "unavailable",
    start() {
      if (closed || started || !enrollment?.ready) return;
      started = true; void refresh().catch(() => {}); poll = setInterval(() => { void refresh().catch(() => {}); }, 10_000); poll.unref?.();
    },
    refresh,
    close(): Promise<void> {
      if (closing) return closing;
      closed = true; clearInterval(poll); clearTimeout(expiry); request?.abort();
      closing = (async () => { await invalidate("expired", "unavailable"); await inFlight; await tail; })();
      return closing;
    },
  };
}
