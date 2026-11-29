import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { lockOrganization, organizationFor, recordAudit, type DatabaseClient } from "../authorization.ts";
import type { PlatformConfig } from "../config.ts";
import { transaction } from "../database.ts";
import { PlatformError } from "../errors.ts";
import { lockOrganizationMembers } from "../workspace-locks.ts";
import type { VerifiedOidcIdentity } from "./client.ts";
import type { OidcProvider } from "./config.ts";
import type { OidcAttempt } from "./flow.ts";

export type OidcRepositoryConfig = Pick<PlatformConfig, "authSecret" | "oidc">;

export interface OtpProof {
  userId: string;
  sessionId: string;
  createdAt: Date;
}

export interface OidcProviderStatus {
  provider: { id: string; label: string; issuer: string; enabled: boolean; needsApproval: boolean } | null;
}

interface ApprovalRow {
  provider_id: string;
  organization_id: string;
  issuer: string;
  digest: string;
  epoch: number;
  enabled: boolean;
}

interface LinkRow {
  id: string;
  provider_id: string;
  issuer: string;
  subject: string;
  epoch: number;
}

export const oidcDenied = () => new PlatformError(403, "oidc_denied", "企业登录未获授权。");
const approvalChanged = () => new PlatformError(409, "oidc_approval_changed", "企业登录配置已变更，请重新确认。");
const approvalConflict = () => new PlatformError(409, "oidc_provider_conflict", "企业登录配置与现有审批冲突。");

export function oidcProviderDigest(config: OidcRepositoryConfig, provider: OidcProvider): string {
  const secretDigest = createHmac("sha256", config.authSecret).update("momo-oidc-client-v1\0").update(provider.clientSecret).digest("hex");
  return createHash("sha256").update(JSON.stringify([
    provider.id, provider.organizationId, provider.issuer, provider.clientId, provider.signingAlg,
    [...provider.endpointOrigins].sort(), config.oidc?.consoleOrigin, secretDigest,
  ])).digest("hex");
}

function configuredProvider(config: OidcRepositoryConfig, organizationId: string) {
  const provider = config.oidc?.providers.get(organizationId);
  return provider?.organizationId === organizationId ? { provider, digest: oidcProviderDigest(config, provider) } : null;
}

type ConfiguredProvider = NonNullable<ReturnType<typeof configuredProvider>>;

function matches(configured: ConfiguredProvider, row: ApprovalRow | undefined) {
  const { provider, digest } = configured;
  return row?.provider_id === provider.id && row.organization_id === provider.organizationId && row.issuer === provider.issuer && row.digest === digest;
}

async function readApproval(db: DatabaseClient, providerId: string) {
  return (await db.query<ApprovalRow>("SELECT * FROM momo_oidc_approvals WHERE provider_id = $1", [providerId])).rows[0];
}

async function effectiveApproval(db: DatabaseClient, configured: ConfiguredProvider) {
  const row = await readApproval(db, configured.provider.id);
  return row?.enabled && matches(configured, row) ? { ...configured, epoch: row.epoch } : null;
}

export async function effectiveProvider(db: DatabaseClient, config: OidcRepositoryConfig, organizationId: string) {
  const configured = configuredProvider(config, organizationId);
  return configured ? effectiveApproval(db, configured) : null;
}

async function providerStatus(db: DatabaseClient, configured: ConfiguredProvider | null): Promise<OidcProviderStatus> {
  if (!configured) return { provider: null };
  const { id, label, issuer } = configured.provider;
  const row = await readApproval(db, id);
  const current = matches(configured, row);
  return { provider: { id, label, issuer, enabled: current && row?.enabled === true, needsApproval: !current } };
}

export function readOidcProviderStatus(db: DatabaseClient, config: OidcRepositoryConfig, organizationId: string): Promise<OidcProviderStatus> {
  return providerStatus(db, configuredProvider(config, organizationId));
}

async function revokeProviderAccess(db: PoolClient, providerId: string) {
  await db.query(`DELETE FROM "session" s USING momo_oidc_links l WHERE s."oidcLinkId" = l.id AND l.provider_id = $1`, [providerId]);
  await db.query("DELETE FROM momo_oidc_flows WHERE provider_id = $1", [providerId]);
}

