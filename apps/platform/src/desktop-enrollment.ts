import { createHmac, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { DesktopDevice, DesktopDisplayPlatform, DesktopEnrollment, DesktopEnrollmentReview, DesktopPlatform, DesktopSessionReply, DesktopTokenReply, OrganizationDesktop } from "@momo/platform-contracts";
import { lockOrganization, organizationFor, recordAudit } from "./authorization.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { hashRuntimeToken } from "./model-access.ts";
import { openRuntimeSecret, sealRuntimeSecret } from "./runtime-secrets.ts";

export const userCodePattern = /^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/;
export const deviceCodePattern = /^[A-Za-z0-9_-]{43}$/;
export const desktopTokenPattern = /^omd_[A-Za-z0-9_-]{43}$/;
const initialInterval = 5;
const enrollmentSeconds = 600;
const deliverySeconds = 120;
const deviceDays = 30;
const bearerSeconds = 3600;
const startLock = 1949031023;
export const isDesktopOrganizationName = (name: string) => name.length > 0 && name.length <= 100
  && Array.from(name, character => character.charCodeAt(0)).every(code => code >= 32 && code !== 127);

interface EnrollmentRow {
  id: string;
  device_name: string;
  platform: DesktopPlatform;
  state: "pending" | "approved" | "denied" | "issued" | "closed";
  expires_at: Date;
  poll_after: Date | null;
  poll_interval: number;
  user_id: string | null;
  organization_id: string | null;
  authorization_version: number | null;
  device_id: string | null;
  delivery_until: Date | null;
  sealed_delivery: string | null;
}

interface DeviceRow {
  id: string;
  organization_id: string;
  organization_name: string;
  user_id: string;
  email: string;
  credential_expires_at: Date;
  revoked_at: Date | null;
  authorization_version: number;
  name: string;
  platform: DesktopPlatform;
  last_seen_at: Date | null;
}

type PollError = "authorization_pending" | "slow_down" | "access_denied" | "expired_token";
type PollResult = DesktopTokenReply | { error: PollError; interval?: number };
type DesktopReport = { platform: DesktopPlatform; appVersion?: string; policyVersion?: number };

const secondsAfter = (date: Date, seconds: number) => new Date(date.getTime() + seconds * 1000);
const databaseNow = async (client: PoolClient) => (await client.query<{ time: Date }>("SELECT clock_timestamp() AS time")).rows[0].time;
const secretHash = (key: Buffer, purpose: string, value: string) => createHmac("sha256", key).update(`${purpose}\0${value}`).digest("hex");
const userCodeHash = (key: Buffer, code: string) => secretHash(key, "desktop-enrollment-user-code", code);
const displayPlatform = (platform: DesktopPlatform): DesktopDisplayPlatform => platform === "win32" ? "windows" : platform;
const invalidDevice = () => new PlatformError(401, "invalid_desktop_token", "设备访问已过期或撤销，请重新连接组织。");
const unavailableEnrollment = () => new PlatformError(410, "enrollment_unavailable", "此连接请求已过期或处理完毕。请在桌面端发起新请求。");
const unsupportedOrganizationName = () => new PlatformError(409, "desktop_organization_name_unsupported", "此组织的名称与桌面端不兼容。请选择其他组织，或请组织管理员更新名称。");

function generateUserCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const half = () => Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join("");
  return `${half()}-${half()}`;
}

function desktopDevice(row: DeviceRow): DesktopDevice {
  return { id: row.id, organizationId: row.organization_id, email: row.email, expiresAt: row.credential_expires_at.getTime(), revokedAt: row.revoked_at?.getTime() ?? null };
}

