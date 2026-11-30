import { createHash } from "node:crypto";
import { z } from "zod";
import type { MomoPersonalConnection } from "../shared/momo-account.ts";
import type { InstanceConfigMap, ProviderInstance } from "./contracts.ts";
import type { ProviderRegistry } from "./harness/registry.ts";

const origin = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    return url.origin === value && (url.protocol === "https:" ||
      (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)));
  } catch { return false; }
});
const model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/:+-]{0,199}$/).refine(value => !value.includes("::"));
const connectionSchema = z.object({
  origin, relayOrigin: origin, userId: z.string().uuid(), accountId: z.string().uuid(), keyId: z.string().uuid(),
  email: z.string().email().max(320), apiKey: z.string().regex(/^sk-[A-Za-z0-9_-]{16,256}$/),
  expiresAt: z.number().safe().int().positive(), models: z.array(model).min(1).max(50),
}).strict();
const unavailable = "MoMo bot models are unavailable. Sign in to your MoMo bot account again.";
const signature = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
interface PersonalDesktopModelsOptions {
  registry: ProviderRegistry;
  now?: () => number;
  beforeReplace?: (ids: string[]) => void | Promise<void>;
  afterReplace?: (ids: string[]) => void;
}
export function parsePersonalDesktopConnection(raw: unknown, now = Date.now()): MomoPersonalConnection | null {
  if (raw === null) return null;
  const parsed = connectionSchema.safeParse(raw);
  if (!parsed.success || parsed.data.expiresAt <= now) throw new Error("Invalid MoMo bot personal model connection.");
  return { ...parsed.data, email: parsed.data.email.toLowerCase(), models: [...new Set(parsed.data.models)] };
}
export function personalDesktopInstanceId(connection: Pick<MomoPersonalConnection, "origin" | "userId" | "accountId">): string {
  return `momo.personal.${signature([connection.origin, connection.userId, connection.accountId]).slice(0, 24)}.openai-compat`;
}
export class PersonalDesktopModels {
  private readonly options: PersonalDesktopModelsOptions;
  private readonly now: () => number;
  private connection: MomoPersonalConnection | null = null;
  private currentSignature = signature(null);
  private revision = 0;
  private readyRevision: number | null = null;
  private readonly known = new Set<string>();
  private readonly ids = new Set<string>();
  private readonly controllers = new Set<AbortController>();
  private tail: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(options: PersonalDesktopModelsOptions) { this.options = options; this.now = options.now ?? Date.now; }

  owns(id: string): boolean { return this.known.has(id); }
  info(id: string): { email: string; accountId: string } | undefined {
    if (this.readyRevision !== this.revision || !this.ids.has(id) || !this.connection || this.connection.expiresAt <= this.now()) return;
    return { email: this.connection.email, accountId: this.connection.accountId };
  }

  apply(raw: unknown): Promise<void> {
    const connection = parsePersonalDesktopConnection(raw, this.now());
    const nextSignature = signature(connection && (({ expiresAt: _expiresAt, ...value }) => value)(connection));
    if (nextSignature === this.currentSignature) {
      this.connection = connection;
      clearTimeout(this.timer); this.scheduleExpiry(this.revision);
      return this.tail;
    }
    this.currentSignature = nextSignature; this.connection = connection;
    const revision = ++this.revision;
    clearTimeout(this.timer);
    for (const controller of this.controllers) controller.abort(new Error(unavailable));
    const active = () => revision === this.revision && this.connection !== null && this.connection.expiresAt > this.now();
    const replace = async () => {
      const previous = [...this.ids];
      await this.options.beforeReplace?.(previous);
      for (const id of previous) await this.options.registry.dispose(id);
      this.ids.clear(); this.readyRevision = null;
      if (!connection || !active()) { this.options.afterReplace?.([]); return; }
      const id = personalDesktopInstanceId(connection);
      if (this.options.registry.entries().some(entry => entry.instanceId === id)) throw new Error("MoMo bot personal model instance conflicts with an existing provider.");
      const configs: InstanceConfigMap = { [id]: { driver: "openai-compat", displayName: "MoMo bot",
        config: { url: `${connection.relayOrigin}/v1`, apiKeyEnv: "MOMO_PERSONAL_API_KEY", model: connection.models[0], managedModels: connection.models, provider: "" },
        environment: { MOMO_PERSONAL_API_KEY: connection.apiKey } } };
      this.ids.add(id); this.known.add(id);
      await this.options.registry.load(configs, instance => this.decorate(instance, connection, revision));
      if (!active() || !this.options.registry.get(id)) throw new Error(unavailable);
      this.readyRevision = revision;
      this.options.afterReplace?.([id]); this.scheduleExpiry(revision);
    };
    this.tail = this.tail.catch(() => {}).then(replace).catch(async error => {
      if (revision === this.revision) { this.connection = null; this.currentSignature = ""; this.revision++; clearTimeout(this.timer); }
      await Promise.allSettled([...this.ids].map(id => this.options.registry.dispose(id)));
      this.ids.clear(); this.readyRevision = null; this.options.afterReplace?.([]);
      throw error;
    });
    return this.tail;
  }

