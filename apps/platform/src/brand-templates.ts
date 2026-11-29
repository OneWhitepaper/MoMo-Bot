import { randomUUID } from "node:crypto";
import { parseRuntimeSettings, type RuntimeSettings } from "@momo/platform-contracts/runtime-settings";
import type { BrandTemplateDetail, BrandTemplateHead, BrandTemplateReceipt, BrandTemplateRevision, BrandTemplateScope, BrandTemplateTarget } from "../../../packages/platform-contracts/src/operator-console.ts";
import type { PoolClient } from "pg";
import { z } from "zod";
import { recordAudit } from "./authorization.ts";
import { PlatformError } from "./errors.ts";
import { invalidOperatorQuery, operatorMissing, operatorPage, operatorPagination, operatorQuery, operatorUuid } from "./operator-pagination.ts";
import { reserveConsoleOperatorReceipt, withConsoleOperatorReceipt } from "./operator-operation-receipts.ts";
import { synchronizeRuntimeGeneration } from "./runtime-generation.ts";
import { readDesiredSettings, replaceDesiredSettings } from "./runtime-settings.ts";
import { databaseTime } from "./workspace-access.ts";
import { runtimeSettingsSync } from "./workspace-console-routes.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";

const revision = z.number().int().min(1).max(2_147_483_647);
const desiredRevision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const label = z.string().trim().min(1).max(80).refine(value => !/[\p{Cc}\p{Cf}]/u.test(value));
const createInput = z.strictObject({ requestId: operatorUuid, label, brand: z.unknown() });
const reviseInput = createInput.extend({ expectedHeadRevision: revision });
const archiveInput = z.strictObject({ requestId: operatorUuid, expectedHeadRevision: revision });
const applyInput = z.strictObject({ requestId: operatorUuid, templateId: operatorUuid, templateRevision: revision, expectedSettingsRevision: desiredRevision });
const brandScopes = ["brand-template.create", "brand-template.revise", "brand-template.archive", "brand-template.apply"] as const satisfies readonly BrandTemplateScope[];
const revisionCursor = z.strictObject({ v: z.literal(1), kind: z.literal("brand-revisions"), templateId: operatorUuid, revision });
const headConflict = () => new PlatformError(409, "template_revision_conflict", "品牌模板已更新，请查看当前版本后重试。");
const archived = () => new PlatformError(409, "template_archived", "此品牌模板已归档。");
const invalid = () => new PlatformError(400, "invalid_request", "请检查品牌模板、版本和请求字段。");
const time = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
interface Head { id: string; current_revision: number; archived_at: Date | null }
type Brand = NonNullable<RuntimeSettings["brand"]>;

function checked<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw invalid();
  return result.data;
}
function brand(input: unknown): Brand {
  try { const value = parseRuntimeSettings({ brand: input }).brand; if (value) return value; } catch { /* Validation errors never include template contents. */ }
  throw invalid();
}
function checkedId(id: string): string { if (!operatorUuid.safeParse(id).success) throw operatorMissing(); return id; }
async function head(db: PoolClient, id: string, lock = false): Promise<Head> {
  const row = (await db.query<Head>(`SELECT id,current_revision,archived_at FROM momo_brand_template_heads WHERE id=$1${lock ? " FOR UPDATE" : ""}`, [checkedId(id)])).rows[0];
  if (!row) throw operatorMissing();
  return row;
}
async function revisionDetail(db: PoolClient, id: string, version: number): Promise<BrandTemplateDetail> {
  const { rows: [row] } = await db.query<BrandTemplateDetail>(`SELECT r.template_id AS "templateId",r.revision,r.label,r.actor_user_id AS "createdBy",
    ${time("r.created_at")} AS "createdAt",h.archived_at IS NOT NULL AS archived,r.brand
    FROM momo_brand_template_revisions r JOIN momo_brand_template_heads h ON h.id=r.template_id WHERE r.template_id=$1 AND r.revision=$2`, [checkedId(id), version]);
  if (!row) throw operatorMissing();
  return { ...row, brand: brand(row.brand) };
}

