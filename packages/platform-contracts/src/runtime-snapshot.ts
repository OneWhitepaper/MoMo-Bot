import type { ModelCatalog, SoftwareFeature } from "./runtime.ts";
import type { RuntimeSettings } from "./runtime-settings.ts";

export interface RuntimeSnapshot extends RuntimeSettings {
  version: 1;
  bindingId: string;
  workspaceId: string;
  workspaceSlug: string;
  publicOrigin: string;
  accessState: "registered" | "provisioning" | "running";
  revision: number;
  settingsRevision: number;
  applyReceipt: string;
  issuedAt: number;
  expiresAt: number;
  features: SoftwareFeature[];
  models: { catalog: ModelCatalog; token: string } | null;
}

export interface SettingsApplied {
  version: 1;
  snapshotRevision: number;
  settingsRevision: number;
  issuedAt: number;
  receipt: string;
  installed: {
    branding: "default" | "configured" | "retained";
    budget: "off" | "configured" | "retained";
    pricing: "unset" | "configured" | "retained";
  };
}
