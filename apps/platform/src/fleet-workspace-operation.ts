import type { FleetJobStatus, FleetWorkspaceOperation } from "@momo/platform-contracts";
import type { Pool } from "pg";
import { fleetJobUuid } from "../../../packages/platform-contracts/src/fleet-registration.ts";
import type { PlatformConfig } from "./config.ts";
import { transaction } from "./database.ts";
import type { PlatformAccount } from "./oidc/session-access.ts";
import { invalidOperatorQuery } from "./operator-pagination.ts";
import { workspaceConsoleMissing, workspaceForConsole } from "./workspace-console-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";
import { recheckPortalSession } from "./workspace-portal-links.ts";

const operationPath = /^\/api\/platform\/v1\/workspaces\/([^/]+)\/operation$/u;
export const isFleetWorkspaceOperationPath = (path: string) => operationPath.test(path);

type JobRow = { action: FleetWorkspaceOperation["action"]; status: FleetJobStatus; target_count: number;
  phase: string; error_code: string | null; updated_at: Date };

export async function handleFleetWorkspaceOperation({ request, account, config, pool }: {
  request: Request; account: PlatformAccount; config: PlatformConfig; pool: Pool;
}): Promise<Response | undefined> {
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const path = operationPath.exec(url.pathname);
  if (!path) return;
  if (url.href.includes("?") || request.headers.has("transfer-encoding") || ![null, "0"].includes(request.headers.get("content-length"))) throw invalidOperatorQuery();
  const workspaceId = path[1];
  if (!fleetJobUuid.safeParse(workspaceId).success) throw workspaceConsoleMissing();
  const lookup = (db: Parameters<typeof workspaceForConsole>[0]) => workspaceForConsole(db, account.userId, { id: workspaceId }, "settings-read", account.oidc?.organizationId);
  const hint = await lookup(pool);
  const operation = await transaction(pool, async (db): Promise<FleetWorkspaceOperation | null> => {
    if (await lockWorkspaceAuthority(db, workspaceId, [account.userId]) !== hint.organizationId) throw workspaceConsoleMissing();
    await recheckPortalSession(db, config, account);
    const workspace = await lookup(db);
    const { rows: [job] } = await db.query<JobRow>(`SELECT j.action,j.status,j.target_count,j.phase,j.error_code,j.updated_at
      FROM momo_fleet_job_targets t JOIN momo_fleet_jobs j ON j.id=t.job_id
      WHERE t.workspace_id=$1 AND t.organization_id=$2
      ORDER BY (j.status IN ('running','recovering')) DESC,(j.status='queued') DESC,
        CASE WHEN j.status='queued' THEN j.created_at END ASC,
        CASE WHEN j.status='queued' THEN j.id END ASC,j.created_at DESC,j.id DESC LIMIT 1`, [workspace.id, workspace.organizationId]);
    if (!job) return null;
    const base = { action: job.action, status: job.status, updatedAt: job.updated_at.toISOString() };
    return job.target_count === 1 ? { ...base, scope: "workspace", phase: job.phase, errorCode: job.error_code } : { ...base, scope: "batch" };
  });
  return Response.json({ operation }, { headers: { "cache-control": "private, no-store" } });
}
