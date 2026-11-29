import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { OrganizationMember, OrganizationRole, OrganizationSummary } from "@momo/platform-contracts";
import { transaction } from "./database.ts";
import { organizationFor, recordAudit } from "./authorization.ts";
import { PlatformError } from "./errors.ts";
import { databaseTime } from "./workspace-access.ts";
import { cutOffWorkspaceHandoffs, lockDesktopDevices, lockOrganizationMembers, lockOrganizations, lockRuntimeBindings, lockWorkspaceMembers, lockWorkspaces } from "./workspace-locks.ts";
import { enqueueNativeRevocations, markNativeCredentialsRevoking } from "./model-access.ts";
import { invalidateOrganizationCloudHomes } from "./cloud-home-machines.ts";

const roleRank: Record<OrganizationRole, number> = { owner: 3, admin: 2, member: 1 };

export async function listOrganizations(pool: Pool, userId: string): Promise<OrganizationSummary[]> {
  const result = await pool.query<OrganizationSummary>("SELECT o.id, o.name, m.role FROM momo_organizations o JOIN momo_memberships m ON m.organization_id = o.id WHERE m.user_id = $1 ORDER BY o.created_at, o.id", [userId]);
  return result.rows;
}

export async function createOrganization(pool: Pool, userId: string, name: string): Promise<OrganizationSummary> {
  return transaction(pool, async client => {
    await client.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [userId]);
    const owned = await client.query<{ count: string }>("SELECT count(*) FROM momo_memberships WHERE user_id = $1 AND role = 'owner'", [userId]);
    if (Number(owned.rows[0].count) >= 20) throw new PlatformError(409, "organization_limit", "每个账号最多创建 20 个组织。");
    const id = randomUUID();
    await client.query("INSERT INTO momo_organizations(id, name) VALUES ($1, $2)", [id, name]);
    await client.query("INSERT INTO momo_memberships(organization_id, user_id, role) VALUES ($1, $2, 'owner')", [id, userId]);
    await client.query("INSERT INTO momo_billing_accounts(id, organization_id) VALUES ($1, $2)", [randomUUID(), id]);
    await recordAudit(client, id, userId, "organization.created", id);
    return { id, name, role: "owner" };
  });
}

export async function listMembers(pool: Pool, userId: string, organizationId: string): Promise<OrganizationMember[]> {
  await organizationFor(pool, userId, organizationId);
  const result = await pool.query<{ user_id: string; name: string; email: string; role: OrganizationRole; created_at: Date }>(
    'SELECT m.user_id, u.name, u.email, m.role, m.created_at FROM momo_memberships m JOIN "user" u ON u.id = m.user_id WHERE m.organization_id = $1 ORDER BY m.created_at, m.user_id',
    [organizationId],
  );
  return result.rows.map(row => ({ userId: row.user_id, name: row.name, email: row.email, role: row.role, joinedAt: row.created_at.toISOString() }));
}

