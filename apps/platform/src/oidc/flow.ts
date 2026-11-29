import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { randomNonce, randomPKCECodeVerifier, randomState } from "openid-client";
import type { Pool } from "pg";
import { lockOrganization } from "../authorization.ts";
import { transaction } from "../database.ts";
import { PlatformError } from "../errors.ts";
import { lockOrganizationMembers } from "../workspace-locks.ts";
import type { OidcFlow } from "./client.ts";
import { effectiveProvider, oidcDenied, readFreshOtp, type OidcRepositoryConfig, type OtpProof } from "./repository.ts";

type FlowIntent = OidcFlow["intent"];

export interface OidcAttempt {
  intent: FlowIntent;
  providerId: string;
  organizationId: string;
  epoch: number;
  digest: string;
  otp: OtpProof | null;
  membershipVersion: number | null;
  openedAt: string;
  returnPath: string;
  flow: OidcFlow;
}

interface FlowBinding {
  state_hash: string;
  provider_id: string;
  organization_id: string;
  epoch: number;
  intent: FlowIntent;
}

interface FlowRow extends FlowBinding {
  revision: string;
  otp_user_id: string | null;
  otp_session_id: string | null;
  otp_created_at: Date | null;
  otp_membership_version: number | null;
  return_path: string;
  sealed: Buffer;
  opened_at: string;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const opaqueSecret = /^[A-Za-z0-9_-]{43}$/u;
const returnConnectPath = /^\/connect\?request=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/u;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

export function oidcReturnPath(value: unknown, intent: FlowIntent): string {
  if (intent === "link") return "/settings?section=oidc";
  return typeof value === "string" && returnConnectPath.test(value) ? value : "/workspaces";
}

function aad(binding: FlowBinding) {
  return Buffer.from(JSON.stringify(["momo-oidc-flow-v1", binding.state_hash, binding.provider_id, binding.organization_id, binding.epoch, binding.intent]));
}

function seal(stateKey: Buffer, binding: FlowBinding, flow: OidcFlow) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", stateKey, iv);
  cipher.setAAD(aad(binding));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify([flow.nonce, flow.verifier])), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

function unseal(stateKey: Buffer, row: FlowRow, state: string): OidcFlow | null {
  try {
    const decipher = createDecipheriv("aes-256-gcm", stateKey, row.sealed.subarray(0, 12));
    decipher.setAAD(aad(row));
    decipher.setAuthTag(row.sealed.subarray(12, 28));
    const value: unknown = JSON.parse(Buffer.concat([decipher.update(row.sealed.subarray(28)), decipher.final()]).toString("utf8"));
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [nonce, verifier] = value;
    if (typeof nonce !== "string" || !opaqueSecret.test(nonce) || typeof verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/u.test(verifier)) return null;
    return { state, nonce, verifier, intent: row.intent };
  } catch {
    return null;
  }
}

export async function beginOidcFlow(pool: Pool, input: {
  config: OidcRepositoryConfig;
  organizationId: string;
  intent: FlowIntent;
  currentOtp: OtpProof | null;
  source: string;
  next?: string;
}) {
  const { config, organizationId, intent, currentOtp, source, next } = input;
  const stateKey = config.oidc?.stateKey;
  const proof = currentOtp && { ...currentOtp, createdAt: new Date(currentOtp.createdAt) };
  if (!stateKey || !uuid.test(organizationId) || !source || source.length > 128 || (intent === "link" ? !proof : intent !== "login" || !!proof)) throw oidcDenied();
  const key = Buffer.from(stateKey);
  const flow: OidcFlow = { state: randomState(), nonce: randomNonce(), verifier: randomPKCECodeVerifier(), intent };
  const cookieValue = randomBytes(32).toString("base64url");
  const sourceHash = createHmac("sha256", key).update("momo-oidc-source-v1\0").update(source).digest("hex");
  const returnPath = oidcReturnPath(next, intent);
  return transaction(pool, async db => {
    await lockOrganization(db, organizationId);
    if (proof) await lockOrganizationMembers(db, organizationId, [proof.userId]);
    const active = await effectiveProvider(db, config, organizationId);
    if (!active) throw oidcDenied();
    let membershipVersion: number | null = null;
    if (proof) {
      const member = (await db.query<{ authorization_version: number }>("SELECT authorization_version FROM momo_memberships WHERE organization_id = $1 AND user_id = $2", [organizationId, proof.userId])).rows[0];
      if (!member || !await readFreshOtp(db, proof)) throw oidcDenied();
      membershipVersion = member.authorization_version;
    }
    await db.query("SELECT pg_advisory_xact_lock(1949031021, 9)");
    const now = (await db.query<{ now: string }>("SELECT clock_timestamp()::text AS now")).rows[0].now;
    await db.query("DELETE FROM momo_oidc_flows WHERE expires_at <= $1::timestamptz", [now]);
    const counts = (await db.query<{ source: number; total: number }>(`SELECT
      (SELECT count(*)::integer FROM momo_oidc_flows WHERE source_hash = $1 AND expires_at > $2::timestamptz) AS source,
      (SELECT count(*)::integer FROM momo_oidc_flows WHERE expires_at > $2::timestamptz) AS total`, [sourceHash, now])).rows[0];
    if (counts.source >= 10 || counts.total >= 1000) throw new PlatformError(429, "oidc_flow_limit", "登录请求过多，请稍后重试。");
    const binding = { state_hash: hash(flow.state), provider_id: active.provider.id, organization_id: organizationId, epoch: active.epoch, intent };
    await db.query(`INSERT INTO momo_oidc_flows (state_hash, cookie_hash, source_hash, provider_id, organization_id, epoch,
      revision, intent, otp_user_id, otp_session_id, otp_created_at, otp_membership_version, return_path, sealed, created_at, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::timestamptz, $15::timestamptz + interval '300 seconds')`,
    [binding.state_hash, hash(cookieValue), sourceHash, binding.provider_id, organizationId, binding.epoch, active.digest, intent,
      proof?.userId ?? null, proof?.sessionId ?? null, proof?.createdAt ?? null, membershipVersion, returnPath, seal(key, binding, flow), now]);
    return { provider: active.provider, flow, cookieValue };
  });
}

export async function consumeOidcFlow(pool: Pool, input: { providerId: string; state: string; browserCookie: string; stateKey: Buffer }): Promise<OidcAttempt | null> {
  const { providerId, state, browserCookie, stateKey } = input;
  if (!uuid.test(providerId) || !opaqueSecret.test(state) || !opaqueSecret.test(browserCookie) || stateKey.length !== 32) return null;
  const key = Buffer.from(stateKey);
  const row = (await pool.query<FlowRow>(`DELETE FROM momo_oidc_flows WHERE state_hash = $1 AND cookie_hash = $2
    AND provider_id = $3 AND expires_at > now() RETURNING *, created_at::text AS opened_at`, [hash(state), hash(browserCookie), providerId])).rows[0];
  if (!row) return null;
  const flow = unseal(key, row, state);
  if (!flow) return null;
  const otp = row.otp_user_id && row.otp_session_id && row.otp_created_at ? { userId: row.otp_user_id, sessionId: row.otp_session_id, createdAt: row.otp_created_at } : null;
  return {
    intent: row.intent, providerId, organizationId: row.organization_id, epoch: row.epoch, digest: row.revision, otp,
    membershipVersion: row.otp_membership_version, openedAt: row.opened_at, returnPath: oidcReturnPath(row.return_path, row.intent), flow,
  };
}
