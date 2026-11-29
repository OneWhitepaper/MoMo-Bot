import type { FleetAction } from "@momo/platform-contracts";
import type { PoolClient } from "pg";
import { revokeWorkspaceAccess } from "./workspace-access.ts";
import { lockWorkspaceAuthority, lockWorkspaceEntitlements } from "./workspace-locks.ts";

export async function lockFleetRuntimeAccess(db: PoolClient, action: FleetAction, workspaceIds: readonly string[]): Promise<void> {
  if (!["suspend", "retain", "purge"].includes(action)) return;
  for (const workspaceId of [...workspaceIds].sort()) {
    await lockWorkspaceAuthority(db, workspaceId);
    if (action !== "suspend") await lockWorkspaceEntitlements(db, workspaceId);
  }
}

export async function restrictFleetRuntimeAccess(db: PoolClient, action: FleetAction, workspaceIds: readonly string[]): Promise<void> {
  const reason = action === "suspend" ? "suspended" : action === "retain" || action === "purge" ? "deleted" : null;
  if (reason === null) return;
  for (const workspaceId of [...workspaceIds].sort()) await revokeWorkspaceAccess(db, workspaceId, reason);
}