export async function startDesktopEnrollment(pool: Pool, runtimeKey: Buffer, origin: string, source: string, input: { deviceName: string; platform: DesktopPlatform }): Promise<DesktopEnrollment> {
  return transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [startLock]);
    const sourceHash = secretHash(runtimeKey, "desktop-enrollment-source", source);
    const now = await databaseNow(client);
    const recent = await client.query<{ count: number }>(`SELECT count(*)::integer AS count FROM momo_desktop_enrollments
      WHERE source_hash = $1 AND created_at > $2`, [sourceHash, secondsAfter(now, -60)]);
    const active = await client.query<{ count: number }>(`SELECT count(*)::integer AS count FROM momo_desktop_enrollments
      WHERE source_hash = $1 AND state IN ('pending', 'approved') AND expires_at > $2`, [sourceHash, now]);
    const total = await client.query<{ count: number }>(`SELECT count(*)::integer AS count FROM momo_desktop_enrollments
      WHERE (state IN ('pending', 'approved') AND expires_at > $1) OR (state = 'issued' AND delivery_until > $1)`, [now]);
    if (recent.rows[0].count >= 5 || active.rows[0].count >= 10 || total.rows[0].count >= 10_000) {
      throw new PlatformError(429, "enrollment_limit", "连接请求过多，请稍后再试。");
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const userCode = generateUserCode();
      const deviceCode = randomBytes(32).toString("base64url");
      const written = await client.query(`INSERT INTO momo_desktop_enrollments
        (id, user_code_hash, device_code_hash, source_hash, platform, device_name, created_at, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
      [randomUUID(), userCodeHash(runtimeKey, userCode), hashRuntimeToken(deviceCode), sourceHash, input.platform, input.deviceName, now, secondsAfter(now, enrollmentSeconds)]);
      if (written.rowCount) return { userCode, deviceCode, verificationUriComplete: `${origin}/enroll?code=${userCode}`, expiresIn: enrollmentSeconds, interval: initialInterval };
    }
    throw new PlatformError(503, "enrollment_unavailable", "暂时无法发起连接，请重试。");
  });
}

async function lockedEnrollment(client: PoolClient, lookup: "user_code_hash" | "device_code_hash", hash: string) {
  return (await client.query<EnrollmentRow>(`SELECT * FROM momo_desktop_enrollments WHERE ${lookup} = $1 FOR UPDATE`, [hash])).rows[0];
}

async function membershipVersion(client: PoolClient, organizationId: string, userId: string): Promise<number | undefined> {
  const member = await client.query<{ authorization_version: number }>(`SELECT authorization_version FROM momo_memberships
    WHERE organization_id = $1 AND user_id = $2 FOR UPDATE`, [organizationId, userId]);
  return member.rows[0]?.authorization_version;
}

export async function reviewDesktopEnrollment(pool: Pool, runtimeKey: Buffer, code: string, userId: string): Promise<DesktopEnrollmentReview> {
  const enrollment = (await pool.query<Pick<EnrollmentRow, "device_name" | "platform">>(`SELECT device_name, platform FROM momo_desktop_enrollments
    WHERE user_code_hash = $1 AND state = 'pending' AND expires_at > clock_timestamp()`, [userCodeHash(runtimeKey, code)])).rows[0];
  if (!enrollment) throw unavailableEnrollment();
  const organizations = await pool.query<{ id: string; name: string }>(`SELECT o.id, o.name FROM momo_organizations o
    JOIN momo_memberships m ON m.organization_id = o.id WHERE m.user_id = $1 ORDER BY o.name, o.id`, [userId]);
  return { device: { name: enrollment.device_name, platform: displayPlatform(enrollment.platform) }, organizations: organizations.rows };
}

export async function decideDesktopEnrollment(pool: Pool, runtimeKey: Buffer, code: string, userId: string, organizationId?: string): Promise<void> {
  await transaction(pool, async client => {
    const row = await lockedEnrollment(client, "user_code_hash", userCodeHash(runtimeKey, code));
    if (!row || row.expires_at <= await databaseNow(client)) throw unavailableEnrollment();
    const decision = organizationId ? "approved" : "denied";
    const repeats = row.state === decision && row.user_id === userId && row.organization_id === (organizationId ?? null);
    if (row.state !== "pending" && !repeats) throw unavailableEnrollment();
    let version: number | undefined;
    if (organizationId) {
      await lockOrganization(client, organizationId);
      const organization = await organizationFor(client, userId, organizationId);
      if (!isDesktopOrganizationName(organization.name)) throw unsupportedOrganizationName();
      version = await membershipVersion(client, organizationId, userId);
      if (version === undefined) throw new PlatformError(404, "organization_not_found", "组织不存在或你没有访问权限。");
    }
    if (repeats) {
      if ((version ?? null) !== row.authorization_version) throw unavailableEnrollment();
      return;
    }
    const result = await client.query(`UPDATE momo_desktop_enrollments SET state = $2, user_id = $3, organization_id = $4, authorization_version = $5
      WHERE id = $1 AND expires_at > clock_timestamp()`, [row.id, decision, userId, organizationId ?? null, version ?? null]);
    if (!result.rowCount) throw unavailableEnrollment();
    await recordAudit(client, organizationId ?? null, userId, `desktop_enrollment.${decision}`, row.id);
  });
}

function deliveryContext(enrollmentId: string, deviceId: string, deliveryUntil: Date) {
  return { version: 1 as const, purpose: "desktop_enrollment_delivery", subjectId: deviceId, keyId: deviceId, operationId: enrollmentId, expiresAt: Math.floor(deliveryUntil.getTime() / 1000) };
}

async function closeDelivery(client: PoolClient, enrollmentId: string) {
  await client.query("UPDATE momo_desktop_enrollments SET state = 'closed', sealed_delivery = NULL, delivery_until = NULL WHERE id = $1", [enrollmentId]);
}

const deviceProjection = `SELECT d.*, u.email, o.name AS organization_name
  FROM momo_desktop_devices d JOIN "user" u ON u.id = d.user_id JOIN momo_organizations o ON o.id = d.organization_id`;

async function deviceForUpdate(client: PoolClient, id: string, organizationId: string): Promise<DeviceRow | undefined> {
  return (await client.query<DeviceRow>(`${deviceProjection} WHERE d.id = $1 AND d.organization_id = $2 FOR UPDATE OF d`, [id, organizationId])).rows[0];
}

async function revokeDevice(client: PoolClient, device: Pick<DeviceRow, "id" | "organization_id" | "revoked_at">, actorId: string, now: Date): Promise<void> {
  await client.query("UPDATE momo_desktop_devices SET revoked_at = COALESCE(revoked_at, $2) WHERE id = $1", [device.id, now]);
  await client.query("UPDATE momo_model_bearers SET revoked_at = $2 WHERE device_id = $1 AND revoked_at IS NULL", [device.id, now]);
  await client.query(`WITH revoking AS (
    UPDATE momo_runtime_credentials SET status = 'revoking', updated_at = $2
      WHERE device_id = $1 AND status IN ('pending', 'delivered', 'ready') RETURNING id
  ) INSERT INTO momo_runtime_jobs (id, kind, credential_id, dedupe_key)
      SELECT gen_random_uuid(), 'revoke', id, 'revoke:' || id::text FROM revoking ON CONFLICT (dedupe_key) DO NOTHING`, [device.id, now]);
  if (!device.revoked_at) await recordAudit(client, device.organization_id, actorId, "desktop_device.revoked", device.id);
}

async function paceEnrollmentPoll(client: PoolClient, row: EnrollmentRow, now: Date): Promise<{ error: "slow_down"; interval: number } | null> {
  const early = row.poll_after !== null && row.poll_after > now;
  const interval = early ? Math.min(60, row.poll_interval + 5) : row.poll_interval;
  await client.query("UPDATE momo_desktop_enrollments SET poll_after = $2, poll_interval = $3 WHERE id = $1", [row.id, secondsAfter(now, interval), interval]);
  return early ? { error: "slow_down", interval } : null;
}

export async function pollDesktopEnrollment(pool: Pool, runtimeKey: Buffer, code: string): Promise<PollResult> {
  return transaction(pool, async client => {
    const row = await lockedEnrollment(client, "device_code_hash", hashRuntimeToken(code));
    if (!row || row.state === "closed") return { error: "expired_token" };
    const polledAt = await databaseNow(client);
    if (row.state !== "issued" && row.expires_at <= polledAt) return { error: "expired_token" };
    if (row.state === "denied") return { error: "access_denied" };
    if (row.state === "pending") return await paceEnrollmentPoll(client, row, polledAt) ?? { error: "authorization_pending" };
    if (!row.organization_id || !row.user_id) return { error: "access_denied" };
    await lockOrganization(client, row.organization_id);
    const version = await membershipVersion(client, row.organization_id, row.user_id);
    if (row.state === "issued" && row.device_id && row.delivery_until && row.sealed_delivery) {
      const device = await deviceForUpdate(client, row.device_id, row.organization_id);
      const now = await databaseNow(client);
      if (!device || device.revoked_at || version !== device.authorization_version || now >= row.delivery_until || now >= device.credential_expires_at || !isDesktopOrganizationName(device.organization_name)) {
        if (device) await revokeDevice(client, device, row.user_id, now);
        await closeDelivery(client, row.id);
        return { error: !device || now >= row.delivery_until ? "expired_token" : "access_denied" };
      }
      const throttled = await paceEnrollmentPoll(client, row, now);
      if (throttled) return throttled;
      const accessToken = openRuntimeSecret(runtimeKey, deliveryContext(row.id, device.id, row.delivery_until), row.sealed_delivery);
      const view = desktopDevice(device);
      return { accessToken, expiresAt: view.expiresAt, device: view };
    }
    const organization = (await client.query<{ name: string }>("SELECT name FROM momo_organizations WHERE id = $1", [row.organization_id])).rows[0];
    const now = await databaseNow(client);
    if (row.expires_at <= now) return { error: "expired_token" };
    if (version === undefined || version !== row.authorization_version || !organization || !isDesktopOrganizationName(organization.name)) {
      await closeDelivery(client, row.id);
      return { error: "access_denied" };
    }
    const throttled = await paceEnrollmentPoll(client, row, now);
    if (throttled) return throttled;
    const accessToken = `omd_${randomBytes(32).toString("base64url")}`;
    const deviceId = randomUUID();
    const expiresAt = secondsAfter(now, deviceDays * 86400);
    await client.query(`INSERT INTO momo_desktop_devices
      (id, organization_id, user_id, platform, name, credential_hash, credential_expires_at, authorization_version)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [deviceId, row.organization_id, row.user_id, row.platform, row.device_name, hashRuntimeToken(accessToken), expiresAt, version]);
    const deliveryUntil = secondsAfter(now, deliverySeconds);
    const sealed = sealRuntimeSecret(runtimeKey, deliveryContext(row.id, deviceId, deliveryUntil), accessToken);
    await client.query(`UPDATE momo_desktop_enrollments SET state = 'issued', device_id = $2, delivery_until = $3, sealed_delivery = $4 WHERE id = $1`, [row.id, deviceId, deliveryUntil, sealed]);
    await recordAudit(client, row.organization_id, row.user_id, "desktop_device.enrolled", deviceId);
    const device = (await client.query<DeviceRow>(`${deviceProjection} WHERE d.id = $1`, [deviceId])).rows[0];
    return { accessToken, expiresAt: expiresAt.getTime(), device: desktopDevice(device) };
  });
}

