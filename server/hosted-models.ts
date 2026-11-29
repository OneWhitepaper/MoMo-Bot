import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { managedModelInstanceConfigs } from "./platform/managed-model-instances.ts";
import { writeFileAtomic } from "./atomic.ts";
import { cloudHomeConfigured } from "./cloud-home.ts";
import { hostedWorkspaceConfiguration } from "./platform/runtime-config.ts";
import type { InstanceConfigMap, ModelSelection, ProviderInstance } from "./contracts.ts";
import type { Store } from "./store.ts";
import type { ModelCatalog } from "../packages/platform-contracts/src/runtime.ts";

export const HOSTED_MODEL_POLICY_HEADER = "X-Omb-Hosted-Model-Policy";
export const HOSTED_MODEL_SETUP_ERROR = "No company models are assigned to this workspace. Ask your administrator to enable model access in Admin.";
export const HOSTED_MODEL_SELECTION_ERROR = "This model is not assigned to this workspace. Choose one of its company models.";
export const HOSTED_PROVIDER_SETTINGS_ERROR = "Company models and provider accounts are managed in Admin.";
const nativeModels = z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/)).max(100);
const catalogSchema = z.object({
  anthropic: nativeModels,
  openai: nativeModels,
  openrouter: z.array(z.string().max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:/+-]*$/)).max(100),
}).strict();
type HostedCatalog = z.infer<typeof catalogSchema>;
const providerFor = { claude: "anthropic", codex: "openai", opencode: "openrouter" } as const;

/** Operator-only: partial policy configuration must never enable it, and a Cloud home ignores it. */
export function hostedModelPolicy(dataDirectory: string, env: NodeJS.ProcessEnv = process.env) {
  if (env.OMB_HOSTED_MODELS === undefined && env.OMB_HOSTED_MODEL_TOKEN === undefined) return null;
  if (cloudHomeConfigured(env)) return null;
  const hosted = hostedWorkspaceConfiguration(env);
  if (!hosted?.portalMembership || env.OMB_DESKTOP_PARENT === "1" || !/^omb_workspace_[A-Za-z0-9_-]{43}$/.test(env.OMB_HOSTED_MODEL_TOKEN ?? "")) {
    throw new Error("Hosted model access requires complete portal-managed configuration.");
  }
  let catalog: HostedCatalog;
  try {
    if (!env.OMB_HOSTED_MODELS || env.OMB_HOSTED_MODELS.length > 65536) throw new Error();
    catalog = catalogSchema.parse(JSON.parse(env.OMB_HOSTED_MODELS));
  } catch { throw new Error("Invalid hosted model catalog."); }
  for (const key of ["anthropic", "openai", "openrouter"] as const) catalog[key] = [...new Set(catalog[key])];
  return createHostedModelPolicy({ dataDirectory, adminOrigin: hosted.admin.origin, workspace: hosted.workspace, catalog, token: env.OMB_HOSTED_MODEL_TOKEN!, env });
}

