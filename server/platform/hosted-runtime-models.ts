import { isDeepStrictEqual } from "node:util";
import type { RuntimeSnapshot } from "../../packages/platform-contracts/src/runtime-snapshot.ts";
import type { InstanceConfigMap, ProviderInstance } from "../contracts.ts";
import { createHostedModelPolicy, HOSTED_MODEL_SETUP_ERROR } from "../hosted-models.ts";

type ModelsSnapshot = Pick<RuntimeSnapshot, "features" | "models">;
type Policy = ReturnType<typeof createHostedModelPolicy>;

const emptySelection = () => ({ instanceId: "", model: "" });
const snapshotModels = (snapshot: ModelsSnapshot | null) => snapshot?.features.includes("managedModels") ? snapshot.models : null;
const identity = (snapshot: ModelsSnapshot | null) => {
  const models = snapshotModels(snapshot);
  return models ? JSON.stringify([models.token, models.catalog.anthropic, models.catalog.openai, models.catalog.openrouter]) : null;
};

export function createHostedRuntimeModels(options: {
  dataDirectory: string;
  adminOrigin: string;
  workspace: string;
  env?: NodeJS.ProcessEnv;
  snapshot(): ModelsSnapshot | null;
  instance(id: string): ProviderInstance | null;
  replace(before: InstanceConfigMap): Promise<void>;
}) {
  let candidate: Policy | null = null, candidateConfigs: InstanceConfigMap = {};
  let installed: Policy | null = null, installedIdentity: string | null = null;
  let transitioning = false, sequence = 0;
  let tail = Promise.resolve();
  const current = () => !transitioning && installed && installedIdentity !== null && installedIdentity === identity(options.snapshot()) ? installed : null;
  const bindings = new WeakMap<ProviderInstance, InstanceConfigMap[string]>();
  const matchingInstance = (id: string) => {
    const instance = options.instance(id), config = instance && bindings.get(instance);
    return instance?.enabled && config && isDeepStrictEqual(config, candidateConfigs[id]) ? instance : null;
  };
  const ready = () => Boolean(current() && Object.keys(candidateConfigs).some(matchingInstance));
  const policy: Policy = {
    configs: () => candidateConfigs,
    allows: selection => Boolean(current()?.allows(selection) && matchingInstance(selection.instanceId)),
    select: previous => {
      const active = current();
      if (!active) return emptySelection();
      const selected = active.select(previous);
      if (matchingInstance(selected.instanceId)) return selected;
      for (const id of Object.keys(candidateConfigs)) {
        if (matchingInstance(id)) return active.select({ instanceId: id, model: "" });
      }
      return emptySelection();
    },
    error: () => current()?.error() ?? HOSTED_MODEL_SETUP_ERROR,
    resetTask: (previous, next) => previous.instanceId !== next.instanceId || previous.model !== next.model
      ? { resumeCursors: {}, lastInstanceId: undefined, rewound: true, lastContextModel: undefined, appliedCompactionId: undefined } : {},
    reconcile: store => candidate?.reconcile(store),
    decorate(instance) {
      const id = instance.instanceId, config = Object.hasOwn(candidateConfigs, id) ? candidateConfigs[id] : undefined;
      if (!candidate || !config) throw new Error(HOSTED_MODEL_SETUP_ERROR);
      const decorated = candidate.decorate(instance), driver = decorated.adapter, warm = driver.cacheKeepWarm;
      const retired = new AbortController();
      const active = () => !retired.signal.aborted && matchingInstance(id) === bound ? current() : null;
      const guard = (...models: Array<string | undefined>): void => {
        const policy = active();
        if (!policy) throw new Error(HOSTED_MODEL_SETUP_ERROR);
        if (models.some(model => model !== undefined && !policy.allows({ instanceId: id, model }))) throw new Error(policy.error());
      };
      const callSignal = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, retired.signal]) : retired.signal;
      const guardText = (call?: ProviderInstance["generateText"]): ProviderInstance["generateText"] => call && (async (prompt, opts) => {
        guard(opts?.model, opts?.fallback?.model);
        const signal = callSignal(opts?.signal);
        signal.throwIfAborted();
        return call.call(decorated, prompt, { ...opts, signal });
      });
      const bound: ProviderInstance = {
        ...decorated,
        snapshot: async () => active() ? { ...await decorated.snapshot(), authenticated: Boolean(active()) }
          : { state: "unavailable", authenticated: false, reason: HOSTED_MODEL_SETUP_ERROR },
        generateText: guardText(decorated.generateText),
        generateMemoryText: guardText(decorated.generateMemoryText),
        reviewPermission: decorated.reviewPermission && (async (prompt, signal) => {
          guard();
          const scoped = callSignal(signal);
          scoped.throwIfAborted();
          return decorated.reviewPermission!(prompt, scoped);
        }),
        adapter: {
          ...driver,
          sendTurn: async input => { guard(input.model ?? ""); return driver.sendTurn(input); },
          steer: driver.steer && (async (...args) => active() ? driver.steer!(...args) : "refused"),
          respondToRequest: async (...args) => active() ? driver.respondToRequest(...args) : "unavailable",
          cacheKeepWarm: warm && {
            hold: (threadId, until) => (until === null || Boolean(active())) && warm.hold(threadId, until),
            ping: async (threadId, opts) => active() ? warm.ping(threadId, { signal: callSignal(opts?.signal) })
              : { ok: false, reason: HOSTED_MODEL_SETUP_ERROR },
            compact: warm.compact && (async (threadId, opts) => active() ? warm.compact!(threadId, { ...opts, signal: callSignal(opts.signal) })
              : { ok: false, reason: HOSTED_MODEL_SETUP_ERROR }),
          },
          contextBreakdown: driver.contextBreakdown && (async (threadId, opts) => active()
            ? driver.contextBreakdown!(threadId, { signal: callSignal(opts?.signal) }) : null),
        },
        dispose: async () => { retired.abort(new Error(HOSTED_MODEL_SETUP_ERROR)); await decorated.dispose(); },
      };
      bindings.set(bound, config);
      return bound;
    },
  };
  return {
    policy, ready,
    prepare(snapshot: ModelsSnapshot | null): Promise<void> {
      const requested = ++sequence;
      transitioning = true;
      const run = tail.then(async () => {
        const nextIdentity = identity(snapshot);
        if (nextIdentity === installedIdentity && candidate === installed) return;
        const models = snapshotModels(snapshot);
        const next = models ? createHostedModelPolicy({ ...options, catalog: models.catalog, token: models.token }) : null;
        const before = candidateConfigs;
        candidateConfigs = next?.configs() ?? {};
        candidate = next;
        try {
          await options.replace(before);
          installed = next;
          installedIdentity = nextIdentity;
        } catch (error) {
          installed = null;
          installedIdentity = null;
          throw error;
        }
      }).finally(() => { if (requested === sequence) transitioning = false; });
      tail = run.catch(() => {});
      return run;
    },
  };
}
