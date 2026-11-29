import { parseRuntimeSettings, type RuntimeSettings } from "@momo/platform-contracts/runtime-settings";
import type { DatabaseClient } from "./authorization.ts";
import { PlatformError } from "./errors.ts";

export interface DesiredRuntimeSettings {
  revision: number;
  updatedAt: string | null;
  value: RuntimeSettings;
}

export type RuntimeSettingsRow = { settings_revision: string; updated_at: Date; settings: unknown };

export function settingsView(row: RuntimeSettingsRow): DesiredRuntimeSettings {
  const revision = Number(row.settings_revision);
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid stored runtime settings revision");
  return { revision, updatedAt: row.updated_at.toISOString(), value: parseRuntimeSettings(row.settings) };
}

/** Reads the desired value of a workspace already scoped by the caller. */
export async function readDesiredSettings(db: DatabaseClient, workspaceId: string): Promise<DesiredRuntimeSettings> {
  const { rows: [row] } = await db.query<RuntimeSettingsRow | { settings_revision: null; updated_at: null; settings: null }>(`
    SELECT s.settings_revision::text, s.updated_at, s.settings
    FROM momo_workspaces w LEFT JOIN momo_runtime_desired_settings s ON s.workspace_id = w.id WHERE w.id = $1`, [workspaceId]);
  if (!row) throw new PlatformError(404, "workspace_not_found", "工作区不存在或不可访问。");
  if (row.settings_revision === null) return { revision: 0, updatedAt: null, value: parseRuntimeSettings({}) };
  return settingsView(row);
}
