import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { createAuth, type AuthenticationDatabase } from "./auth.ts";
import { listBillingAccounts } from "./billing-accounts.ts";
import type { createBillingOperations } from "./billing-operations.ts";
import type { PlatformConfig } from "./config.ts";
import { PlatformError } from "./errors.ts";
import type { SendMail } from "./mail.ts";
import { NewApiGatewayError, type NewApiGateway } from "./new-api-gateway.ts";
import type { createOtpCoordinator } from "./otp-coordinator.ts";

const prefix = "/api/auth/momo-password/";
const passwordProvider = "momo-new-api-password";
const emailInput = z.string().trim().toLowerCase().pipe(z.email().max(50));
const passwordInput = z.string().refine(value => Array.from(value).length >= 8 && Buffer.byteLength(value) <= 72);
const usernameInput = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/);
const purposeInput = z.enum(["register", "reset"]);
const sendInput = z.strictObject({ email: emailInput, purpose: purposeInput });
const signInInput = z.strictObject({ email: emailInput, password: z.string().max(256) });
const proofInput = z.strictObject({ email: emailInput, password: z.string().max(256), otp: z.string().regex(/^\d{8}$/) });
const registrationInput = proofInput.extend({ username: z.unknown().optional() });
const purposeReceipt = z.strictObject({ purpose: purposeInput, operationId: z.uuid(), verifiedUserId: z.string().min(1).optional(), proof: z.string().regex(/^[a-f0-9]{64}$/).optional(), username: usernameInput.optional(), resetStartedAt: z.iso.datetime().optional() });
type Purpose = z.output<typeof purposeInput>;
type PurposeReceipt = z.output<typeof purposeReceipt>;
type Dependencies = { pool: Pool; config: PlatformConfig; gateway?: NewApiGateway; operations: ReturnType<typeof createBillingOperations>; otp: ReturnType<typeof createOtpCoordinator>; sendMail: SendMail; jsonBody: (request: Request) => Promise<unknown> };
type PersonalBinding = { account_id: string; wallet_id: string };

const receiptIdentifier = (email: string) => `momo-password-purpose:${email}`;
const reply = () => Response.json({ success: true });
const unavailable = () => new PlatformError(503, "gateway_unavailable", "账号服务暂时不可用，请稍后重试。");
const invalidProof = () => new PlatformError(400, "invalid_otp", "验证码无效、已过期或用途不匹配，请重新获取。");

export async function assertLegacyOtpAllowed(pool: Pool, email: string): Promise<void> {
  const blocked = await pool.query(`SELECT 1 FROM "account" a JOIN "user" u ON u.id = a."userId"
    WHERE u.email = $1 AND a."providerId" = $2
    UNION ALL SELECT 1 FROM verification WHERE identifier = $3 AND "expiresAt" > now() LIMIT 1`, [email.trim().toLowerCase(), passwordProvider, receiptIdentifier(email.trim().toLowerCase())]);
  if (blocked.rows.length) throw new PlatformError(403, "password_login_required", "请使用密码登录；验证码仅用于注册和找回密码。");
}

