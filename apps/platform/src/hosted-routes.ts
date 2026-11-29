import type { Pool } from "pg";
import { z } from "zod";
import type { PlatformConfig } from "./config.ts";
import { PlatformError } from "./errors.ts";
import { checkHostedHandoff, consumeHostedHandoff, decideHostedConnect, reviewHostedConnect, startHostedConnect } from "./hosted-handoff.ts";
import { workspaceUuidPattern } from "./workspace-access.ts";
import type { PlatformAccount } from "./oidc/session-access.ts";

const uuid = z.string().regex(workspaceUuidPattern);
const secret = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
const startInput = z.strictObject({
  workspace: uuid, state: z.string().regex(/^[A-Za-z0-9._~-]{32,128}$/),
  code_challenge: secret, code_challenge_method: z.literal("S256"),
});
const base = { contractVersion: z.literal(1).optional(), workspace: uuid };
const consumeInput = z.strictObject({ ...base, code: secret, verifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/) });
const decisionInput = z.strictObject({ reviewProof: secret });
const checkInput = z.strictObject({ ...base, grant: secret });
const versionMismatch = () => new PlatformError(409, "HOSTED_CONTRACT_MISMATCH", "工作区连接协议版本不兼容。");
const invalidCredential = () => new PlatformError(401, "invalid_handoff", "工作区凭据无效或已过期。");

async function hostedResponse(operation: () => Promise<Response>): Promise<Response> {
  try { return await operation(); } catch (error) {
    if (error instanceof PlatformError || error instanceof z.ZodError) throw error;
    process.stderr.write("Platform hosted access interrupted.\n");
    throw new PlatformError(503, "hosted_access_unavailable", "工作区连接服务暂时不可用，请稍后重试。");
  }
}

export function isHandoffBackchannel(path: string): boolean {
  return path === "/api/handoff/consume" || path === "/api/handoff/check";
}

export async function hostedPublicRoute(input: { request: Request; pool: Pool; config: PlatformConfig; jsonBody: (request: Request) => Promise<unknown> }): Promise<Response | null> {
  const { request, pool, config, jsonBody } = input;
  const url = new URL(request.url);
  if (isHandoffBackchannel(url.pathname) && request.method === "POST") {
    if (["cookie", "authorization", "origin"].some(header => request.headers.has(header))) throw invalidCredential();
    const body = await jsonBody(request);
    if (typeof body === "object" && body !== null && "contractVersion" in body && body.contractVersion !== 1) throw versionMismatch();
    const consume = url.pathname === "/api/handoff/consume";
    return hostedResponse(async () => Response.json(consume
      ? await consumeHostedHandoff(pool, consumeInput.parse(body))
      : await checkHostedHandoff(pool, checkInput.parse(body))));
  }
  if (url.pathname === "/connect" && request.method === "GET") {
    if (!config.consoleOrigin) throw new PlatformError(503, "hosted_access_unavailable", "工作区连接服务暂时不可用，请稍后重试。");
    const fields = Object.fromEntries(url.searchParams);
    if (Object.keys(fields).length !== url.searchParams.size) throw new PlatformError(400, "invalid_request", "请检查请求字段和格式。");
    const parsed = startInput.parse(fields);
    return hostedResponse(async () => {
      const requestId = await startHostedConnect(pool, config.authSecret, request.headers.get("x-momo-client-ip") ?? "unknown",
        { workspace: parsed.workspace, state: parsed.state, challenge: parsed.code_challenge });
      const location = new URL("/connect", config.consoleOrigin);
      location.searchParams.set("request", requestId);
      return Response.redirect(location, 302);
    });
  }
  return null;
}

export function isHostedApproval(path: string): boolean {
  return path === "/api/platform/v1/hosted-connect" || path.startsWith("/api/platform/v1/hosted-connect/");
}

export async function hostedAccountRoute(input: { request: Request; pool: Pool; account: PlatformAccount; jsonBody: (request: Request) => Promise<unknown> }): Promise<Response | null> {
  const { request, pool, account: platformAccount, jsonBody } = input;
  const path = new URL(request.url).pathname;
  const match = /^\/api\/platform\/v1\/hosted-connect\/([^/]+)(?:\/(complete|deny))?$/.exec(path);
  if (!match) return null;
  const requestId = uuid.parse(match[1]);
  if (platformAccount.oidc) {
    const scoped = await pool.query(`SELECT 1 FROM momo_handoff_requests r JOIN momo_workspaces w ON w.id = r.workspace_id
      WHERE r.id = $1 AND w.organization_id = $2`, [requestId, platformAccount.oidc.organizationId]);
    if (!scoped.rowCount) throw new PlatformError(404, "not_found", "接口不存在。");
  }
  const account = { userId: platformAccount.userId, accountSessionId: platformAccount.sessionId };
  if (!match[2] && request.method === "GET") return hostedResponse(async () => Response.json(await reviewHostedConnect(pool, requestId, account)));
  if (match[2] && request.method === "POST") {
    if (!request.headers.has("origin")) throw new PlatformError(403, "origin_required", "此操作需要可信请求来源。");
    const { reviewProof } = decisionInput.parse(await jsonBody(request));
    return hostedResponse(async () => Response.json(await decideHostedConnect(pool, requestId, account, reviewProof, match[2] === "complete")));
  }
  return null;
}
