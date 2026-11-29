import type { RuntimeSettings } from "./runtime-settings.ts";
import type { SettingsApplied } from "./runtime-snapshot.ts";

const settingsRoute = /^\/api\/platform\/v1\/workspaces\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/settings$/u;

export const workspaceSettingsBodyLimit = 512 * 1024;
export const workspaceSettingsId = (target: string): string | undefined => settingsRoute.exec(target)?.[1];

export type SyncState = "not_bound" | "awaiting_runtime" | "pending" | "applied" | "stale" | "unavailable";
export type SettingsSection = keyof RuntimeSettings;

export interface SettingsSync {
  state: SyncState;
  lastAppliedAt: string | null;
  lastSeenAt: string | null;
  snapshotRevision: number | null;
  appliedSettingsRevision: number | null;
  installed: SettingsApplied["installed"] | null;
  expiresAt: string | null;
}

export interface SettingsResponse {
  workspace: { id: string; organizationId: string; name: string; slug: string };
  canManage: boolean;
  desired: { revision: number; updatedAt: string | null; value: RuntimeSettings } | null;
  sync: SettingsSync;
  editableSections: SettingsSection[];
}

export interface SaveSettings {
  expectedRevision: number;
  value: RuntimeSettings;
}