export async function changeOidcApproval(pool: Pool, input: {
  organizationId: string;
  ownerId: string;
  enabled: boolean;
  expectedDigest?: string;
}, config: OidcRepositoryConfig): Promise<OidcProviderStatus> {
  const { organizationId, ownerId, enabled, expectedDigest } = input;
  const configured = configuredProvider(config, organizationId);
  return transaction(pool, async db => {
    await lockOrganization(db, organizationId);
    await lockOrganizationMembers(db, organizationId, [ownerId]);
    if ((await organizationFor(db, ownerId, organizationId)).role !== "owner") {
      throw new PlatformError(403, "owner_required", "此操作需要组织所有者权限。");
    }
    const active = (await db.query<ApprovalRow>("SELECT * FROM momo_oidc_approvals WHERE organization_id = $1 AND enabled FOR UPDATE", [organizationId])).rows[0];
    if (!enabled) {
      if (active) {
        await db.query("UPDATE momo_oidc_approvals SET enabled = false, epoch = epoch + 1, updated_by = $2, updated_at = clock_timestamp() WHERE provider_id = $1", [active.provider_id, ownerId]);
        await revokeProviderAccess(db, active.provider_id);
        await recordAudit(db, organizationId, ownerId, "oidc.provider_disabled", active.provider_id);
      }
      return providerStatus(db, configured);
    }
    if (!configured || expectedDigest !== configured.digest) throw approvalChanged();
    const { provider, digest } = configured;
    if (active && active.provider_id !== provider.id) throw approvalConflict();
    const previous = await readApproval(db, provider.id);
    if (previous && (previous.organization_id !== organizationId || previous.issuer !== provider.issuer)) throw approvalConflict();
    if (previous?.enabled && previous.digest === digest) return providerStatus(db, configured);
    if (previous) {
      await db.query("UPDATE momo_oidc_approvals SET enabled = true, digest = $2, epoch = epoch + 1, updated_by = $3, updated_at = clock_timestamp() WHERE provider_id = $1", [provider.id, digest, ownerId]);
      await revokeProviderAccess(db, provider.id);
    } else {
      const inserted = await db.query(`INSERT INTO momo_oidc_approvals (provider_id, organization_id, issuer, digest, epoch, enabled, updated_by)
        VALUES ($1, $2, $3, $4, 1, true, $5) ON CONFLICT (provider_id) DO NOTHING`, [provider.id, organizationId, provider.issuer, digest, ownerId]);
      if (!inserted.rowCount) throw approvalConflict();
    }
    await recordAudit(db, organizationId, ownerId, "oidc.provider_enabled", provider.id);
    return providerStatus(db, configured);
  });
}

export async function readFreshOtp(db: PoolClient, proof: OtpProof) {
  const user = await db.query('SELECT id FROM "user" WHERE id = $1 AND "emailVerified" FOR KEY SHARE', [proof.userId]);
  if (!user.rowCount) return null;
  const live = await db.query<{ email: string }>(`SELECT u.email FROM "session" s JOIN "user" u ON u.id = s."userId"
    WHERE s.id = $1 AND s."userId" = $2 AND u."emailVerified" AND s."oidcLinkId" IS NULL
    AND date_trunc('milliseconds', s."createdAt") = $3 AND s."createdAt" <= clock_timestamp()
    AND s."createdAt" >= clock_timestamp() - interval '300 seconds' AND s."expiresAt" > clock_timestamp() FOR SHARE OF s`,
  [proof.sessionId, proof.userId, proof.createdAt]);
  return live.rows[0] ?? null;
}

const normalizedEmail = (email: string) => email.trim().toLowerCase();

async function findLoginLink(db: PoolClient, provider: OidcProvider, epoch: number, subject: string, openedAt: string) {
  return (await db.query<{ id: string; user_id: string }>(`SELECT l.id, l.user_id FROM momo_oidc_links l
    JOIN momo_memberships m ON m.organization_id = l.organization_id AND m.user_id = l.user_id
    JOIN "user" u ON u.id = m.user_id AND u."emailVerified"
    WHERE l.provider_id = $1 AND l.organization_id = $2 AND l.issuer = $3 AND l.subject = $4 AND l.epoch = $5 AND l.linked_at <= $6::timestamptz`,
  [provider.id, provider.organizationId, provider.issuer, subject, epoch, openedAt])).rows[0];
}

