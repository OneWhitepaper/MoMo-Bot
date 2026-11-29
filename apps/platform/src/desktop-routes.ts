import type { Pool } from "pg";
import { z } from "zod";
import { ensureRuntimeCredential } from "./runtime-credentials.ts";
import { desktopSessionProviders } from "./desktop-session-models.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";
import type { PlatformConfig } from "./config.ts";
import { decideDesktopEnrollment, desktopTokenPattern, deviceCodePattern, listOrganizationDesktops, pollDesktopEnrollment, reviewDesktopEnrollment, revokeOrganizationDesktop, startDesktopEnrollment, useDesktopDevice, userCodePattern } from "./desktop-enrollment.ts";
import { PlatformError } from "./errors.ts";
import { hashRuntimeToken, resolveModelSubject } from "./model-access.ts";

interface DesktopRouteContext {
  request: Request;
  pool: Pool;
  config: PlatformConfig;
  userId?: string;
  managementGateway?: NewApiGateway;
  source: string;
}

const desktopStart = "/api/desktop/enrollment";
const desktopSession = "/api/desktop/session";
const reviews = /^\/api\/platform\/v1\/desktop-enrollments\/([^/]+)(?:\/(approve|deny))?$/;
const devices = /^\/api\/platform\/v1\/desktop-devices(?:\/([^/]+))?$/;
const pendingModelPaths = new Set([
  "/api/desktop/gateway/anthropic/v1/messages", "/api/desktop/gateway/anthropic/v1/messages/count_tokens",
  "/api/desktop/gateway/openai/v1/responses", "/api/desktop/gateway/openrouter/v1/chat/completions",
]);
const platform = z.enum(["darwin", "win32", "linux"]);
const enrollmentInput = z.strictObject({
  deviceName: z.string().trim().min(1).max(100).refine(value => !Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)),
  platform,
});
const reportInput = z.strictObject({ platform, appVersion: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/).optional(), policyVersion: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() });
const pollInput = z.strictObject({ deviceCode: z.string().regex(deviceCodePattern) });
const identifier = z.uuid();
const approvalInput = z.strictObject({ organizationId: identifier });
const denialInput = z.strictObject({});
const pollStatuses = { authorization_pending: 400, slow_down: 429, access_denied: 400, expired_token: 400 };

function requireRuntimeKey(config: PlatformConfig): Buffer {
  if (!config.runtimeKey) throw new PlatformError(503, "desktop_unavailable", "组织设备服务尚未配置。");
  return config.runtimeKey;
}

async function jsonBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") throw new PlatformError(415, "json_required", "请使用 JSON 提交请求。");
  try { return await request.json(); } catch { throw new PlatformError(400, "invalid_json", "请求 JSON 无效。"); }
}

