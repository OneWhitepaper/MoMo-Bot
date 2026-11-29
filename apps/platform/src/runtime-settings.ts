import { randomUUID } from "node:crypto";
import { parseRuntimeSettings, type RuntimeSettings } from "@momo/platform-contracts/runtime-settings";
import type { PoolClient } from "pg";
import { z } from "zod";
import { PlatformError } from "./errors.ts";
import { synchronizeRuntimeGeneration } from "./runtime-generation.ts";
import { readDesiredSettings as readScopedSettings, settingsView } from "./runtime-settings-store.ts";
import type { DesiredRuntimeSettings, RuntimeSettingsRow } from "./runtime-settings-store.ts";
import type { DatabaseClient } from "./authorization.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";

export type { DesiredRuntimeSettings } from "./runtime-settings-store.ts";

export type RuntimeSettingsActor = { kind: "user" | "operator"; id: string };

const actorSchema = z.strictObject({ kind: z.enum(["user", "operator"]), id: z.string().min(1).max(256)
  .refine(id => id.trim() === id && !/\p{Cc}/u.test(id)) });
const workspaceIdSchema = z.uuid();
const missing = () => new PlatformError(404, "workspace_not_found", "工作区不存在或不可访问。");
const invalid = () => new PlatformError(400, "invalid_request", "请检查工作区设置、版本和请求字段。");
const conflict = () => new PlatformError(409, "settings_revision_conflict", "工作区设置已更新，请查看当前设置后重试。");

function checkedWorkspaceId(workspaceId: string): string {
  if (!workspaceIdSchema.safeParse(workspaceId).success) throw invalid();
  return workspaceId;
}

/** Reads the desired value of a workspace already scoped by the caller. */
export function readDesiredSettings(db: DatabaseClient, workspaceId: string): Promise<DesiredRuntimeSettings> {
  return readScopedSettings(db, checkedWorkspaceId(workspaceId));
}

/** The caller authorizes the actor and changed settings in the same transaction as this write, under workspace authority locks. */
export async function replaceDesiredSettings(client: PoolClient, workspaceId: string, expectedRevision: number, settings: unknown,
  actor: RuntimeSettingsActor): Promise<DesiredRuntimeSettings> {
  checkedWorkspaceId(workspaceId);
  const author = actorSchema.safeParse(actor);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !author.success || settings === undefined) throw invalid();
  let desired: RuntimeSettings;
  try { desired = parseRuntimeSettings(settings); } catch { throw invalid(); }
  const organizationId = await lockWorkspaceAuthority(client, workspaceId, author.data.kind === "user" ? [author.data.id] : []);
  if (!organizationId) throw missing();
  const before = await readDesiredSettings(client, workspaceId);
  const canonical = JSON.stringify(desired);
  if (canonical === JSON.stringify(before.value)) return before;
  if (before.revision !== expectedRevision) throw conflict();
  if (before.revision === Number.MAX_SAFE_INTEGER) throw new PlatformError(409, "settings_revision_exhausted", "工作区设置版本已达到上限。");

  const { rows: [row] } = await client.query<RuntimeSettingsRow>(`
    WITH saved AS (
      INSERT INTO momo_runtime_desired_settings(workspace_id, settings_revision, settings) VALUES ($1, $2::bigint + 1, $3)
      ON CONFLICT (workspace_id) DO UPDATE SET settings_revision = EXCLUDED.settings_revision, settings = EXCLUDED.settings, updated_at = EXCLUDED.updated_at
      WHERE momo_runtime_desired_settings.settings_revision = $2::bigint
      RETURNING workspace_id, settings_revision, settings, updated_at
    ), audited AS (
      INSERT INTO momo_audit_events(id, organization_id, actor_user_id, operator_id, action, resource_id, created_at)
      SELECT $4, $5, $6, $7, 'workspace.settings_changed', workspace_id::text, updated_at FROM saved RETURNING resource_id
    )
    SELECT s.settings_revision::text, s.settings, s.updated_at FROM saved s JOIN audited a ON a.resource_id = s.workspace_id::text`,
  [workspaceId, before.revision, canonical, randomUUID(), organizationId, author.data.kind === "user" ? author.data.id : null,
    author.data.kind === "operator" ? author.data.id : null]);
  if (!row) throw conflict();
  await synchronizeRuntimeGeneration(client, workspaceId);
  return settingsView(row);
}
