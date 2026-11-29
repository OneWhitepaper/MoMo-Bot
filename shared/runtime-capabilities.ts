export type RuntimeFeature = "branding" | "budgets" | "pricing" | "hostedAccess" | "managedModels" | "fleet";
export type RuntimeMode = "local" | "selfHosted" | "managedDesktop" | "hostedWorkspace" | "cloudHome";
export type CloudHomeModelState = "unconfigured" | "connecting" | "pending" | "wallet_inactive" | "ready" | "unavailable" | "expired";

export interface FeatureDecision {
  available: boolean;
  active: boolean;
  reason: "available" | "disabled" | "unconfigured" | "unavailable" | "expired";
}

export interface RuntimeCapabilityView {
  mode: RuntimeMode;
  source: "local" | "platform";
  revision: number;
  cloudModels?: CloudHomeModelState;
  features: Record<RuntimeFeature, FeatureDecision>;
}