export async function listBrandTemplates(db: PoolClient, url: URL) {
  const search = operatorQuery(url, ["limit", "cursor"]);
  const { limit, cursor } = operatorPagination(search, "brand-templates", "");
  if (cursor && !operatorUuid.safeParse(cursor.id).success) throw invalidOperatorQuery();
  const { rows } = await db.query<BrandTemplateHead>(`SELECT h.id,r.label,h.current_revision AS "headRevision",${time("h.created_at")} AS "createdAt",
    ${time("h.archived_at")} AS "archivedAt" FROM momo_brand_template_heads h JOIN momo_brand_template_revisions r ON (r.template_id,r.revision)=(h.id,h.current_revision)
    WHERE $1::timestamptz IS NULL OR (h.created_at,h.id)<($1::timestamptz,$2::uuid) ORDER BY h.created_at DESC,h.id DESC LIMIT $3`,
  [cursor?.at ?? null, cursor?.id ?? null, limit + 1]);
  return operatorPage(rows, limit, "brand-templates", "");
}

export async function readBrandTemplate(db: PoolClient, id: string, rawRevision: string, url: URL) {
  operatorQuery(url, []);
  if (!/^[1-9][0-9]{0,9}$/u.test(rawRevision) || !revision.safeParse(Number(rawRevision)).success) throw operatorMissing();
  return revisionDetail(db, id, Number(rawRevision));
}

export async function listBrandRevisions(db: PoolClient, id: string, url: URL) {
  const search = operatorQuery(url, ["limit", "cursor"]);
  const limits = new URLSearchParams(search); limits.delete("cursor");
  const { limit } = operatorPagination(limits, "brand-revisions", id);
  await head(db, id);
  let after: number | null = null;
  const encoded = search.get("cursor");
  if (encoded !== null) {
    try {
      if (!/^[A-Za-z0-9_-]{1,768}$/u.test(encoded) || Buffer.from(encoded, "base64url").toString("base64url") !== encoded) throw invalidOperatorQuery();
      const parsed = revisionCursor.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
      if (parsed.templateId !== id) throw invalidOperatorQuery();
      after = parsed.revision;
    } catch { throw invalidOperatorQuery(); }
  }
  const { rows } = await db.query<BrandTemplateRevision>(`SELECT template_id AS "templateId",revision,label,actor_user_id AS "createdBy",${time("created_at")} AS "createdAt"
    FROM momo_brand_template_revisions WHERE template_id=$1 AND ($2::int IS NULL OR revision<$2) ORDER BY revision DESC LIMIT $3`, [id, after, limit + 1]);
  const items = rows.slice(0, limit), last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify({ v: 1, kind: "brand-revisions", templateId: id, revision: last.revision })).toString("base64url") : null };
}

export async function readBrandTarget(db: PoolClient, workspaceId: string): Promise<BrandTemplateTarget> {
  checkedId(workspaceId);
  if (!await lockWorkspaceAuthority(db, workspaceId)) throw operatorMissing();
  const { rows: [workspace] } = await db.query<BrandTemplateTarget["workspace"]>(`SELECT w.id,w.organization_id AS "organizationId",o.name AS "organizationName",w.name,w.slug,w.status
    FROM momo_workspaces w JOIN momo_organizations o ON o.id=w.organization_id WHERE w.id=$1 AND w.status NOT IN ('retained','deleted')`, [workspaceId]);
  if (!workspace) throw operatorMissing();
  const now = await databaseTime(db), current = await synchronizeRuntimeGeneration(db, workspaceId, now);
  return { workspace, settingsRevision: current.settingsRevision, brandingAllowed: current.features.includes("branding"), sync: await runtimeSettingsSync(db, current, now) };
}

async function saveRevision(db: PoolClient, id: string, version: number, actor: string, name: string, value: Brand) {
  await db.query("INSERT INTO momo_brand_template_revisions(template_id,revision,label,brand,actor_user_id) VALUES($1,$2,$3,$4,$5)", [id, version, name, JSON.stringify(value), actor]);
}

