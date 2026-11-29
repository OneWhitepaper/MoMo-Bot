import type { CloudHomeOwnership } from "./cloud-home.ts";

export type ModelProvider = "anthropic" | "openai" | "openrouter";
export type ModelCatalog = Record<ModelProvider, string[]>;

export type ModelSubject =
  | { kind: "desktop"; organizationId: string; userId: string; deviceId: string }
  | { kind: "workspace"; organizationId: string; workspaceId: string; bindingId: string }
  | { kind: "cloudHome"; bindingId: string; machineId: string; generation: number; modelEpoch: number; ownership: CloudHomeOwnership };

export interface ModelAssignment {
  revision: number;
  catalog: ModelCatalog;
  credentialQuota: string;
  credentialTtlSeconds: number;
}

export type SoftwareFeature = "branding" | "budgets" | "pricing" | "hostedAccess" | "managedModels";
export type WorkspaceRole = "admin" | "member";
export type ConsumeHandoff = { contractVersion?: 1; workspace: string; code: string; verifier: string };
export type CheckHandoff = { contractVersion?: 1; workspace: string; grant: string };
export type HandoffIdentity = { contractVersion: 1; email: string; role: WorkspaceRole; grant: string };
export type HostedConnectReview = { workspace: { name: string; origin: string }; role: WorkspaceRole; email: string; reviewProof: string };
export type HostedConnectCompletion = { callback: string };
