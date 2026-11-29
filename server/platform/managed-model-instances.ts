import type { ModelCatalog } from "../../packages/platform-contracts/src/runtime.ts";
import type { InstanceConfigMap } from "../contracts.ts";

export function managedModelInstanceConfigs(options: {
  catalog: ModelCatalog;
  baseUrl: string;
  modelBearer: string;
  ids: Record<keyof ModelCatalog, string>;
  providerDirectory(provider: keyof ModelCatalog): string;
  cli(provider: "anthropic" | "openai"): string;
  displayPrefix?: string;
}): InstanceConfigMap {
  const { catalog, baseUrl: base, modelBearer: token, ids, providerDirectory: home, cli, displayPrefix = "Company" } = options;
  const configs: InstanceConfigMap = {};
  if (catalog.anthropic.length) configs[ids.anthropic] = {
    driver: "claudeAgent", displayName: `${displayPrefix} · Claude`,
    config: { cli: cli("anthropic"), managed: true, managedModels: catalog.anthropic, configDir: home("anthropic") },
    environment: { ANTHROPIC_API_KEY: token, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_BASE_URL: `${base}/anthropic`,
      ANTHROPIC_MODEL: catalog.anthropic[0], ANTHROPIC_DEFAULT_HAIKU_MODEL: catalog.anthropic[0],
      ANTHROPIC_DEFAULT_SONNET_MODEL: catalog.anthropic[0], ANTHROPIC_DEFAULT_OPUS_MODEL: catalog.anthropic[0],
      ANTHROPIC_SMALL_FAST_MODEL: catalog.anthropic[0] },
  };
  if (catalog.openai.length) configs[ids.openai] = {
    driver: "codex", displayName: `${displayPrefix} · Codex`,
    config: { cli: cli("openai"), managed: { url: `${base}/openai/v1`, models: catalog.openai } },
    environment: { OPENMAUSBOT_COMPANY_API_KEY: token, CODEX_HOME: home("openai") },
  };
  if (catalog.openrouter.length) configs[ids.openrouter] = {
    driver: "openai-compat", displayName: `${displayPrefix} · OpenRouter`,
    config: { url: `${base}/openrouter/v1`, apiKeyEnv: "OPENMAUSBOT_COMPANY_API_KEY", provider: "", model: catalog.openrouter[0], managedModels: catalog.openrouter },
    environment: { OPENMAUSBOT_COMPANY_API_KEY: token },
  };
  return configs;
}
