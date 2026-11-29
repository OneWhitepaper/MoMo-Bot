import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import type { CloudHomeSummary, CloudHomePairingGrant, EnrolledCloudPairing } from "../../../packages/platform-contracts/src/cloud-home.ts";
import { cloudRequestSignature } from "../../../shared/cloud-home-signature.ts";
import { formatPairingCode, readPairingInput } from "../../../shared/pairing-code.ts";
import type { PlatformConfig } from "./config.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { cloudHomeMachineActive, lockCloudHomeMachine } from "./cloud-home-authority.ts";
import { cloudHomeSigningContext, cloudHomeStatus } from "./cloud-home-machines.ts";
import { hashRuntimeToken } from "./model-access.ts";
import { readOidcSessionScope, type PlatformAccount } from "./oidc/session-access.ts";
import { openRuntimeSecret } from "./runtime-secrets.ts";
import { databaseTime } from "./workspace-access.ts";

const base = "/api/platform/v1/cloud-homes";
const pairingPath = "/api/cloud/pairing";
const missing = () => new PlatformError(404, "cloud_home_not_found", "此云主机不存在或你没有访问权限。");
const changed = () => new PlatformError(409, "cloud_home_changed", "云主机或成员权限已变更，请刷新后重新打开。");
const unavailable = () => new PlatformError(503, "cloud_home_unavailable", "云主机暂时无法连接，请稍后重试。");

type Context = { request: Request; account: PlatformAccount; pool: Pool; config: PlatformConfig; jsonBody(request: Request): Promise<unknown>; fetchImpl?: typeof fetch };
type Authorization = { claim: EnrolledCloudPairing; origin: string; email: string; role: "home" | "team"; teamId: string | null; memberRole: "owner" | "admin" | "member" | null; signingOperation: string; bootstrapHash: string; machineExpiresAt: number };

async function verified(client: PoolClient, account: PlatformAccount, config: PlatformConfig): Promise<string> {
  if (account.oidc || await readOidcSessionScope(client, config, account.sessionId, account.userId)) throw missing();
  const row = (await client.query<{ email: string }>(`SELECT u.email FROM "user" u JOIN "session" s ON s."userId"=u.id
    WHERE u.id=$1 AND s.id=$2 AND u."emailVerified"=true AND s."expiresAt">clock_timestamp() FOR SHARE OF u,s`, [account.userId, account.sessionId])).rows[0];
  if (!row) throw new PlatformError(401, "sign_in_required", "请先验证邮箱并登录。");
  return row.email;
}

async function authorize(client: PoolClient, context: Context, machineId: string) {
  const hint = (await client.query<{ binding_id: string }>("SELECT binding_id FROM momo_cloud_homes WHERE machine_id=$1", [machineId])).rows[0];
  if (!hint) throw missing();
  const machine = await lockCloudHomeMachine(client, hint.binding_id);
  const email = await verified(client, context.account, context.config);
  if (!machine || !cloudHomeMachineActive(machine, await databaseTime(client))) throw missing();
  let memberRole: Authorization["memberRole"] = null, membershipVersion: number | null = null;
  if (machine.role === "home") {
    if (machine.owner_user_id !== context.account.userId) throw missing();
  } else {
    const member = (await client.query<{ role: "owner" | "admin" | "member"; authorization_version: number }>("SELECT role,authorization_version FROM momo_memberships WHERE organization_id=$1 AND user_id=$2 FOR SHARE", [machine.organization_id, context.account.userId])).rows[0];
    if (!member) throw missing();
    memberRole = member.role; membershipVersion = member.authorization_version;
  }
  const signing = (await client.query<{ bootstrap_secret: string; bootstrap_secret_hash: string; signing_operation_id: string }>("SELECT bootstrap_secret,bootstrap_secret_hash,signing_operation_id FROM momo_cloud_homes WHERE binding_id=$1", [machine.binding_id])).rows[0]!;
  const authorization: Authorization = { claim: { bindingId: machine.binding_id, generation: machine.generation, accessEpoch: machine.access_epoch, userId: context.account.userId, membershipVersion },
    origin: machine.public_origin, email, role: machine.role, teamId: machine.team_id, memberRole, signingOperation: signing.signing_operation_id, bootstrapHash: signing.bootstrap_secret_hash, machineExpiresAt: machine.machine_expires_at.getTime() };
  return { authorization, machine, signing };
}