function bearerContext(id: string, deviceId: string, expiry: Date) {
  return { version: 1 as const, purpose: "desktop_gateway", subjectId: deviceId, keyId: id, operationId: id, expiresAt: Math.floor(expiry.getTime() / 1000) };
}

async function modelBearer(client: PoolClient, runtimeKey: Buffer, device: DeviceRow, now: Date): Promise<string> {
  const existing = await client.query<{ id: string; sealed_value: string; expires_at: Date }>(`SELECT id, sealed_value, expires_at
    FROM momo_model_bearers WHERE device_id = $1 AND purpose = 'desktop_gateway' AND revoked_at IS NULL AND expires_at >= $2
    ORDER BY expires_at DESC LIMIT 1`, [device.id, new Date(Math.min(secondsAfter(now, 120).getTime(), device.credential_expires_at.getTime()))]);
  const row = existing.rows[0];
  if (row) return openRuntimeSecret(runtimeKey, bearerContext(row.id, device.id, row.expires_at), row.sealed_value);
  const token = `omg_${randomBytes(32).toString("base64url")}`;
  const id = randomUUID();
  const expiry = new Date(Math.min(secondsAfter(now, bearerSeconds).getTime(), device.credential_expires_at.getTime()));
  const sealed = sealRuntimeSecret(runtimeKey, bearerContext(id, device.id, expiry), token);
  await client.query(`INSERT INTO momo_model_bearers (id, purpose, organization_id, device_id, token_hash, sealed_value, expires_at)
    VALUES ($1, 'desktop_gateway', $2, $3, $4, $5, $6)`, [id, device.organization_id, device.id, hashRuntimeToken(token), sealed, expiry]);
  return token;
}