export function createHostedModelPolicy(options: {
  dataDirectory: string; adminOrigin: string; workspace: string; catalog: ModelCatalog; token: string; env?: NodeJS.ProcessEnv;
}) {
  const { dataDirectory, adminOrigin, workspace, token, env = process.env } = options;
  if (!adminOrigin.startsWith("https://") || URL.parse(adminOrigin)?.origin !== adminOrigin ||
      !/^[a-z][a-z0-9-]{1,30}$/.test(workspace) || !/^omb_workspace_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Invalid hosted model binding.");
  const model = z.string().min(1).max(255).refine(value => Buffer.byteLength(value) <= 255 && value === value.trim() && !/[\p{Cc},*]/u.test(value));
  const models = z.array(model).max(100);
  const catalog = z.strictObject({ anthropic: models, openai: models, openrouter: models }).parse(options.catalog);
  const base = `${adminOrigin}/api/gateway/${workspace}`;
  const assigned = (id: string): string[] => Object.hasOwn(providerFor, id) ? catalog[providerFor[id as keyof typeof providerFor]] : [];
  const allows = (selection: ModelSelection) => assigned(selection.instanceId).includes(selection.model);
  const normalized = (selection: ModelSelection): ModelSelection => {
    if (selection.instanceId === "codex" && selection.model.startsWith("omb-managed-openai::")) {
      return { ...selection, model: selection.model.slice("omb-managed-openai::".length) };
    }
    if (["opencode", "opencodeGo"].includes(selection.instanceId) && selection.model.startsWith("omb-managed-openrouter/")) {
      return { instanceId: "opencode", model: selection.model.slice("omb-managed-openrouter/".length) };
    }
    if (selection.instanceId === "opencode") return { instanceId: "opencode", model: selection.model };
    return selection;
  };
  const select = (previous?: ModelSelection): ModelSelection => {
    const current = previous ? normalized(previous) : undefined;
    if (current && allows(current)) return { ...current };
    const id = current && assigned(current.instanceId).length ? current.instanceId
      : Object.keys(providerFor).find(id => assigned(id).length);
    return id ? { instanceId: id, model: assigned(id)[0] } : { instanceId: "", model: "" };
  };
  const home = (name: string) => {
    let directory = dataDirectory;
    for (const part of ["providers", "hosted", name]) {
      directory = join(directory, part);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Hosted provider storage must be an owned directory.");
    }
    return directory;
  };
  return {
    allows, select,
    resetTask(previous: ModelSelection, next: ModelSelection) {
      return previous.instanceId !== next.instanceId || previous.model !== next.model
        ? { resumeCursors: {}, lastInstanceId: undefined, rewound: true, lastContextModel: undefined, appliedCompactionId: undefined }
        : {};
    },
    error: () => Object.values(catalog).some(models => models.length) ? HOSTED_MODEL_SELECTION_ERROR : HOSTED_MODEL_SETUP_ERROR,
    configs(): InstanceConfigMap {
      return managedModelInstanceConfigs({
        catalog, baseUrl: base, modelBearer: token,
        ids: { anthropic: "claude", openai: "codex", openrouter: "opencode" },
        providerDirectory: provider => home(({ anthropic: "claude", openai: "codex", openrouter: "opencode" } as const)[provider]),
        cli: provider => env[`OMB_HOSTED_${provider === "anthropic" ? "CLAUDE" : "CODEX"}_CLI`]?.trim() || (provider === "anthropic" ? "claude" : "codex"),
      });
    },
    decorate(instance: ProviderInstance): ProviderInstance {
      const models = assigned(instance.instanceId);
      return {
        ...instance,
        models: { default: models[0], options: models.map(id => ({ id, label: id })) },
        refreshModels: async () => {},
        installRuntime: undefined, startAuthentication: undefined, getAuthentication: undefined,
        completeAuthentication: undefined, cancelAuthentication: undefined, signOut: undefined,
        snapshot: async () => ({ ...await instance.snapshot(), authenticated: true, billing: "metered" }),
        adapter: { ...instance.adapter, prestart: undefined, sendTurn: async input => {
          if (!input.model || !models.includes(input.model)) throw new Error(HOSTED_MODEL_SELECTION_ERROR);
          return instance.adapter.sendTurn(input);
        } },
      };
    },
    reconcile(store: Store) {
      const marker = join(dataDirectory, "hosted-model-policy.json");
      const identity = JSON.stringify({ version: 1, admin: adminOrigin, workspace });
      const changedRoute = !existsSync(marker) || readFileSync(marker, "utf8") !== identity;
      for (const bot of store.bots) {
        const previousDefault = bot.modelSelection;
        const nextDefault = select(previousDefault);
        for (const task of store.tasks(bot.id)) {
          const current = task.modelSelection ?? previousDefault;
          const next = select(current);
          const changed = JSON.stringify(next) !== JSON.stringify(current);
          if (changed || changedRoute) store.patchTask(bot.id, task.threadId, {
            ...(task.modelSelection ? { modelSelection: next } : {}), resumeCursors: {}, lastInstanceId: undefined, rewound: true,
            lastContextModel: undefined, appliedCompactionId: undefined,
          });
        }
        if (JSON.stringify(previousDefault) !== JSON.stringify(nextDefault)) store.patchBot(bot.id, { modelSelection: nextDefault });
      }
      writeFileAtomic(marker, identity, { mode: 0o600 });
    },
  };
}