async function listHomes(context: Context): Promise<CloudHomeSummary[]> {
  return transaction(context.pool, async client => {
    await verified(client, context.account, context.config);
    const rows = (await client.query<{ machine_id: string }>(`SELECT h.machine_id FROM momo_cloud_homes h WHERE h.owner_user_id=$1
      OR EXISTS(SELECT 1 FROM momo_memberships m WHERE m.organization_id=h.organization_id AND m.user_id=$1) ORDER BY h.machine_id`, [context.account.userId])).rows;
    const homes: CloudHomeSummary[] = [];
    for (const row of rows) {
      const { modelEpoch: _epoch, ...summary } = await cloudHomeStatus(client, { machineId: row.machine_id });
      homes.push(summary);
    }
    const allowed = new Set((await client.query<{ machine_id: string }>(`SELECT h.machine_id FROM momo_cloud_homes h WHERE h.owner_user_id=$1
      OR EXISTS(SELECT 1 FROM momo_memberships m WHERE m.organization_id=h.organization_id AND m.user_id=$1)`, [context.account.userId])).rows.map(row => row.machine_id));
    await verified(client, context.account, context.config);
    return homes.filter(home => allowed.has(home.machineId));
  });
}

async function boundedAnswer(response: Response): Promise<unknown> {
  if (response.status !== 200 || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "")) { await response.body?.cancel(); throw unavailable(); }
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 4096) throw unavailable();
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function pair(context: Context, machineId: string): Promise<CloudHomePairingGrant> {
  const value = await context.jsonBody(context.request);
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 0) throw new PlatformError(400, "invalid_request", "请使用空对象请求云主机配对。");
  if (!context.config.runtimeKey) throw unavailable();
  const first = await transaction(context.pool, client => authorize(client, context, machineId));
  let secret: string;
  try {
    secret = openRuntimeSecret(context.config.runtimeKey, cloudHomeSigningContext({ ...first.machine, signing_operation_id: first.signing.signing_operation_id }), first.signing.bootstrap_secret);
    if (hashRuntimeToken(secret) !== first.signing.bootstrap_secret_hash) throw unavailable();
  } catch { throw unavailable(); }
  const body = JSON.stringify({ label: "MoMo bot Cloud", ttlSeconds: 55, momoBinding: first.authorization.claim,
    ...(first.authorization.role === "team" ? { team: { id: first.authorization.teamId }, member: { email: first.authorization.email, role: first.authorization.memberRole } } : {}) });
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(18).toString("base64url");
  const origin = new URL(first.authorization.origin);
  if (origin.protocol !== "https:" || origin.origin !== first.authorization.origin) throw unavailable();
  const headers = { "content-type": "application/json", accept: "application/json", "x-omb-cloud-timestamp": timestamp,
    "x-omb-cloud-nonce": nonce, "x-omb-cloud-signature": `v1=${cloudRequestSignature(secret, timestamp, nonce, "POST", pairingPath, body)}` };
  let answer: unknown;
  try {
    const response = await (context.fetchImpl ?? fetch)(`${origin.origin}${pairingPath}`, { method: "POST", body, headers, redirect: "error", cache: "no-store", signal: AbortSignal.any([context.request.signal, AbortSignal.timeout(5000)]) });
    answer = await boundedAnswer(response);
  } catch { throw unavailable(); }
  const result = answer as Partial<CloudHomePairingGrant> | null;
  const code = typeof result?.code === "string" ? readPairingInput(result.code) : null;
  if (!result || result.cloudContractVersion !== 1 || code?.kind !== "code" || !Number.isSafeInteger(result.expiresAt) || result.expiresAt! <= Date.now() || result.expiresAt! > Date.now() + 60_000) throw unavailable();
  try {
    await transaction(context.pool, async client => {
      const current = await authorize(client, context, machineId);
      if (!isDeepStrictEqual(current.authorization, first.authorization) || result.expiresAt! > current.authorization.machineExpiresAt) throw changed();
    });
  } catch { throw changed(); }
  return { cloudContractVersion: 1, origin: origin.origin, code: formatPairingCode(code.code), expiresAt: result.expiresAt! };
}

export async function handleCloudHomeAccountRoute(context: Context): Promise<Response | undefined> {
  const url = new URL(context.request.url), path = url.pathname;
  const pairing = /^\/api\/platform\/v1\/cloud-homes\/([A-Za-z0-9][A-Za-z0-9_-]{2,127})\/pairing$/.exec(path);
  if (path !== base && !pairing) return undefined;
  if (url.search || url.hash) throw new PlatformError(400, "invalid_target", "云主机请求地址无效。");
  const method = pairing ? "POST" : "GET";
  if (context.request.method !== method) return new Response(null, { status: 405, headers: { allow: method, "cache-control": "no-store" } });
  if (pairing) {
    if (context.request.headers.has("authorization") || !context.request.headers.has("cookie")) throw new PlatformError(401, "account_session_required", "请使用已登录的账号打开云主机。");
    const origin = context.request.headers.get("origin");
    if (!origin || !context.config.allowedOrigins.includes(origin)) throw new PlatformError(403, "origin_required", "请从 MoMo 控制台打开云主机。");
  }
  return Response.json(pairing ? await pair(context, pairing[1]!) : { homes: await listHomes(context) }, { headers: { "cache-control": "private, no-store", "referrer-policy": "no-referrer" } });
}