  private decorate(instance: ProviderInstance, connection: MomoPersonalConnection, revision: number): ProviderInstance {
    const retired = new AbortController(); this.controllers.add(retired);
    const active = () => !retired.signal.aborted && revision === this.revision && this.readyRevision === revision &&
      this.connection !== null && this.connection.expiresAt > this.now();
    const guard = (...models: Array<string | undefined>) => {
      if (!active()) throw new Error(unavailable);
      if (models.some(model => model !== undefined && !connection.models.includes(model))) throw new Error("This model is not enabled for your MoMo bot account.");
    };
    const callSignal = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, retired.signal]) : retired.signal;
    const guardText = (call?: ProviderInstance["generateText"]): ProviderInstance["generateText"] => call && (async (prompt, options) => {
      guard(options?.model, options?.fallback?.model);
      return call.call(instance, prompt, { ...options, signal: callSignal(options?.signal) });
    });
    return {
      ...instance,
      models: { default: connection.models[0], options: connection.models.map(id => ({ id, label: id })) },
      refreshModels: async () => {},
      startAuthentication: undefined, getAuthentication: undefined, completeAuthentication: undefined, cancelAuthentication: undefined, signOut: undefined,
      snapshot: async () => {
        if (!active()) return { state: "unavailable", authenticated: false, reason: unavailable };
        const snapshot = await instance.snapshot();
        return active() ? { ...snapshot, authenticated: snapshot.state === "available", billing: "metered", account: { email: connection.email, method: "api-key" } }
          : { state: "unavailable", authenticated: false, reason: unavailable };
      },
      generateText: guardText(instance.generateText), generateMemoryText: guardText(instance.generateMemoryText),
      reviewPermission: instance.reviewPermission && (async (prompt, signal) => { guard(); return instance.reviewPermission!(prompt, callSignal(signal)); }),
      adapter: {
        ...instance.adapter, prestart: undefined,
        sendTurn: async input => { guard(input.model ?? ""); return instance.adapter.sendTurn(input); },
        steer: instance.adapter.steer && (async (...args) => active() ? instance.adapter.steer!(...args) : "refused"),
        respondToRequest: async (...args) => active() ? instance.adapter.respondToRequest(...args) : "unavailable",
        cacheKeepWarm: instance.adapter.cacheKeepWarm && {
          hold: (threadId, until) => (until === null || active()) && instance.adapter.cacheKeepWarm!.hold(threadId, until),
          ping: async (threadId, options) => { guard(); return instance.adapter.cacheKeepWarm!.ping(threadId, { signal: callSignal(options?.signal) }); },
          compact: instance.adapter.cacheKeepWarm.compact && (async (threadId, options) => { guard(); return instance.adapter.cacheKeepWarm!.compact!(threadId, { ...options, signal: callSignal(options.signal) }); }),
        },
        contextBreakdown: instance.adapter.contextBreakdown && (async (threadId, options) => active() ? instance.adapter.contextBreakdown!(threadId, { signal: callSignal(options?.signal) }) : null),
      },
      dispose: async () => { retired.abort(new Error(unavailable)); this.controllers.delete(retired); await instance.dispose(); },
    };
  }
  private scheduleExpiry(revision: number): void {
    if (!this.connection) return;
    this.timer = setTimeout(() => {
      if (revision !== this.revision) return;
      if (this.connection && this.connection.expiresAt > this.now()) this.scheduleExpiry(revision);
      else void this.apply(null).catch(() => {});
    }, Math.min(2_147_483_647, Math.max(1, this.connection.expiresAt - this.now())));
    this.timer.unref?.();
  }
  close(): Promise<void> { return this.apply(null); }
}