export async function useDesktopDevice(pool: Pool, runtimeKey: Buffer, token: string, operation: { kind: "session" | "revoke" } | { kind: "renew" | "heartbeat"; report: DesktopReport }) {
  return transaction(pool, async client => {
    const identity = (await client.query<{ id: string; organization_id: string; user_id: string }>(
      "SELECT id, organization_id, user_id FROM momo_desktop_devices WHERE credential_hash = $1", [hashRuntimeToken(token)],
    )).rows[0];
    if (!identity) throw invalidDevice();
    const delivery = (await client.query<Pick<EnrollmentRow, "id" | "delivery_until">>(`SELECT id, delivery_until FROM momo_desktop_enrollments
      WHERE device_id = $1 AND state = 'issued' FOR UPDATE`, [identity.id])).rows[0];
    await lockOrganization(client, identity.organization_id);
    const version = await membershipVersion(client, identity.organization_id, identity.user_id);
    const device = await deviceForUpdate(client, identity.id, identity.organization_id);
    const now = await databaseNow(client);
    if (!device) throw invalidDevice();
    if (operation.kind === "revoke") {
      await revokeDevice(client, device, device.user_id, now);
      if (delivery) await closeDelivery(client, delivery.id);
      return { ok: true };
    }
    if (device.revoked_at || device.credential_expires_at <= now || device.authorization_version !== version || (delivery?.delivery_until && delivery.delivery_until <= now)) {
      throw invalidDevice();
    }
    if (operation.kind === "session") {
      if (!isDesktopOrganizationName(device.organization_name)) throw unsupportedOrganizationName();
      const modelAccessToken = await modelBearer(client, runtimeKey, device, now);
      await client.query("UPDATE momo_desktop_devices SET last_seen_at = $2 WHERE id = $1", [device.id, now]);
      if (delivery) await closeDelivery(client, delivery.id);
      return {
        desktopContractVersion: 1, device: desktopDevice(device), organization: { id: device.organization_id, name: device.organization_name },
        modelAccessToken, providers: [], cloudBackups: false,
      } satisfies DesktopSessionReply;
    }
    if (!("report" in operation) || operation.report.platform !== device.platform) throw new PlatformError(400, "invalid_desktop_platform", "设备平台与登记记录不符。");
    if (operation.kind === "renew" && !delivery) device.credential_expires_at = new Date(Math.max(device.credential_expires_at.getTime(), secondsAfter(now, deviceDays * 86400).getTime()));
    await client.query("UPDATE momo_desktop_devices SET last_seen_at = $2, credential_expires_at = $3 WHERE id = $1", [device.id, now, device.credential_expires_at]);
    return operation.kind === "renew" ? { expiresAt: device.credential_expires_at.getTime(), device: desktopDevice(device) } : { ok: true };
  });
}