export async function handleDesktopRoute({ request, pool, config, source, userId, managementGateway }: DesktopRouteContext): Promise<Response | null> {
  const { pathname, searchParams } = new URL(request.url);
  const { method } = request;
  const bearer = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1] ?? "";
  if (pathname === "/api/public/config" && method === "GET") {
    const enabled = Boolean(config.runtimeKey && config.consoleOrigin);
    return Response.json({ desktopContractVersion: 1, capabilities: { desktopEnrollment: enabled, ...(enabled ? { deviceRenewal: 1 } : {}) } });
  }
  if (pathname === "/enroll" && method === "GET") {
    const codes = searchParams.getAll("code");
    if (codes.length !== 1 || !userCodePattern.test(codes[0])) throw new PlatformError(400, "invalid_enrollment_code", "连接验证码无效。");
    if (!config.consoleOrigin || !config.runtimeKey) throw new PlatformError(503, "desktop_unavailable", "组织设备服务尚未配置。");
    const target = new URL("/enroll", config.consoleOrigin);
    target.searchParams.set("code", codes[0]);
    return Response.redirect(target, 303);
  }
  if (pathname === desktopStart && method === "POST") {
    if (!config.consoleOrigin) throw new PlatformError(503, "desktop_unavailable", "组织设备服务尚未配置。");
    return Response.json(await startDesktopEnrollment(pool, requireRuntimeKey(config), config.origin, source, enrollmentInput.parse(await jsonBody(request))));
  }
  if (pathname === `${desktopStart}/token` && method === "POST") {
    const key = requireRuntimeKey(config);
    const parsed = pollInput.safeParse(await jsonBody(request));
    const result = parsed.success ? await pollDesktopEnrollment(pool, key, parsed.data.deviceCode) : { error: "expired_token" as const };
    return Response.json(result, { status: "error" in result ? pollStatuses[result.error] : 200 });
  }
  const operation = pathname === desktopSession && method === "GET" ? "session"
    : pathname === desktopSession && method === "DELETE" ? "revoke"
    : pathname === `${desktopSession}/renew` && method === "POST" ? "renew"
    : pathname === "/api/desktop/heartbeat" && method === "POST" ? "heartbeat" : null;
  if (operation) {
    if (!desktopTokenPattern.test(bearer)) throw new PlatformError(401, "invalid_desktop_token", "设备访问已过期或撤销，请重新连接组织。");
    const key = requireRuntimeKey(config);
    const result = await useDesktopDevice(pool, key, bearer, operation === "session" || operation === "revoke"
      ? { kind: operation } : { kind: operation, report: reportInput.parse(await jsonBody(request)) });
    if (managementGateway && operation !== "revoke") {
      const device = (await pool.query<{ id: string; organization_id: string; user_id: string }>("SELECT id,organization_id,user_id FROM momo_desktop_devices WHERE credential_hash = $1 AND revoked_at IS NULL", [hashRuntimeToken(bearer)])).rows[0];
      if (device) await ensureRuntimeCredential(pool, managementGateway, { kind: "desktop", organizationId: device.organization_id, userId: device.user_id, deviceId: device.id });
    }
    if (typeof result.modelAccessToken === "string") return Response.json({ ...result, providers: await desktopSessionProviders(pool, managementGateway, result.modelAccessToken) });
    return Response.json(result);
  }
  if (method === "POST" && pendingModelPaths.has(pathname)) {
    try { await resolveModelSubject(pool, bearer, { kind: "desktop" }); }
    catch (error) { if (!(error instanceof PlatformError) || error.code !== "model_assignment_missing") throw error; }
    throw new PlatformError(503, "runtime_credential_pending", "模型访问尚未就绪，请稍后重试。");
  }
  const review = reviews.exec(pathname);
  const listing = devices.exec(pathname);
  if (!review && !listing) return null;
  if (!userId) throw new PlatformError(401, "sign_in_required", "请先验证邮箱并登录。");
  if (review) {
    if (!userCodePattern.test(review[1])) throw new PlatformError(400, "invalid_enrollment_code", "连接验证码无效。");
    const key = requireRuntimeKey(config);
    if (!review[2] && method === "GET") return Response.json(await reviewDesktopEnrollment(pool, key, review[1], userId));
    if (review[2] && method === "POST") {
      const organizationId = review[2] === "approve" ? approvalInput.parse(await jsonBody(request)).organizationId : undefined;
      if (review[2] === "deny" && request.body) denialInput.parse(await jsonBody(request));
      await decideDesktopEnrollment(pool, key, review[1], userId, organizationId);
      return Response.json({ ok: true });
    }
  }
  if (listing) {
    const organizationId = identifier.parse(searchParams.get("organizationId"));
    if (!listing[1] && method === "GET") return Response.json({ devices: await listOrganizationDesktops(pool, userId, organizationId) });
    if (listing[1] && method === "DELETE") {
      await revokeOrganizationDesktop(pool, userId, organizationId, identifier.parse(listing[1]));
      return Response.json({ ok: true });
    }
  }
  return null;
}
