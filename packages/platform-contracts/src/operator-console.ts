/** Operator-only directory projection; no account sessions or tenant content. */
export interface OperatorUser {
  id: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
  operatorStatus: "none" | "active" | "revoked";
}

export interface OperatorDeletedWorkspace {
  id: string;
  name: string;
  slug: string;
  deletedAt: string;
}

export interface OperatorOrganization {
  id: string;
  name: string;
  createdAt: string;
  memberCount: number;
  workspaceCount: number;
}

/** The cursor resumes the exact selected filter and grants no resource access. */
export interface OperatorPage<T> { items: T[]; nextCursor: string | null }

export type BrandTemplateScope = "brand-template.create" | "brand-template.revise" | "brand-template.archive" | "brand-template.apply";
/** A desired-settings receipt does not acknowledge installation by the runtime. */
export interface BrandTemplateReceipt {
  requestId: string;
  scope: BrandTemplateScope;
  templateId: string;
  templateRevision: number;
  workspaceId: string | null;
  settingsRevision: number | null;
  outcome: "created" | "revised" | "archived" | "already_archived" | "desired_saved" | "unchanged";
}

export interface BrandTemplateHead { id: string; label: string; headRevision: number; createdAt: string; archivedAt: string | null }
export interface BrandTemplateRevision { templateId: string; revision: number; label: string; createdBy: string; createdAt: string }
export interface BrandTemplateDetail extends BrandTemplateRevision {
  archived: boolean;
  brand: NonNullable<import("./runtime-settings.ts").RuntimeSettings["brand"]>;
}
export interface BrandTemplateTarget {
  workspace: { id: string; organizationId: string; organizationName: string; name: string; slug: string; status: import("./index.ts").WorkspaceStatus };
  settingsRevision: number;
  brandingAllowed: boolean;
  sync: import("./workspace-console.ts").SettingsSync;
}

export const brandTemplateBodyLimit = 512 * 1024;
export function isBrandTemplateWritePath(path: string): boolean {
  return path === "/api/platform/v1/operations/brand-templates" || /^\/api\/platform\/v1\/operations\/brand-templates\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/revisions$/u.test(path);
}

export const operatorAuditActions = [
  "organization.created", "member.role_changed", "member.removed", "desktop_enrollment.approved", "desktop_enrollment.denied",
  "software_plan.revised", "software_grant.issued", "software_grant.replaced", "software_grant.revoked",
  "brand_template.created", "brand_template.revised", "brand_template.archived", "brand_template.applied",
] as const;
export type OperatorAuditAction = typeof operatorAuditActions[number];
export type OperatorAuditResource =
  | { kind: "organization" | "user" | "enrollment" | "software_grant"; id: string }
  | { kind: "software_plan"; key: string; revision: number }
  | { kind: "brand_template"; id: string; revision: number }
  | { kind: "workspace_brand"; id: string; templateId: string; templateRevision: number; settingsRevision: number };
/** Events represent recorded platform actions; other services retain their own histories. */
export interface OperatorAuditEvent {
  id: string;
  organizationId: string | null;
  actorId: string | null;
  action: OperatorAuditAction;
  resource: OperatorAuditResource | null;
  createdAt: string;
}