async function linkIdentity(db: PoolClient, provider: OidcProvider, epoch: number, attempt: Pick<OidcAttempt, "membershipVersion" | "openedAt">, claims: VerifiedOidcIdentity, proof: OtpProof) {
  const { userId } = proof;
  const member = await db.query(`SELECT 1 FROM momo_memberships WHERE organization_id = $1 AND user_id = $2
    AND authorization_version = $3 AND oidc_unlinked_at < $4::timestamptz`, [provider.organizationId, userId, attempt.membershipVersion, attempt.openedAt]);
  if (!member.rowCount || !claims.emailVerified || !claims.email) throw oidcDenied();
  const existing = (await db.query<LinkRow>("SELECT id, provider_id, issuer, subject, epoch FROM momo_oidc_links WHERE organization_id = $1 AND user_id = $2 FOR UPDATE", [provider.organizationId, userId])).rows[0];
  const account = await readFreshOtp(db, proof);
  if (!account || normalizedEmail(claims.email) !== normalizedEmail(account.email)) throw oidcDenied();
  if (existing) {
    if (existing.provider_id !== provider.id || existing.issuer !== provider.issuer || existing.subject !== claims.subject) throw oidcDenied();
    if (existing.epoch === epoch) return existing.id;
    await db.query('DELETE FROM "session" WHERE "oidcLinkId" = $1', [existing.id]);
    await db.query("UPDATE momo_oidc_links SET epoch = $2, linked_at = clock_timestamp() WHERE id = $1", [existing.id, epoch]);
    await recordAudit(db, provider.organizationId, userId, "oidc.identity_linked", existing.id);
    return existing.id;
  }
  await db.query(`INSERT INTO momo_oidc_identities (issuer, subject, user_id) VALUES ($1, $2, $3)
    ON CONFLICT (issuer, subject) DO NOTHING`, [provider.issuer, claims.subject, userId]);
  const owns = await db.query("SELECT 1 FROM momo_oidc_identities WHERE issuer = $1 AND subject = $2 AND user_id = $3", [provider.issuer, claims.subject, userId]);
  if (!owns.rowCount) throw oidcDenied();
  const linkId = randomUUID();
  await db.query(`INSERT INTO momo_oidc_links (id, provider_id, organization_id, issuer, subject, user_id, epoch, linked_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())`, [linkId, provider.id, provider.organizationId, provider.issuer, claims.subject, userId, epoch]);
  await recordAudit(db, provider.organizationId, userId, "oidc.identity_linked", linkId);
  return linkId;
}

export async function finishOidcIdentity(pool: Pool, input: {
  attempt: OidcAttempt;
  claims: VerifiedOidcIdentity;
  currentOtp: OtpProof | null;
}, config: OidcRepositoryConfig) {
  const { attempt, currentOtp } = input;
  const claims = { ...input.claims };
  const { organizationId, providerId, intent, epoch, digest, openedAt, membershipVersion, otp } = attempt;
  const configured = configuredProvider(config, organizationId);
  if (!configured || configured.provider.id !== providerId || configured.provider.issuer !== claims.issuer || !/^[\x20-\x7e]{1,255}$/u.test(claims.subject)) throw oidcDenied();
  const proof = currentOtp && { ...currentOtp, createdAt: new Date(currentOtp.createdAt) };
  if (intent === "login" ? proof !== null :
    intent !== "link" || !proof || otp?.sessionId !== proof.sessionId || otp.userId !== proof.userId || otp.createdAt.getTime() !== proof.createdAt.getTime()) throw oidcDenied();
  return transaction(pool, async db => {
    await lockOrganization(db, organizationId);
    if (proof) await lockOrganizationMembers(db, organizationId, [proof.userId]);
    const active = await effectiveApproval(db, configured);
    if (!active || active.epoch !== epoch || active.digest !== digest) throw oidcDenied();
    const scope = { organizationId, providerId, epoch: active.epoch };
    if (!proof) {
      const link = await findLoginLink(db, active.provider, active.epoch, claims.subject, openedAt);
      if (!link) throw oidcDenied();
      return { ...scope, userId: link.user_id, linkId: link.id };
    }
    const linkId = await linkIdentity(db, active.provider, active.epoch, { membershipVersion, openedAt }, claims, proof);
    return { ...scope, userId: proof.userId, linkId };
  });
}

export async function unlinkOidcIdentity(pool: Pool, organizationId: string, userId: string): Promise<void> {
  await transaction(pool, async db => {
    await lockOrganization(db, organizationId);
    await lockOrganizationMembers(db, organizationId, [userId]);
    const link = (await db.query<{ id: string }>("DELETE FROM momo_oidc_links WHERE organization_id = $1 AND user_id = $2 RETURNING id", [organizationId, userId])).rows[0];
    await db.query("UPDATE momo_memberships SET oidc_unlinked_at = clock_timestamp() WHERE organization_id = $1 AND user_id = $2", [organizationId, userId]);
    await db.query("DELETE FROM momo_oidc_flows WHERE organization_id = $1 AND otp_user_id = $2 AND intent = 'link'", [organizationId, userId]);
    if (link) await recordAudit(db, organizationId, userId, "oidc.link_removed", link.id);
  });
}