export async function listOrganizationDesktops(pool: Pool, userId: string, organizationId: string): Promise<OrganizationDesktop[]> {
  await organizationFor(pool, userId, organizationId);
  const result = await pool.query<DeviceRow>(`SELECT d.*, u.email, o.name AS organization_name
    FROM momo_desktop_devices d JOIN "user" u ON u.id = d.user_id JOIN momo_organizations o ON o.id = d.organization_id
    JOIN momo_memberships m ON m.organization_id = d.organization_id AND m.user_id = $2
    WHERE d.organization_id = $1 AND d.user_id = $2
      AND NOT EXISTS (SELECT 1 FROM momo_desktop_enrollments e WHERE e.device_id = d.id AND e.state = 'issued')
    ORDER BY d.created_at DESC, d.id`, [organizationId, userId]);
  return result.rows.map(row => ({ ...desktopDevice(row), name: row.name, platform: displayPlatform(row.platform), lastSeenAt: row.last_seen_at?.getTime() ?? null, canRevoke: true }));
}

export async function revokeOrganizationDesktop(pool: Pool, userId: string, organizationId: string, id: string): Promise<void> {
  await transaction(pool, async client => {
    const delivery = (await client.query<{ id: string }>("SELECT id FROM momo_desktop_enrollments WHERE device_id = $1 AND organization_id = $2 AND state = 'issued' FOR UPDATE", [id, organizationId])).rows[0];
    await lockOrganization(client, organizationId);
    const organization = await organizationFor(client, userId, organizationId);
    const device = await deviceForUpdate(client, id, organizationId);
    if (!device || (organization.role === "member" && device.user_id !== userId)) {
      throw new PlatformError(404, "desktop_not_found", "未找到此设备。");
    }
    await revokeDevice(client, device, userId, await databaseNow(client));
    if (delivery) await closeDelivery(client, delivery.id);
  });
}