export async function changeMember(pool: Pool, actorId: string, organizationId: string, targetId: string, nextRole: OrganizationRole | null): Promise<void> {
  await transaction(pool, async client => {
    await lockOrganizations(client, [organizationId]);
    await lockOrganizationMembers(client, organizationId, [actorId, targetId]);
    const actor = await organizationFor(client, actorId, organizationId, true);
    const target = await client.query<{ role: OrganizationRole }>("SELECT role FROM momo_memberships WHERE organization_id = $1 AND user_id = $2", [organizationId, targetId]);
    if (!target.rowCount) throw new PlatformError(404, "member_not_found", "成员不存在。");
    const previous = target.rows[0].role;
    if ((previous === "owner" || nextRole === "owner") && actor.role !== "owner") throw new PlatformError(403, "owner_required", "只有组织所有者可以修改所有者权限。");
    if (previous === "owner" && nextRole !== "owner") {
      const owners = await client.query<{ count: string }>("SELECT count(*) FROM momo_memberships WHERE organization_id = $1 AND role = 'owner'", [organizationId]);
      if (Number(owners.rows[0].count) <= 1) throw new PlatformError(409, "last_owner", "请先指定另一位所有者。");
    }
    const accessReduced = nextRole === null || roleRank[nextRole] < roleRank[previous];
    const workspaces = nextRole === null ? await lockWorkspaces(client, organizationId) : [];
    if (workspaces.length) {
      await lockWorkspaceMembers(client, workspaces, [targetId]);
      await lockRuntimeBindings(client, workspaces);
    }
    if (accessReduced) await lockDesktopDevices(client, organizationId, targetId);
    if (workspaces.length) {
      await client.query("DELETE FROM momo_workspace_members WHERE workspace_id = ANY($1::uuid[]) AND user_id = $2", [workspaces, targetId]);
      await cutOffWorkspaceHandoffs(client, workspaces, { now: await databaseTime(client), userId: targetId });
    }
    if (nextRole === null) {
      await client.query("DELETE FROM momo_oidc_links WHERE organization_id = $1 AND user_id = $2", [organizationId, targetId]);
      await client.query("DELETE FROM momo_oidc_flows WHERE organization_id = $1 AND otp_user_id = $2 AND intent = 'link'", [organizationId, targetId]);
      await client.query("DELETE FROM momo_memberships WHERE organization_id = $1 AND user_id = $2", [organizationId, targetId]);
    }
    else await client.query(`UPDATE momo_memberships SET role = $3,
      authorization_version = CASE WHEN $4 THEN nextval('momo_membership_authorization_version') ELSE authorization_version END
      WHERE organization_id = $1 AND user_id = $2`, [organizationId, targetId, nextRole, accessReduced]);
    if (nextRole !== previous) await invalidateOrganizationCloudHomes(client, organizationId, { actorId });
    let credentials: string[] = [];
    if (accessReduced) {
      await client.query(`UPDATE momo_desktop_devices SET revoked_at = now()
        WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL`, [organizationId, targetId]);
      await client.query(`SELECT b.id FROM momo_model_bearers b JOIN momo_desktop_devices d ON d.id = b.device_id
        WHERE d.organization_id = $1 AND d.user_id = $2 AND b.revoked_at IS NULL ORDER BY b.id FOR UPDATE OF b`, [organizationId, targetId]);
      await client.query(`UPDATE momo_model_bearers SET revoked_at = now()
        WHERE organization_id = $1 AND revoked_at IS NULL
          AND device_id IN (SELECT id FROM momo_desktop_devices WHERE organization_id = $1 AND user_id = $2)`, [organizationId, targetId]);
      credentials = await markNativeCredentialsRevoking(client, organizationId, { kind: "member", userId: targetId });
    }
    if (nextRole === null || (nextRole === "member" && previous !== "member")) {
      await client.query(`SELECT g.id FROM momo_gateway_operations g JOIN momo_billing_accounts a ON a.id = g.account_id
        WHERE a.organization_id = $1 AND g.creator_user_id = $2 AND g.kind = 'create_key' AND g.status <> 'failed' AND g.revoked_at IS NULL
        ORDER BY g.id FOR UPDATE OF g`, [organizationId, targetId]);
      await client.query(`UPDATE momo_gateway_operations g SET revocation_requested_at = COALESCE(g.revocation_requested_at, now()), next_attempt_at = now()
        FROM momo_billing_accounts a WHERE a.organization_id = $1 AND g.account_id = a.id AND g.creator_user_id = $2
        AND g.kind = 'create_key' AND g.status <> 'failed' AND g.revoked_at IS NULL`, [organizationId, targetId]);
    }
    await enqueueNativeRevocations(client, credentials);
    await recordAudit(client, organizationId, actorId, nextRole === null ? "member.removed" : "member.role_changed", targetId);
  });
}
