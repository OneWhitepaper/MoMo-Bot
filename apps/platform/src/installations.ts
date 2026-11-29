import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { InstallationSummary } from "@momo/platform-contracts";
import { recordAudit } from "./authorization.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";

interface InstallationRow {
  id: string;
  name: string;
  platform: "darwin" | "windows" | "linux";
  app_version: string | null;
  last_seen_at: Date | null;
  created_at: Date;
  revoked_at: Date | null;
  credential_expires_at: Date;
  credential_rotated_at: Date | null;
}

export const INSTALLATION_TOKEN = /^omb_install_[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const credential = () => `omb_install_${randomBytes(16).toString("base64url")}.${randomBytes(32).toString("base64url")}`;
const summary = (row: InstallationRow): InstallationSummary => ({ id: row.id, name: row.name, platform: row.platform, appVersion: row.app_version, lastSeenAt: row.last_seen_at?.toISOString() ?? null, createdAt: row.created_at.toISOString(), revokedAt: row.revoked_at?.toISOString() ?? null });
const fields = "id, name, platform, app_version, last_seen_at, created_at, revoked_at, credential_expires_at, credential_rotated_at";

export async function listInstallations(pool: Pool, userId: string): Promise<InstallationSummary[]> {
  const result = await pool.query<InstallationRow>(`(SELECT ${fields} FROM momo_installations WHERE owner_user_id = $1 AND revoked_at IS NULL) UNION ALL (SELECT ${fields} FROM momo_installations WHERE owner_user_id = $1 AND revoked_at IS NOT NULL ORDER BY created_at DESC, id LIMIT 100) ORDER BY revoked_at DESC NULLS FIRST, created_at DESC, id`, [userId]);
  return result.rows.map(summary);
}

export async function registerInstallation(pool: Pool, userId: string, input: { clientInstanceId: string; name: string; platform: "darwin" | "windows" | "linux"; appVersion?: string }) {
  return transaction(pool, async client => {
    await client.query('SELECT id FROM "user" WHERE id = $1 FOR UPDATE', [userId]);
    const existing = await client.query("SELECT id FROM momo_installations WHERE owner_user_id = $1 AND client_instance_id = $2 AND revoked_at IS NULL", [userId, input.clientInstanceId]);
    if (existing.rowCount) throw new PlatformError(409, "installation_exists", "此设备已登记，请使用已有凭据或先撤销该设备。");
    const count = await client.query<{ count: string }>("SELECT count(*) FROM momo_installations WHERE owner_user_id = $1 AND revoked_at IS NULL", [userId]);
    if (Number(count.rows[0].count) >= 100) throw new PlatformError(409, "installation_limit", "每个账号最多关联 100 台设备。");
    const token = credential();
    const result = await client.query<InstallationRow>(`INSERT INTO momo_installations(id, owner_user_id, client_instance_id, name, platform, app_version, credential_hash, credential_expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '90 days') RETURNING ${fields}`, [randomUUID(), userId, input.clientInstanceId, input.name, input.platform, input.appVersion ?? null, digest(token)]);
    await recordAudit(client, null, userId, "installation.registered", result.rows[0].id);
    return { installation: summary(result.rows[0]), credential: token, credentialExpiresAt: result.rows[0].credential_expires_at.toISOString() };
  });
}

export async function rotateInstallation(pool: Pool, userId: string, installationId: string) {
  return transaction(pool, async client => {
    const previous = await client.query<InstallationRow>(`SELECT ${fields} FROM momo_installations WHERE id = $1 AND owner_user_id = $2 AND revoked_at IS NULL FOR UPDATE`, [installationId, userId]);
    const installation = previous.rows[0];
    if (!installation) throw new PlatformError(404, "installation_not_found", "设备不存在或已撤销。");
    if (installation.credential_rotated_at && installation.credential_rotated_at.getTime() > Date.now() - 60_000) throw new PlatformError(429, "credential_rotation_rate_limit", "设备凭据刚完成轮换，请稍后再试。");
    const token = credential();
    const result = await client.query<{ credential_expires_at: Date }>("UPDATE momo_installations SET credential_hash = $2, credential_expires_at = now() + interval '90 days', credential_rotated_at = now() WHERE id = $1 RETURNING credential_expires_at", [installationId, digest(token)]);
    await recordAudit(client, null, userId, "installation.credential_rotated", installationId);
    return { credential: token, credentialExpiresAt: result.rows[0].credential_expires_at.toISOString() };
  });
}

export async function revokeInstallation(pool: Pool, userId: string, installationId: string): Promise<void> {
  await transaction(pool, async client => {
    const result = await client.query("UPDATE momo_installations SET revoked_at = now() WHERE id = $1 AND owner_user_id = $2 AND revoked_at IS NULL RETURNING id", [installationId, userId]);
    if (!result.rowCount) throw new PlatformError(404, "installation_not_found", "设备不存在或已撤销。");
    await recordAudit(client, null, userId, "installation.revoked", installationId);
  });
}

export async function readInstallation(pool: Pool, token: string) {
  if (!INSTALLATION_TOKEN.test(token)) throw new PlatformError(401, "invalid_installation_credential", "设备凭据无效。");
  const result = await pool.query<InstallationRow>(`UPDATE momo_installations SET last_seen_at = now() WHERE credential_hash = $1 AND revoked_at IS NULL AND credential_expires_at > now() RETURNING ${fields}`, [digest(token)]);
  if (!result.rowCount) throw new PlatformError(401, "invalid_installation_credential", "设备凭据已失效。");
  return { installation: summary(result.rows[0]), credentialExpiresAt: result.rows[0].credential_expires_at.toISOString() };
}
