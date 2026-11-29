import type { CloudHomeModelState, FeatureDecision, RuntimeCapabilityView, RuntimeFeature } from "../../shared/runtime-capabilities.ts";
import type { RuntimeConfiguration } from "./runtime-config.ts";

export interface RuntimeFeatureInputs {
  validBrand: boolean;
  monthlyUsd?: number;
  hasPrices: boolean;
  desktopModelsReady: boolean;
  hostedAdapterReady: boolean;
  hostedModelsReady: boolean;
  cloudModels?: CloudHomeModelState;
}

export interface PlatformCapabilitySnapshot {
  bindingId: string;
  workspaceId: string;
  publicOrigin: string;
  revision: number;
  expiresAt: number;
  features: readonly RuntimeFeature[];
}

export interface RuntimeCapabilitiesOptions {
  configuration: RuntimeConfiguration;
  settings(): RuntimeFeatureInputs;
  platformSnapshot(): PlatformCapabilitySnapshot | null;
  now(): number;
  enterprise?: { hostedWorkspace: boolean; entitled(feature: "admin"): boolean; fleetAvailable(): boolean };
}

export interface RuntimeCapabilities {
  view(): RuntimeCapabilityView;
  permits(feature: RuntimeFeature): boolean;
  enabled(feature: RuntimeFeature): boolean;
}

const unavailable = { available: false, reason: "unavailable" } as const;
const permitted = { available: true, reason: "available" } as const;
type Permission = Pick<FeatureDecision, "available" | "reason">;

export function usesEnterpriseWorkspaceAccess(configuration: RuntimeConfiguration, env: NodeJS.ProcessEnv): boolean {
  return configuration.mode === "hostedWorkspace" && env.OMB_ADMIN_URL !== undefined && env.OMB_ADMIN_WORKSPACE !== undefined
    && env.OMB_PUBLIC_URL !== undefined && ["MOMO_PLATFORM_ORIGIN", "MOMO_WORKSPACE_SLUG", "MOMO_WORKSPACE_MEMBERSHIP",
      "MOMO_PUBLIC_ORIGIN", "MOMO_WORKSPACE_ID", "MOMO_RUNTIME_BINDING_ID", "MOMO_RUNTIME_TOKEN_FILE"].every(key => env[key] === undefined);
}

export function createRuntimeCapabilities(options: RuntimeCapabilitiesOptions): RuntimeCapabilities {
  const { configuration, settings, platformSnapshot, now, enterprise } = options;
  const matchedSnapshot = (): PlatformCapabilitySnapshot | null => {
    if (enterprise?.hostedWorkspace || configuration.mode !== "hostedWorkspace" || !configuration.hosted.portalMembership || !configuration.binding) return null;
    const snapshot = platformSnapshot();
    const { bindingId, workspaceId } = configuration.binding;
    return snapshot && bindingId && workspaceId && snapshot.bindingId === bindingId && snapshot.workspaceId === workspaceId &&
      snapshot.publicOrigin === configuration.hosted.tenant.origin && Number.isSafeInteger(snapshot.revision) && snapshot.revision >= 0 &&
      Number.isFinite(snapshot.expiresAt) ? snapshot : null;
  };
  const permission = (feature: RuntimeFeature, snapshot: PlatformCapabilitySnapshot | null, at: number): Permission => {
    if (configuration.mode === "invalid") return unavailable;
    if (feature === "fleet") return (configuration.mode === "local" || configuration.mode === "selfHosted")
      && enterprise?.entitled("admin") && enterprise.fleetAvailable() ? permitted : unavailable;
    if (configuration.mode === "hostedWorkspace") {
      if (enterprise?.hostedWorkspace) return feature === "hostedAccess" || feature === "managedModels"
        ? enterprise.entitled("admin") ? permitted : unavailable : permitted;
      if (!snapshot) return unavailable;
      if (snapshot.expiresAt <= at) return { available: false, reason: "expired" };
      return snapshot.features.includes(feature) ? permitted : { available: false, reason: "disabled" };
    }
    switch (feature) {
      case "budgets": return permitted;
      case "branding": case "pricing": return configuration.mode === "cloudHome" ? unavailable : permitted;
      case "managedModels": return configuration.mode === "managedDesktop" ? permitted : configuration.mode === "cloudHome" ?
        settings().cloudModels === "ready" ? permitted : settings().cloudModels === "expired" ? { available: false, reason: "expired" } : unavailable : unavailable;
      case "hostedAccess": return unavailable;
    }
  };
  const configured = (feature: RuntimeFeature, input: RuntimeFeatureInputs): boolean => {
    switch (feature) {
      case "branding": return input.validBrand;
      case "budgets": return input.monthlyUsd !== undefined && Number.isFinite(input.monthlyUsd) && input.monthlyUsd > 0;
      case "pricing": return input.hasPrices;
      case "managedModels": return configuration.mode === "hostedWorkspace" ? input.hostedModelsReady : configuration.mode === "cloudHome" ? input.cloudModels === "ready" : input.desktopModelsReady;
      case "hostedAccess": return input.hostedAdapterReady;
      case "fleet": return true;
    }
  };
  return {
    permits(feature) { return permission(feature, matchedSnapshot(), now()).available; },
    enabled(feature) { return permission(feature, matchedSnapshot(), now()).available && configured(feature, settings()); },
    view() {
      const snapshot = matchedSnapshot(), at = now();
      let input: RuntimeFeatureInputs | undefined;
      const decision = (feature: RuntimeFeature): FeatureDecision => {
        const grant = permission(feature, snapshot, at);
        if (!grant.available) return { ...grant, active: false };
        const active = configured(feature, input ??= settings());
        return { available: true, active, reason: active ? "available" : "unconfigured" };
      };
      return {
        mode: configuration.mode === "invalid" ? configuration.requestedMode : configuration.mode,
        source: configuration.mode === "hostedWorkspace" ? "platform" : "local",
        revision: snapshot && snapshot.expiresAt > at ? snapshot.revision : 0,
        ...(configuration.mode === "cloudHome" ? { cloudModels: settings().cloudModels ?? "unconfigured" } : {}),
        features: { branding: decision("branding"), budgets: decision("budgets"), pricing: decision("pricing"),
          hostedAccess: decision("hostedAccess"), managedModels: decision("managedModels"), fleet: decision("fleet") },
      };
    },
  };
}