export async function mutateBrandTemplate(db: PoolClient, actorId: string, scope: BrandTemplateScope, targetId: string | null, raw: unknown): Promise<BrandTemplateReceipt> {
  if (targetId !== null) checkedId(targetId);
  const input = scope === "brand-template.create" ? (() => { const value = checked(createInput, raw); return { ...value, brand: brand(value.brand) }; })()
    : scope === "brand-template.revise" ? (() => { const value = checked(reviseInput, raw); return { ...value, brand: brand(value.brand) }; })()
    : scope === "brand-template.archive" ? checked(archiveInput, raw) : checked(applyInput, raw);
  const { requestId } = input;
  const reservation = await reserveConsoleOperatorReceipt(db, { actorId, scope, requestId, resourceId: targetId ?? requestId, normalizedInput: { targetId, ...input } });
  return withConsoleOperatorReceipt(db, reservation, async () => {
    let templateId: string, templateRevision: number, workspaceId: string | null = null, settingsRevision: number | null = null;
    let outcome: BrandTemplateReceipt["outcome"], action: string | null, organizationId: string | null = null;
    if (scope === "brand-template.create" && "brand" in input) {
      templateId = randomUUID(); templateRevision = 1;
      await db.query("INSERT INTO momo_brand_template_heads(id,current_revision) VALUES($1,1)", [templateId]);
      await saveRevision(db, templateId, 1, actorId, input.label, input.brand);
      outcome = "created"; action = "brand_template.created";
    } else if (scope === "brand-template.apply" && "templateId" in input && targetId) {
      templateId = input.templateId; templateRevision = input.templateRevision;
      const template = await head(db, templateId, true);
      if (template.archived_at) throw archived();
      const selected = await revisionDetail(db, templateId, templateRevision);
      const target = await readBrandTarget(db, targetId);
      const now = await databaseTime(db), current = await synchronizeRuntimeGeneration(db, targetId, now);
      if (current.status !== "running" || !current.binding) throw new PlatformError(409, "workspace_not_ready", "工作区运行环境尚未就绪。");
      if (!current.features.includes("branding")) throw new PlatformError(403, "feature_unavailable", "工作区没有品牌配置权益。");
      const previous = await readDesiredSettings(db, targetId);
      if (previous.revision !== input.expectedSettingsRevision) throw new PlatformError(409, "settings_revision_conflict", "工作区设置已更新，请查看当前版本后重试。");
      const desired = await replaceDesiredSettings(db, targetId, previous.revision, { ...previous.value, brand: selected.brand }, { kind: "operator", id: actorId });
      workspaceId = targetId; settingsRevision = desired.revision; organizationId = target.workspace.organizationId;
      outcome = desired.revision === previous.revision ? "unchanged" : "desired_saved"; action = "brand_template.applied";
    } else if ("expectedHeadRevision" in input && targetId) {
      const current = await head(db, targetId, true);
      if (input.expectedHeadRevision !== current.current_revision) throw headConflict();
      templateId = targetId; templateRevision = current.current_revision;
      if (scope === "brand-template.archive") {
        if (current.archived_at) { outcome = "already_archived"; action = null; }
        else {
          await db.query("UPDATE momo_brand_template_heads SET archived_at=clock_timestamp() WHERE id=$1", [targetId]);
          outcome = "archived"; action = "brand_template.archived";
        }
      } else if (scope === "brand-template.revise" && "brand" in input) {
        const revised = checked(reviseInput, raw);
        if (current.archived_at) throw archived();
        if (current.current_revision === 2_147_483_647) throw headConflict();
        templateRevision++;
        await saveRevision(db, targetId, templateRevision, actorId, revised.label, brand(revised.brand));
        await db.query("UPDATE momo_brand_template_heads SET current_revision=$2 WHERE id=$1", [targetId, templateRevision]);
        outcome = "revised"; action = "brand_template.revised";
      } else throw invalid();
    } else throw invalid();
    if (action) await recordAudit(db, organizationId, actorId, action, requestId);
    return { requestId, scope, templateId, templateRevision, workspaceId, settingsRevision, outcome };
  });
}

export async function readBrandReceipt(db: PoolClient, actorId: string, requestId: string, url: URL): Promise<BrandTemplateReceipt> {
  checkedId(requestId);
  const search = operatorQuery(url, ["scope"]), scope = search.get("scope");
  if (!brandScopes.some(value => value === scope)) throw invalidOperatorQuery();
  const { rows: [row] } = await db.query<{ result_json: string }>("SELECT result_json FROM momo_console_operator_requests WHERE actor_id=$1 AND scope=$2 AND request_id=$3 AND result_json IS NOT NULL", [actorId, scope, requestId]);
  if (!row) throw operatorMissing();
  return JSON.parse(row.result_json) as BrandTemplateReceipt;
}
