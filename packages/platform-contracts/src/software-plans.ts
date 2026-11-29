import type { WorkspaceSummary } from "./index.ts";
import type { SoftwareFeature } from "./runtime.ts";

export type { SoftwareFeature } from "./runtime.ts";

export interface SoftwarePlanRevision {
  planKey: string;
  revision: number;
  label: string;
  features: SoftwareFeature[];
  maxGrantDays: number;
}

export interface CreateSoftwarePlan {
  requestId: string;
  planKey: string;
  expectedLatestRevision: number;
  label: string;
  features: SoftwareFeature[];
  maxGrantDays: number;
}

export type ChangeSoftwareGrant =
  | { requestId: string; expectedRevision: number; intent: "grant"; planKey: string; planRevision: number; expiresAt: string }
  | { requestId: string; expectedRevision: number; intent: "revoke" };

export interface SoftwareGrantView {
  id: string;
  workspaceId: string;
  source: "software_plan";
  plan: SoftwarePlanRevision;
  features: SoftwareFeature[];
  status: "active" | "expired" | "revoked" | "replaced";
  issuedAt: string;
  expiresAt: string;
  endedAt: string | null;
}

export interface OperatorSoftwareGrantView extends SoftwareGrantView {
  issuedBy: string;
  endedBy: string | null;
}

export interface SoftwarePage<T> {
  items: T[];
  nextCursor: string | null;
}

export interface SoftwarePlanResponse { plan: SoftwarePlanRevision }
export type SoftwarePlansResponse = SoftwarePage<SoftwarePlanRevision>;
export type SoftwareWorkspacesResponse = SoftwarePage<WorkspaceSummary>;

export interface SoftwareGrantChangeResponse {
  revision: number;
  grant: OperatorSoftwareGrantView | null;
}

export interface SoftwareGrantHistoryResponse extends SoftwarePage<OperatorSoftwareGrantView> {
  revision: number;
  currentGrant: OperatorSoftwareGrantView | null;
}

export interface WorkspaceSoftwareEntitlements {
  workspace: WorkspaceSummary;
  features: { feature: SoftwareFeature; expiresAt: string }[];
  currentGrant: SoftwareGrantView | null;
  latestGrant: SoftwareGrantView | null;
}

export interface OrganizationSoftwareEntitlementsResponse extends SoftwarePage<WorkspaceSoftwareEntitlements> {
  memberCount: number;
}

export interface OrganizationSoftwareGrantHistoryResponse extends SoftwarePage<SoftwareGrantView> {
  memberCount: number;
  entitlements: WorkspaceSoftwareEntitlements;
}
