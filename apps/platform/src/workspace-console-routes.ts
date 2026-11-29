import { workspaceSettingsId, type SettingsResponse, type SettingsSection, type SettingsSync, type SoftwareFeature } from "@momo/platform-contracts";
import { parseRuntimeSettings, type RuntimeSettings } from "@momo/platform-contracts/runtime-settings";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { PlatformConfig } from "./config.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { runtimeAccessStates, synchronizeRuntimeGeneration, type RuntimeGeneration } from "./runtime-generation.ts";
import { readDesiredSettings, replaceDesiredSettings } from "./runtime-settings.ts";
import { settingsAppliedInput } from "./runtime-snapshots.ts";
import type { PlatformAccount } from "./oidc/session-access.ts";
import { databaseTime } from "./workspace-access.ts";
import { workspaceConsoleMissing, workspaceForConsole } from "./workspace-console-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";

const input = z.strictObject({ expectedRevision: z.number().int().nonnegative(), value: z.unknown() });
const featureBySection = { brand: "branding", budgets: "budgets", billing: "pricing" } as const satisfies Record<SettingsSection, SoftwareFeature>;
const sections = ["brand", "budgets", "billing"] as const satisfies readonly SettingsSection[];
const activeStatus = z.enum(runtimeAccessStates);
const emptySync = { lastAppliedAt: null, lastSeenAt: null, snapshotRevision: null, appliedSettingsRevision: null, installed: null, expiresAt: null };
const invalid = () => new PlatformError(400, "invalid_request", "请检查工作区设置、版本和请求字段。");

interface SyncRow {
  last_seen_at: Date | null;
  received_at: Date | null;
  snapshot_revision: string | null;
  settings_revision: string | null;
  expires_at_ms: string | null;
  installed: unknown;
}

export async function runtimeSettingsSync(client: PoolClient, current: RuntimeGeneration, now: Date): Promise<SettingsSync> {
  if (!activeStatus.safeParse(current.status).success) return { ...emptySync, state: "unavailable" };
  const { binding } = current;
  if (!binding) return { ...emptySync, state: "not_bound" };
  const { rows: [row] } = await client.query<SyncRow>(`SELECT o.last_seen_at, a.received_at,
    a.snapshot_revision::text, a.settings_revision::text, a.expires_at_ms::text, a.installed
    FROM momo_runtime_bindings b
    LEFT JOIN momo_runtime_settings_observations o ON o.binding_id = b.id
    LEFT JOIN momo_runtime_applied_settings a ON a.binding_id = b.id AND a.binding_version = b.authorization_version
    WHERE b.id = $1 AND b.authorization_version = $2 AND b.revoked_at IS NULL`, [binding.id, binding.version]);
  const lastSeenAt = row?.last_seen_at?.toISOString() ?? null;
  const observed = { ...emptySync, lastSeenAt };
  if (!row?.received_at) return { ...observed, state: "awaiting_runtime" };
  const installed = settingsAppliedInput.shape.installed.safeParse(row.installed);
  const snapshotRevision = Number(row.snapshot_revision);
  const appliedSettingsRevision = Number(row.settings_revision);
  const expires = new Date(Number(row.expires_at_ms));
  if (!installed.success || !Number.isFinite(expires.getTime()) || !Number.isSafeInteger(snapshotRevision) || snapshotRevision < 1 ||
    !Number.isSafeInteger(appliedSettingsRevision) || appliedSettingsRevision < 0 || snapshotRevision > current.revision || appliedSettingsRevision > current.settingsRevision) {
    return { ...observed, state: "awaiting_runtime" };
  }
  const state = now >= expires ? "stale" : snapshotRevision < current.revision || appliedSettingsRevision < current.settingsRevision ? "pending" : "applied";
  return { state, lastSeenAt, lastAppliedAt: row.received_at.toISOString(), snapshotRevision, appliedSettingsRevision, installed: installed.data, expiresAt: expires.toISOString() };
}

export async function handleWorkspaceConsoleRoute({ request, account, config, pool, jsonBody }: {
  request: Request; account: PlatformAccount; config: PlatformConfig; pool: Pool;
  jsonBody: (request: Request) => Promise<unknown>;
}): Promise<Response | undefined> {
  const url = new URL(request.url);
  const workspaceId = workspaceSettingsId(url.pathname);
  const { method } = request;
  if (!workspaceId || method !== "GET" && method !== "PATCH") return undefined;
  if (url.search || method === "GET" && (request.headers.has("transfer-encoding") || ![null, "0"].includes(request.headers.get("content-length")))) throw invalid();
  if (method === "PATCH") {
    if (request.headers.has("authorization") || !request.headers.has("cookie")) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
    const origin = request.headers.get("origin");
    if (!origin || !config.allowedOrigins.includes(origin)) throw new PlatformError(403, "origin_required", "此操作需要可信请求来源。");
  }
  const lookup = (db: Pool | PoolClient) => workspaceForConsole(db, account.userId, { id: workspaceId }, method === "PATCH" ? "manage" : "settings-read", account.oidc?.organizationId);
  const hint = await lookup(pool);
  const result = await transaction(pool, async (client): Promise<SettingsResponse> => {
    if (await lockWorkspaceAuthority(client, workspaceId, [account.userId]) !== hint.organizationId) throw workspaceConsoleMissing();
    const { id, organizationId, name, slug, orgRole, status } = await lookup(client);
    const canManage = orgRole !== "member";
    const available = activeStatus.safeParse(status).success;
    const before = canManage ? await readDesiredSettings(client, id) : null;
    const now = await databaseTime(client);
    let current = await synchronizeRuntimeGeneration(client, id, now);
    const editableSections = canManage && available ? sections.filter(section => current.features.includes(featureBySection[section])) : [];
    let desired = before;
    if (method === "PATCH") {
      if (!available) throw new PlatformError(409, "workspace_unavailable", "此工作区目前无法更新运行设置。");
      if (!before) throw new PlatformError(403, "permission_denied", "此操作需要组织管理员权限。");
      const parsed = input.safeParse(await jsonBody(request));
      if (!parsed.success) throw invalid();
      let value: RuntimeSettings;
      try { value = parseRuntimeSettings(parsed.data.value); } catch { throw invalid(); }
      const changed = sections.filter(section => JSON.stringify(value[section]) !== JSON.stringify(before.value[section]));
      if (changed.length) {
        if (parsed.data.expectedRevision !== before.revision) throw new PlatformError(409, "settings_revision_conflict", "工作区设置已更新，请查看当前设置后重试。");
        if (changed.some(section => !editableSections.includes(section))) throw new PlatformError(403, "feature_unavailable", "当前工作区没有所需的软件权益。");
        desired = await replaceDesiredSettings(client, id, parsed.data.expectedRevision, value, { kind: "user", id: account.userId });
        current = await synchronizeRuntimeGeneration(client, id, now);
      }
    }
    return { workspace: { id, organizationId, name, slug }, canManage, desired, editableSections, sync: await runtimeSettingsSync(client, current, now) };
  });
  return Response.json(result, { headers: { "cache-control": "private, no-store" } });
}
