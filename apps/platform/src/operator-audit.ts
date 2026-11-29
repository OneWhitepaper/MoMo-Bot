import { operatorAuditActions, type OperatorAuditAction, type OperatorAuditEvent, type OperatorAuditResource } from "../../../packages/platform-contracts/src/operator-console.ts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { invalidOperatorQuery, operatorPage, operatorPagination, operatorQuery, operatorUserId, operatorUuid } from "./operator-pagination.ts";

const actionSchema = z.enum(operatorAuditActions);
const receiptSchema = z.object({
  requestId: operatorUuid,
  scope: z.enum(["brand-template.create", "brand-template.revise", "brand-template.archive", "brand-template.apply"]),
  templateId: operatorUuid, templateRevision: z.number().int().min(1).max(2_147_483_647),
  workspaceId: operatorUuid.nullable(), settingsRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
});
const templateScope: Partial<Record<OperatorAuditAction, string>> = {
  "brand_template.created": "brand-template.create", "brand_template.revised": "brand-template.revise",
  "brand_template.archived": "brand-template.archive", "brand_template.applied": "brand-template.apply",
};
interface AuditRow {
  id: string; organizationId: string | null; actorId: string | null; action: string; resource_id: string; createdAt: string; result_json: string | null;
}

function resource(row: AuditRow, action: OperatorAuditAction): OperatorAuditResource | null {
  const id = row.resource_id;
  if (action === "organization.created") return operatorUuid.safeParse(id).success ? { kind: "organization", id } : null;
  if (action.startsWith("member.")) return operatorUserId.safeParse(id).success ? { kind: "user", id } : null;
  if (action.startsWith("desktop_enrollment.")) return operatorUuid.safeParse(id).success ? { kind: "enrollment", id } : null;
  if (action.startsWith("software_grant.")) return operatorUuid.safeParse(id).success ? { kind: "software_grant", id } : null;
  if (action === "software_plan.revised") {
    const match = /^([a-z][a-z0-9-]{1,30}):([1-9][0-9]{0,15})$/u.exec(id);
    const revision = Number(match?.[2]);
    return match && Number.isSafeInteger(revision) ? { kind: "software_plan", key: match[1], revision } : null;
  }
  if (templateScope[action] && row.result_json) {
    let parsed: z.infer<typeof receiptSchema>;
    try { parsed = receiptSchema.parse(JSON.parse(row.result_json)); } catch { return null; }
    if (parsed.requestId !== id || parsed.scope !== templateScope[action]) return null;
    if (action === "brand_template.applied") return parsed.workspaceId && parsed.settingsRevision !== null
      ? { kind: "workspace_brand", id: parsed.workspaceId, templateId: parsed.templateId, templateRevision: parsed.templateRevision, settingsRevision: parsed.settingsRevision } : null;
    return { kind: "brand_template", id: parsed.templateId, revision: parsed.templateRevision };
  }
  return null;
}

export async function readOperatorAudit(db: PoolClient, url: URL) {
  const search = operatorQuery(url, ["organizationId", "scope", "action", "limit", "cursor"]);
  const organizationId = search.get("organizationId"), scope = search.get("scope"), rawAction = search.get("action");
  if (organizationId === null ? scope !== "platform" : scope !== null || !operatorUuid.safeParse(organizationId).success) throw invalidOperatorQuery();
  if (rawAction !== null && !actionSchema.safeParse(rawAction).success) throw invalidOperatorQuery();
  const filter = JSON.stringify([organizationId, rawAction]);
  const { limit, cursor } = operatorPagination(search, "operator-audit", filter);
  if (cursor && !operatorUuid.safeParse(cursor.id).success) throw invalidOperatorQuery();
  const scopeFilter = organizationId === null ? "e.organization_id IS NULL AND $1::uuid IS NULL" : "e.organization_id=$1::uuid";
  const { rows } = await db.query<AuditRow>(`SELECT e.id,e.organization_id AS "organizationId",e.actor_user_id AS "actorId",e.action,e.resource_id,
    to_char(e.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt",r.result_json
    FROM momo_audit_events e LEFT JOIN momo_console_operator_requests r ON r.actor_id=e.actor_user_id AND r.request_id::text=e.resource_id AND r.scope=CASE e.action
      WHEN 'brand_template.created' THEN 'brand-template.create' WHEN 'brand_template.revised' THEN 'brand-template.revise'
      WHEN 'brand_template.archived' THEN 'brand-template.archive' WHEN 'brand_template.applied' THEN 'brand-template.apply' END
    WHERE ${scopeFilter} AND e.action=ANY($2::text[]) AND ($3::text IS NULL OR e.action=$3)
      AND ($4::timestamptz IS NULL OR (e.created_at,e.id)<($4::timestamptz,$5::uuid)) ORDER BY e.created_at DESC,e.id DESC LIMIT $6`,
  [organizationId, operatorAuditActions, rawAction, cursor?.at ?? null, cursor?.id ?? null, limit + 1]);
  const events: OperatorAuditEvent[] = rows.map(row => {
    const action = actionSchema.parse(row.action);
    return { id: row.id, organizationId: row.organizationId, actorId: row.actorId, action, resource: resource(row, action), createdAt: row.createdAt };
  });
  return operatorPage(events, limit, "operator-audit", filter);
}
