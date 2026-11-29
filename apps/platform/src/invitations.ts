import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { InvitationStatus, InvitationSummary, OrganizationSummary } from "@momo/platform-contracts";
import { transaction } from "./database.ts";
import { lockOrganization, organizationFor, recordAudit } from "./authorization.ts";
import { PlatformError } from "./errors.ts";
import type { SendMail } from "./mail.ts";
import { invalidateOrganizationCloudHomes } from "./cloud-home-machines.ts";

interface InvitationRow {
  id: string;
  organization_id: string;
  email: string;
  role: "admin" | "member";
  status: InvitationStatus;
  expires_at: Date;
  created_at: Date;
}

const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const summary = (row: InvitationRow): InvitationSummary => ({ id: row.id, email: row.email, role: row.role, status: row.status === "pending" && row.expires_at.getTime() <= Date.now() ? "expired" : row.status, expiresAt: row.expires_at.toISOString(), createdAt: row.created_at.toISOString() });

export async function listInvitations(pool: Pool, userId: string, organizationId: string): Promise<InvitationSummary[]> {
  await organizationFor(pool, userId, organizationId, true);
  const result = await pool.query<InvitationRow>("SELECT id, organization_id, email, role, status, expires_at, created_at FROM momo_invitations WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 100", [organizationId]);
  return result.rows.map(summary);
}

export async function createInvitation(pool: Pool, userId: string, organizationId: string, input: { email: string; role: "admin" | "member" }, origin: string, sendMail: SendMail): Promise<InvitationSummary> {
  const token = randomBytes(32).toString("base64url");
  const email = input.email.trim().toLowerCase();
  const created = await transaction(pool, async client => {
    await client.query('SELECT id FROM "user" WHERE id = $1 FOR NO KEY UPDATE', [userId]);
    await lockOrganization(client, organizationId);
    const organization = await organizationFor(client, userId, organizationId, true);
    const member = await client.query('SELECT 1 FROM momo_memberships m JOIN "user" u ON u.id = m.user_id WHERE m.organization_id = $1 AND lower(u.email) = $2', [organizationId, email]);
    if (member.rowCount) throw new PlatformError(409, "already_member", "该账号已经是组织成员。");
    await client.query("UPDATE momo_invitations SET status = 'expired' WHERE organization_id = $1 AND status = 'pending' AND expires_at <= now()", [organizationId]);
    const pending = await client.query("SELECT id FROM momo_invitations WHERE organization_id = $1 AND email = $2 AND status = 'pending'", [organizationId, email]);
    if (pending.rowCount) throw new PlatformError(409, "invitation_pending", "该邮箱已有待接受的邀请。");
    const recent = await client.query<{ count: string }>("SELECT count(*) FROM momo_invitations WHERE invited_by = $1 AND created_at > now() - interval '1 hour'", [userId]);
    if (Number(recent.rows[0].count) >= 30) throw new PlatformError(429, "invitation_rate_limit", "邀请发送过于频繁，请稍后再试。");
    const result = await client.query<InvitationRow>("INSERT INTO momo_invitations(id, organization_id, email, role, token_hash, status, invited_by, expires_at) VALUES ($1, $2, $3, $4, $5, 'pending', $6, now() + interval '7 days') RETURNING id, organization_id, email, role, status, expires_at, created_at", [randomUUID(), organizationId, email, input.role, digest(token), userId]);
    await recordAudit(client, organizationId, userId, "invitation.created", result.rows[0].id);
    return { invitation: result.rows[0], organization };
  });
  const url = new URL("/invitations/accept", origin);
  url.searchParams.set("token", token);
  try {
    await sendMail({ to: email, subject: "MoMo bot 组织邀请", text: `你被邀请加入 ${created.organization.name}。请使用此邮箱登录 MoMo bot 后接受邀请：\n${url.href}\n邀请 7 天内有效。` });
  } catch {
    await pool.query("UPDATE momo_invitations SET status = 'revoked' WHERE id = $1 AND status = 'pending'", [created.invitation.id]);
    throw new PlatformError(503, "invitation_delivery_failed", "邀请邮件未能送达，请稍后重新邀请。");
  }
  return summary(created.invitation);
}

export async function revokeInvitation(pool: Pool, userId: string, organizationId: string, invitationId: string): Promise<void> {
  await transaction(pool, async client => {
    await lockOrganization(client, organizationId);
    await organizationFor(client, userId, organizationId, true);
    const result = await client.query("UPDATE momo_invitations SET status = 'revoked' WHERE id = $1 AND organization_id = $2 AND status = 'pending' RETURNING id", [invitationId, organizationId]);
    if (!result.rowCount) throw new PlatformError(404, "invitation_not_found", "邀请不存在或已处理。");
    await recordAudit(client, organizationId, userId, "invitation.revoked", invitationId);
  });
}

export async function acceptInvitation(pool: Pool, userId: string, email: string, token: string): Promise<OrganizationSummary> {
  return transaction(pool, async client => {
    const initial = await client.query<{ organization_id: string }>("SELECT organization_id FROM momo_invitations WHERE token_hash = $1", [digest(token)]);
    if (!initial.rowCount) throw new PlatformError(404, "invitation_not_found", "邀请无效或已失效。");
    const organizationId = initial.rows[0].organization_id;
    await lockOrganization(client, organizationId);
    const result = await client.query<InvitationRow>("SELECT id, organization_id, email, role, status, expires_at, created_at FROM momo_invitations WHERE token_hash = $1 FOR UPDATE", [digest(token)]);
    const invitation = result.rows[0];
    if (!invitation || invitation.status !== "pending" || invitation.expires_at.getTime() <= Date.now()) throw new PlatformError(409, "invitation_unavailable", "邀请已处理或已过期。");
    if (invitation.email !== email.trim().toLowerCase()) throw new PlatformError(403, "invitation_identity_mismatch", "请使用收到邀请的邮箱登录。");
    const membership = await client.query("INSERT INTO momo_memberships(organization_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [organizationId, userId, invitation.role]);
    if (membership.rowCount) await invalidateOrganizationCloudHomes(client, organizationId, { actorId: userId });
    await client.query("UPDATE momo_invitations SET status = 'accepted', accepted_at = now(), accepted_by = $2 WHERE id = $1", [invitation.id, userId]);
    await recordAudit(client, organizationId, userId, "invitation.accepted", invitation.id);
    return organizationFor(client, userId, organizationId);
  });
}