export function createPasswordAuthentication({ pool, config, gateway, operations, otp, sendMail, jsonBody }: Dependencies) {
  async function passwordBinding(userId: string): Promise<PersonalBinding | undefined> {
    return (await pool.query<PersonalBinding>(`SELECT b.account_id, b.wallet_id FROM "account" p
      JOIN momo_billing_accounts a ON a.owner_user_id = p."userId"
      JOIN momo_gateway_bindings b ON b.account_id = a.id AND b.wallet_id = p."accountId"
      WHERE p."userId" = $1 AND p."providerId" = $2 LIMIT 1`, [userId, passwordProvider])).rows[0];
  }

  async function accountName(userId: string, email: string, fallback: string): Promise<string> {
    if (!gateway?.readIdentity) return fallback;
    const binding = await passwordBinding(userId);
    if (!binding) return fallback;
    try {
      const identity = await gateway.readIdentity(binding.account_id);
      return identity.externalAccountId === binding.account_id && identity.walletId === binding.wallet_id && identity.email === email
        ? identity.username || fallback : fallback;
    } catch (error) {
      if (error instanceof NewApiGatewayError) return fallback;
      throw error;
    }
  }

  function configured() {
    if (!gateway?.readIdentity || !gateway.updateIdentity || !gateway.nativeSignIn) throw unavailable();
    return { readIdentity: gateway.readIdentity.bind(gateway), updateIdentity: gateway.updateIdentity.bind(gateway), nativeSignIn: gateway.nativeSignIn.bind(gateway) };
  }

  async function rateLimit(request: Request, email: string, action: string): Promise<void> {
    const limits = action === "send-code" ? { email: 5, ip: 20 } : { email: 10, ip: 30 };
    const source = request.headers.get("x-momo-client-ip") ?? "unknown";
    for (const [kind, value, max] of [["email", email, limits.email], ["ip", source, limits.ip]] as const) {
      const key = `momo-password:${action}:${kind}:${createHmac("sha256", config.authSecret).update(value).digest("hex")}`;
      const now = Date.now();
      const result = await pool.query<{ count: number }>(`INSERT INTO "rateLimit" (id, key, count, "lastRequest") VALUES ($1, $2, 1, $3)
        ON CONFLICT (key) DO UPDATE SET count = CASE WHEN "rateLimit"."lastRequest" <= $3 - 60000 THEN 1 ELSE "rateLimit".count + 1 END,
        "lastRequest" = CASE WHEN "rateLimit"."lastRequest" <= $3 - 60000 THEN $3 ELSE "rateLimit"."lastRequest" END RETURNING count`, [randomUUID(), key, now]);
      if (result.rows[0].count > max) throw new PlatformError(429, "rate_limited", "操作过于频繁，请稍后重试。");
    }
  }

  async function readReceipt(email: string): Promise<PurposeReceipt | undefined> {
    const row = (await pool.query<{ value: string }>('SELECT value FROM verification WHERE identifier = $1 AND "expiresAt" > now() ORDER BY "createdAt" DESC LIMIT 1', [receiptIdentifier(email)])).rows[0];
    if (!row) return;
    try { return purposeReceipt.parse(JSON.parse(row.value)); }
    catch { throw invalidProof(); }
  }

  async function writeReceipt(email: string, receipt: PurposeReceipt, fresh = false): Promise<void> {
    if (fresh) {
      await pool.query("DELETE FROM verification WHERE identifier = $1", [receiptIdentifier(email)]);
      await pool.query('INSERT INTO verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt") VALUES ($1, $2, $3, now() + interval \'10 minutes\', now(), now())', [randomUUID(), receiptIdentifier(email), JSON.stringify(receipt)]);
    } else {
      const result = await pool.query('UPDATE verification SET value = $2, "updatedAt" = now() WHERE identifier = $1 AND "expiresAt" > now()', [receiptIdentifier(email), JSON.stringify(receipt)]);
      if (!result.rowCount) throw invalidProof();
    }
  }

  async function userForEmail(email: string): Promise<string | undefined> {
    return (await pool.query<{ id: string }>('SELECT id FROM "user" WHERE email = $1', [email])).rows[0]?.id;
  }

  async function passwordEnabled(userId: string): Promise<boolean> {
    return Boolean((await pool.query('SELECT 1 FROM "account" WHERE "userId" = $1 AND "providerId" = $2 LIMIT 1', [userId, passwordProvider])).rows.length);
  }

  async function personalBinding(userId: string, activate = false): Promise<PersonalBinding> {
    if (activate) {
      const personal = (await listBillingAccounts(pool, userId)).find(account => account.kind === "personal");
      if (!personal || (await operations.activate(userId, personal.id)).status !== "succeeded") throw unavailable();
    }
    const row = (await pool.query<PersonalBinding>(`SELECT a.id AS account_id, b.wallet_id FROM momo_billing_accounts a
      JOIN momo_gateway_bindings b ON b.account_id = a.id WHERE a.owner_user_id = $1`, [userId])).rows[0];
    if (!row) throw unavailable();
    return row;
  }

  async function linkIdentity(userId: string, binding: PersonalBinding): Promise<void> {
    const existing = (await pool.query<{ accountId: string; userId: string }>('SELECT "accountId", "userId" FROM "account" WHERE "providerId" = $1 AND ("userId" = $2 OR "accountId" = $3)', [passwordProvider, userId, binding.wallet_id])).rows;
    if (existing.some(row => row.accountId !== binding.wallet_id || row.userId !== userId)) throw unavailable();
    await pool.query(`INSERT INTO "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, now(), now())
      ON CONFLICT ("providerId", "accountId") DO NOTHING`, [randomUUID(), binding.wallet_id, passwordProvider, userId]);
    const owner = (await pool.query<{ userId: string }>('SELECT "userId" FROM "account" WHERE "providerId" = $1 AND "accountId" = $2', [passwordProvider, binding.wallet_id])).rows[0];
    if (owner?.userId !== userId) throw unavailable();
  }

  function proofDigest(email: string, receipt: PurposeReceipt, code: string): string {
    const fields = [email, receipt.purpose, receipt.operationId, code];
    if (receipt.purpose === "register") fields.push(receipt.username ?? "");
    return createHmac("sha256", config.authSecret).update(JSON.stringify(fields)).digest("hex");
  }

  function proofMatches(email: string, receipt: PurposeReceipt, code: string): boolean {
    if (!receipt.proof) return false;
    return timingSafeEqual(Buffer.from(receipt.proof, "hex"), Buffer.from(proofDigest(email, receipt, code), "hex"));
  }

  async function internalSignIn(database: AuthenticationDatabase, email: string, code: string): Promise<Response> {
    const auth = createAuth(database, config, async () => { throw unavailable(); });
    try { return await auth.api.signInEmailOTP({ body: { email, otp: code }, headers: new Headers({ Origin: config.origin }), asResponse: true }); }
    catch { throw invalidProof(); }
  }

  async function consumeProof(database: AuthenticationDatabase, email: string, code: string, purpose: Purpose, username?: string): Promise<PurposeReceipt & { verifiedUserId: string }> {
    const receipt = await readReceipt(email);
    if (!receipt || receipt.purpose !== purpose) throw invalidProof();
    if (receipt.verifiedUserId) {
      if (!proofMatches(email, receipt, code)) throw invalidProof();
      if (purpose === "register" && receipt.username !== username) throw new PlatformError(409, "operation_conflict", "此注册请求已使用其他用户名，请重新获取验证码。");
      return { ...receipt, verifiedUserId: receipt.verifiedUserId };
    }
    const response = await internalSignIn(database, email, code);
    if (!response.ok) throw invalidProof();
    const result = z.object({ token: z.string(), user: z.object({ id: z.string() }) }).parse(await response.json());
    // Verification sessions must never escape the server or survive their email proof.
    await pool.query('DELETE FROM "session" WHERE token = $1 AND "userId" = $2', [result.token, result.user.id]);
    const verifiedIdentity = { ...receipt, verifiedUserId: result.user.id, ...(purpose === "register" ? { username } : {}) };
    const verified = { ...verifiedIdentity, proof: proofDigest(email, verifiedIdentity, code) };
    await writeReceipt(email, verified);
    return verified;
  }

  async function mintSession(database: AuthenticationDatabase, email: string): Promise<Response> {
    const auth = createAuth(database, config, async () => { throw unavailable(); });
    await pool.query("DELETE FROM verification WHERE identifier = $1", [`sign-in-otp-${email}`]);
    const code = await auth.api.createVerificationOTP({ body: { email, type: "sign-in" } });
    const response = await internalSignIn(database, email, code);
    if (!response.ok) throw unavailable();
    return response;
  }

  async function revokePersonalKeys(userId: string, accountId: string, startedAt: string): Promise<void> {
    const keys = await pool.query<{ key_id: string }>(`SELECT key_id FROM momo_gateway_operations
      WHERE account_id = $1 AND kind = 'create_key' AND gateway_key_id IS NOT NULL AND revoked_at IS NULL AND created_at <= $2::timestamptz`, [accountId, startedAt]);
    for (const key of keys.rows) if ((await operations.revoke(userId, accountId, key.key_id)).status !== "revoked") throw unavailable();
  }

  async function handle(request: Request): Promise<Response | undefined> {
    const path = new URL(request.url).pathname;
    if (!path.startsWith(prefix)) return;
    const action = path.slice(prefix.length);
    if (request.method !== "POST" || !["send-code", "sign-in", "register", "reset"].includes(action)) throw new PlatformError(404, "not_found", "接口不存在。");
    const input = (action === "send-code" ? sendInput : action === "sign-in" ? signInInput : action === "register" ? registrationInput : proofInput).parse(await jsonBody(request));
    if ("password" in input && !passwordInput.safeParse(input.password).success) throw new PlatformError(400, "invalid_password", "密码至少需要 8 个字符，且不超过 72 个 UTF-8 字节。");
    const parsedUsername = action === "register" ? usernameInput.safeParse("username" in input ? input.username : undefined) : undefined;
    if (parsedUsername && !parsedUsername.success) throw new PlatformError(400, "invalid_username", "用户名需为 3–20 个字母、数字或下划线，并以字母或数字开头。");
    const username = parsedUsername?.success ? parsedUsername.data : undefined;
    await rateLimit(request, input.email, action);
    const remote = configured();
    return otp.run(input.email, async database => {
      try {
        if (action === "send-code" && "purpose" in input) {
          const userId = await userForEmail(input.email);
          if (input.purpose === "register" && userId && await passwordEnabled(userId)) throw new PlatformError(409, "account_exists", "此邮箱已注册，请直接登录或找回密码。");
          if (input.purpose === "reset" && !userId) return reply();
          const auth = createAuth(database, config, async () => { throw unavailable(); });
          await pool.query("DELETE FROM verification WHERE identifier = $1", [`sign-in-otp-${input.email}`]);
          const code = await auth.api.createVerificationOTP({ body: { email: input.email, type: "sign-in" } });
          await writeReceipt(input.email, { purpose: input.purpose, operationId: randomUUID() }, true);
          const label = input.purpose === "register" ? "注册" : "找回密码";
          try { await sendMail({ to: input.email, subject: `MoMo bot ${label}验证码`, text: `你的 MoMo bot ${label}验证码是 ${code}，10 分钟内有效。\n如果不是你发起的请求，请忽略这封邮件。` }); }
          catch { throw new PlatformError(503, "otp_delivery_failed", "验证码邮件未能送达，请稍后重试。"); }
          return reply();
        }
        if (action === "sign-in" && "password" in input) {
          const native = await remote.nativeSignIn(input.email, input.password);
          const userId = await userForEmail(input.email);
          if (!userId) throw new PlatformError(401, "invalid_credentials", "邮箱或密码不正确。");
          const binding = await personalBinding(userId);
          const identity = await remote.readIdentity(binding.account_id);
          if (native.email !== input.email || identity.email !== input.email || native.id !== binding.wallet_id || identity.walletId !== binding.wallet_id) throw unavailable();
          await linkIdentity(userId, binding);
          return mintSession(database, input.email);
        }
        if ((action === "register" || action === "reset") && "password" in input && "otp" in input && typeof input.otp === "string") {
          const receipt = await consumeProof(database, input.email, input.otp, action, username);
          const binding = await personalBinding(receipt.verifiedUserId, action === "register");
          const identity = await remote.readIdentity(binding.account_id);
          if (identity.walletId !== binding.wallet_id || (identity.email && identity.email !== input.email)) throw unavailable();
          if (action === "reset" && identity.email !== input.email) throw new PlatformError(401, "invalid_credentials", "此邮箱尚未启用密码登录。");
          if (action === "reset") {
            await linkIdentity(receipt.verifiedUserId, binding);
            if (!receipt.resetStartedAt) {
              receipt.resetStartedAt = (await pool.query<{ started_at: string }>(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_at`)).rows[0].started_at;
              await writeReceipt(input.email, receipt);
            }
            await revokePersonalKeys(receipt.verifiedUserId, binding.account_id, receipt.resetStartedAt);
            await pool.query('DELETE FROM "session" WHERE "userId" = $1 AND "createdAt" <= $2::timestamptz', [receipt.verifiedUserId, receipt.resetStartedAt]);
          }
          const identityInput = { operationId: receipt.operationId, email: input.email, password: input.password };
          const updated = await remote.updateIdentity(binding.account_id, action === "register" ? { ...identityInput, purpose: "register", username: username! } : { ...identityInput, purpose: "reset" });
          if (updated.walletId !== binding.wallet_id || updated.email !== input.email) throw unavailable();
          if (action === "register") {
            if (updated.username !== username) throw unavailable();
            const native = await remote.nativeSignIn(input.email, input.password);
            if (native.id !== binding.wallet_id || native.email !== input.email) throw unavailable();
            await linkIdentity(receipt.verifiedUserId, binding);
            await pool.query('UPDATE "user" SET name = $2, "updatedAt" = now() WHERE id = $1', [receipt.verifiedUserId, updated.username]);
          }
          await pool.query("DELETE FROM verification WHERE identifier = $1", [receiptIdentifier(input.email)]);
          return action === "reset" ? reply() : mintSession(database, input.email);
        }
        throw new PlatformError(400, "invalid_request", "请求参数无效。");
      } catch (error) {
        if (!(error instanceof NewApiGatewayError)) throw error;
        if (error.code === "invalid_credentials") throw new PlatformError(401, "invalid_credentials", "邮箱或密码不正确，或账号已停用。");
        if (error.code === "additional_verification_required" || error.code === "identity_restricted") throw new PlatformError(403, "additional_verification_required", "此账号需要在 New API 完成额外验证，请联系管理员。");
        if (error.code === "identity_conflict") throw new PlatformError(409, "account_exists", "此邮箱已经关联其他 New API 用户，请联系管理员。");
        if (error.code === "username_conflict") throw new PlatformError(409, "username_taken", "此用户名已被使用，请更换用户名并重新获取验证码。");
        if (error.code === "invalid_username") throw new PlatformError(400, "invalid_username", "用户名需为 3–20 个字母、数字或下划线，并以字母或数字开头。");
        if (error.code === "operation_conflict") throw new PlatformError(409, "operation_conflict", "此验证请求已使用其他注册信息或密码，请重新获取验证码。");
        if (error.code === "rate_limited") throw new PlatformError(429, "rate_limited", "操作过于频繁，请稍后重试。");
        throw unavailable();
      }
    });
  }

  async function renameUsername(userId: string, email: string, request: Request): Promise<Response> {
    if (request.method !== "POST") throw new PlatformError(404, "not_found", "接口不存在。");
    const input = z.strictObject({ username: z.unknown(), currentPassword: z.string().max(256) }).parse(await jsonBody(request));
    const parsed = usernameInput.safeParse(input.username);
    if (!parsed.success) throw new PlatformError(400, "invalid_username", "用户名需为 3–20 个字母、数字或下划线，并以字母或数字开头。");
    if (!passwordInput.safeParse(input.currentPassword).success) throw new PlatformError(401, "invalid_credentials", "当前密码不正确。");
    await rateLimit(request, email, "rename-username");
    const remote = configured();
    return otp.run(email, async () => {
      try {
        const binding = await passwordBinding(userId);
        if (!binding) throw new PlatformError(403, "password_login_required", "此账号尚未启用 MoMo 邮箱密码登录。");
        const native = await remote.nativeSignIn(email, input.currentPassword);
        if (native.id !== binding.wallet_id || native.email !== email) throw unavailable();
        const current = await remote.readIdentity(binding.account_id);
        if (current.externalAccountId !== binding.account_id || current.walletId !== binding.wallet_id || current.email !== email) throw unavailable();
        const updated = current.username === parsed.data ? current : await remote.updateIdentity(binding.account_id, {
          operationId: randomUUID(), purpose: "rename", username: parsed.data,
        });
        if (updated.externalAccountId !== binding.account_id || updated.walletId !== binding.wallet_id || updated.email !== email || updated.username !== parsed.data) throw unavailable();
        const saved = await pool.query('UPDATE "user" SET name = $2, "updatedAt" = now() WHERE id = $1 AND email = $3', [userId, updated.username, email]);
        if (saved.rowCount !== 1) throw unavailable();
        return Response.json({ success: true });
      } catch (error) {
        if (!(error instanceof NewApiGatewayError)) throw error;
        if (error.code === "invalid_credentials") throw new PlatformError(401, "invalid_credentials", "当前密码不正确。");
        if (error.code === "additional_verification_required" || error.code === "identity_restricted") throw new PlatformError(403, "additional_verification_required", "此账号需要在 New API 完成额外验证，请联系管理员。");
        if (error.code === "username_conflict") throw new PlatformError(409, "username_taken", "此用户名已被使用，请换一个用户名。");
        if (error.code === "invalid_username") throw new PlatformError(400, "invalid_username", "用户名需为 3–20 个字母、数字或下划线，并以字母或数字开头。");
        if (error.code === "rate_limited") throw new PlatformError(429, "rate_limited", "操作过于频繁，请稍后重试。");
        throw unavailable();
      }
    });
  }

  return { handle, accountName, renameUsername };
}
