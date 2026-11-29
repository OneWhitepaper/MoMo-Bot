export type OrganizationRole = "owner" | "admin" | "member";
export type { OperatorUser, OperatorOrganization, OperatorPage, OperatorDeletedWorkspace } from "./operator-console.ts";
export type { BrandTemplateScope, BrandTemplateReceipt, BrandTemplateHead, BrandTemplateRevision, BrandTemplateDetail, BrandTemplateTarget } from "./operator-console.ts";
export { brandTemplateBodyLimit, isBrandTemplateWritePath } from "./operator-console.ts";
export { operatorAuditActions } from "./operator-console.ts";
export type { OperatorAuditAction, OperatorAuditResource, OperatorAuditEvent } from "./operator-console.ts";
export type * from "./recharge.ts";
export type { FleetAccountAction, FleetAction, FleetHostSummary, FleetJobStatus, FleetJobSummary, FleetRegistrationTarget, FleetRelease, FleetWorkspaceOperation } from "./fleet.ts";
export type WorkspaceStatus = "registered" | "provisioning" | "running" | "suspended" | "error" | "retained" | "deleted";
export type InvitationStatus = "pending" | "accepted" | "revoked" | "expired";

export interface PlatformUser {
  id: string;
  name: string;
  email: string;
}

export interface OrganizationSummary {
  id: string;
  name: string;
  role: OrganizationRole;
}

export interface PlatformSession {
  user: PlatformUser;
  organizations: OrganizationSummary[];
  expiresAt: string;
  oidc?: { organizationId: string };
  platformOperator?: boolean;
}

/** Display amount in decimal notation; never a JavaScript floating-point balance. */
export interface Money {
  amount: string;
  currency: string;
}

export interface ModelSummary {
  id: string;
  name: string;
  provider?: string;
}

/** Unavailable balance is unknown, not a confirmed zero. */
export interface GatewaySummary {
  status: "unavailable" | "ready";
  balance: Money | null;
  models: ModelSummary[];
  nativeQuota?: BillingQuota;
}

export interface UsageRecord {
  id: string;
  model: string;
  createdAt: string;
  amount: string;
  currency: string;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageResponse {
  status: "unavailable" | "ready";
  records: UsageRecord[];
  total: string | null;
  currency: string | null;
  nativeUsage?: BillingUsagePage;
}

export interface ActivityEntry {
  id: string;
  action: string;
  createdAt: string;
  actorName?: string;
}

export interface OverviewResponse {
  organization: OrganizationSummary;
  counts: { members: number; workspaces: number; devices: number };
  gateway: GatewaySummary;
  recentActivity: ActivityEntry[];
}

export interface OrganizationMember {
  userId: string;
  name: string;
  email: string;
  role: OrganizationRole;
  joinedAt: string;
}

export interface InvitationSummary {
  id: string;
  email: string;
  role: Exclude<OrganizationRole, "owner">;
  status: InvitationStatus;
  expiresAt: string;
  createdAt: string;
}

export interface WorkspaceSummary {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  status: WorkspaceStatus;
  createdAt: string;
}

export interface InstallationSummary {
  id: string;
  name: string;
  platform: "darwin" | "windows" | "linux";
  appVersion: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  revokedAt: string | null;
}

export interface PlatformErrorResponse {
  error: { code: string; message: string };
}

export interface OrganizationsResponse { organizations: OrganizationSummary[] }
export interface OrganizationResponse { organization: OrganizationSummary }
export interface MembersResponse { members: OrganizationMember[] }
export interface InvitationsResponse { invitations: InvitationSummary[] }
export interface WorkspacesResponse { workspaces: WorkspaceSummary[] }
export interface InstallationsResponse { installations: InstallationSummary[] }

export interface BillingAccountSummary {
  id: string;
  kind: "personal" | "organization";
  organizationId: string | null;
  name: string;
  canManage: boolean;
}

export interface BillingAccountsResponse { accounts: BillingAccountSummary[] }
export type BillingAccountStatus = "inactive" | "activating" | "unavailable" | "ready";

/** Native reservation counters can include in-flight debits. Persisted counters may lag. */
export type BillingQuotaSource = "native_cache" | "persisted";

/** Native gateway quota and conversion ratio, expressed as exact decimal strings. */
export interface BillingQuota {
  remaining: string;
  remainingSource: BillingQuotaSource;
  used: string;
  usedSource: BillingQuotaSource;
  quotaPerUnit: string;
}

export interface BillingAccountState {
  account: BillingAccountSummary;
  status: BillingAccountStatus;
  quota: BillingQuota | null;
}

export interface BillingPage<T> {
  status: BillingAccountStatus;
  items: T[];
  nextCursor: string | null;
}

export type BillingModelPage = BillingPage<ModelSummary>;
export type BillingKeyPage = BillingPage<BillingKey>;
export interface BillingUsagePage extends BillingPage<BillingUsageRecord> {
  source: "gateway_settled";
  unavailableReason?: "consume_logging_disabled";
  quotaPerUnit: string | null;
}

export interface BillingUsageRecord {
  id: string;
  model: string;
  createdAt: string;
  quota: string;
  inputTokens: number;
  outputTokens: number;
  requestId: string;
}

export interface BillingKey {
  id: string;
  name: string;
  models: string[];
  createdAt: string;
  expiresAt: string;
  remainingQuota: string;
  quotaSource: BillingQuotaSource;
  usedQuota: string;
  usedQuotaSource: BillingQuotaSource;
  status: "active" | "inactive" | "revocation_pending" | "revoked";
}

export interface BillingKeyInput {
  operationId: string;
  name: string;
  models: string[];
  expiresAt: string;
  quota: string;
  replacesKeyId?: string;
}

export interface BillingOperation {
  id: string;
  kind: "activate" | "create_key";
  status: "pending" | "succeeded" | "failed";
  keyId: string | null;
  errorCode: string | null;
  createdAt: string;
  /** Null means delivery does not apply or the gateway has not confirmed its current state. */
  deliveryStatus: "available" | "acknowledged" | "unavailable" | "revocation_pending" | "revoked" | null;
}

export interface BillingOperationResponse { operation: BillingOperation }
export interface BillingOperationsResponse { operations: BillingOperation[] }
export interface BillingKeyDelivery { keyId: string; secret: string; expiresAt: string }
export interface BillingKeyRevocation { status: "revocation_pending" | "revoked" }

export type * from "./desktop.ts";
export type * from "./runtime.ts";
export { oidcStartInput, oidcStartResponse, oidcApprovalInput, oidcProviderStatus, oidcSelfStatus, oidcReturnPath } from "./oidc.ts";
export type { OidcStartInput, OidcStartResponse, OidcApprovalInput, OidcProviderStatus, OidcSelfStatus } from "./oidc.ts";
export type { BillingModelPrice, ModelPriceCategory, ModelPriceDependency, ModelPriceReason, ModelPriceContextBound, ModelPriceSnapshot } from "./model-pricing.ts";

export type { RuntimeSnapshot, SettingsApplied } from "./runtime-snapshot.ts";
export { workspaceSettingsBodyLimit, workspaceSettingsId } from "./workspace-console.ts";
export type { SaveSettings, SettingsResponse, SettingsSection, SettingsSync, SyncState } from "./workspace-console.ts";

export type * from "./software-plans.ts";
export type * from "./cloud-home.ts";
export * from "./workspace-portal.ts";
export * from "./workspace-members.ts";