async function sweepDesktopEnrollments(pool: Pool, signal: AbortSignal): Promise<void> {
  await pool.query(`WITH expired AS (
    SELECT id FROM momo_model_bearers WHERE purpose = 'desktop_gateway'
      AND LEAST(expires_at, revoked_at) <= statement_timestamp()
      ORDER BY LEAST(expires_at, revoked_at), id LIMIT 200 FOR UPDATE SKIP LOCKED
  ) DELETE FROM momo_model_bearers b USING expired WHERE b.id = expired.id`);
  await pool.query(`WITH expired AS (
    SELECT id FROM momo_desktop_enrollments WHERE state <> 'issued' AND expires_at <= clock_timestamp()
      ORDER BY expires_at, id LIMIT 200 FOR UPDATE SKIP LOCKED
  ) DELETE FROM momo_desktop_enrollments e USING expired WHERE e.id = expired.id`);
  for (let count = 0; count < 50 && !signal.aborted; count++) {
    const processed = await transaction(pool, async client => {
      const row = (await client.query<EnrollmentRow>(`SELECT * FROM momo_desktop_enrollments WHERE state = 'issued' AND delivery_until <= clock_timestamp()
        ORDER BY delivery_until, id LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
      if (!row?.device_id || !row.organization_id || !row.user_id) return false;
      await lockOrganization(client, row.organization_id);
      const device = await deviceForUpdate(client, row.device_id, row.organization_id);
      if (device) await revokeDevice(client, device, row.user_id, await databaseNow(client));
      await closeDelivery(client, row.id);
      return true;
    });
    if (!processed) break;
  }
}

export function startDesktopEnrollmentCleanup(pool: Pool): () => void {
  let work: Promise<void> | undefined;
  const controller = new AbortController();
  const timer = setInterval(() => {
    work ??= sweepDesktopEnrollments(pool, controller.signal).catch(() => {
      if (!controller.signal.aborted) process.stderr.write("Platform desktop enrollment cleanup interrupted.\n");
    }).finally(() => { work = undefined; });
  }, 5_000).unref();
  return () => { controller.abort(); clearInterval(timer); };
}
