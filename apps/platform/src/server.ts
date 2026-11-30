import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Pool } from "pg";
import { z } from "zod";
import { workspaceSettingsBodyLimit, workspaceSettingsId, type PlatformSession } from "@momo/platform-contracts";
import { createAuth } from "./auth.ts";
import { organizationFor } from "./authorization.ts";
import { assertOidcConsoleRequest, clientAddress } from "./client-address.ts";
import type { PlatformConfig } from "./config.ts";
import { PlatformError } from "./errors.ts";
import { isDesktopOrganizationName, startDesktopEnrollmentCleanup } from "./desktop-enrollment.ts";
import { startHostedConnectCleanup } from "./hosted-handoff.ts";
import { hostedAccountRoute, hostedPublicRoute, isHandoffBackchannel, isHostedApproval } from "./hosted-routes.ts";
import { handleDesktopRoute } from "./desktop-routes.ts";
import { managedGatewayClient, unavailableGateway } from "./gateway.ts";
import { createBillingOperations } from "./billing-operations.ts";
import { handleBillingRoute } from "./billing-routes.ts";
import { createRechargeReadGateway, type RechargeReadGateway } from "./recharge-read-gateway.ts";
import { createRuntimeJobWorker } from "./runtime-jobs.ts";
import { appliedSettingsBodyLimit, appliedSettingsPath, isRuntimeSnapshotPath, runtimeSnapshotRoute } from "./runtime-snapshot-routes.ts";
import { createRuntimeSnapshots } from "./runtime-snapshots.ts";
import { handleWorkspaceConsoleRoute } from "./workspace-console-routes.ts";
import { handleModelBridge, handleUnavailableModelBridge } from "./model-bridge.ts";
import { createNewApiGateway } from "./new-api-gateway.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";
import type { GatewayClient } from "./gateway.ts";
import { INSTALLATION_TOKEN, listInstallations, readInstallation, registerInstallation, revokeInstallation, rotateInstallation } from "./installations.ts";
import { acceptInvitation, createInvitation, listInvitations, revokeInvitation } from "./invitations.ts";
import type { PlatformMail, SendMail } from "./mail.ts";
import { changeMember, createOrganization, listMembers, listOrganizations } from "./organizations.ts";
import { createOtpCoordinator } from "./otp-coordinator.ts";
import { assertLegacyOtpAllowed, createPasswordAuthentication } from "./password-auth.ts";
import { overview } from "./overview.ts";
import { createWorkspace, listWorkspaces } from "./workspaces.ts";
import { createOidcClient } from "./oidc/client.ts";
import { handleOidcOrganizationRoute } from "./oidc/routes.ts";
import { assertOidcRouteScope, readPlatformAccount } from "./oidc/session-access.ts";
import { createRuntimeProbeTransport, type RuntimeProbeTransport } from "./runtime-probe-transport.ts";
import { consoleProbeBodyLimit, consoleProbeRedeemPath } from "../../../packages/platform-contracts/src/workspace-console-probe.ts";
import { createWorkspaceRuntimeProbes } from "./workspace-runtime-probe.ts";
import { workspaceProbeRedeemRoute } from "./workspace-runtime-probe-routes.ts";
import { handleWorkspaceUsageRoute } from "./workspace-usage-routes.ts";
import { isPlatformOperator } from "./fleet-authorization.ts";
import { handleFleetWorkspaceOperation, isFleetWorkspaceOperationPath } from "./fleet-workspace-operation.ts";
import { fleetDispatchBodyLimit, fleetDispatchRoute, fleetHostRequired, isFleetDispatchPath } from "./fleet-dispatch-routes.ts";
import { startFleetSeedCleanup } from "./fleet-seeds.ts";
import { handleSoftwarePlanRoute } from "./software-plan-routes.ts";
import { fleetJobRegistrationPath, handleOperatorConsoleRoute } from "./operator-console-routes.ts";
import { brandTemplateBodyLimit, isBrandTemplateWritePath } from "../../../packages/platform-contracts/src/operator-console.ts";
import { createRechargeGateway, type RechargeGateway } from "./recharge-gateway.ts";
import { createRechargeOperations } from "./recharge-operations.ts";
import { handleRechargeRoute } from "./recharge-routes.ts";
import { createRechargeCaseGateway, type RechargeCaseGateway } from "./recharge-cases-gateway.ts";
import { createRechargeCaseCommands } from "./recharge-case-commands.ts";
import { handleRechargeSupportRoute } from "./recharge-support-routes.ts";
import { cloudHomeSelfBodyLimit, handleCloudHomeSelf, isCloudHomeSelfPath } from "./cloud-home-self.ts";
import { assertRawPortalTarget, handleWorkspacePeopleRoute, portalCompatibilityRedirect, portalRequestPath, preflightPortalRead } from "./workspace-portal-links.ts";
import { handleWorkspaceSlackRoute } from "./workspace-slack-routes.ts";
import { workspacePortalBodyLimit } from "../../../packages/platform-contracts/src/workspace-portal.ts";
import { handleCloudHomeAccountRoute } from "./cloud-home-pairing.ts";
import { assertRawWorkspaceMemberTarget, handleWorkspaceMemberRoute, isWorkspaceMemberMutationPath } from "./workspace-member-routes.ts";
import { workspaceMemberMutationBodyLimit } from "../../../packages/platform-contracts/src/workspace-members.ts";

const identifier = z.string().uuid();
const name = z.string().trim().min(1).max(80);
const organizationInput = z.strictObject({ name: name.refine(isDesktopOrganizationName) });
const memberInput = z.strictObject({ role: z.enum(["owner", "admin", "member"]) });
const invitationInput = z.strictObject({ email: z.email().max(254), role: z.enum(["admin", "member"]) });
const acceptInput = z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
const workspaceInput = z.strictObject({ organizationId: identifier, name, slug: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/) });
const installationInput = z.strictObject({ clientInstanceId: z.string().min(8).max(128).regex(/^[A-Za-z0-9._-]+$/), name, platform: z.enum(["darwin", "windows", "linux"]), appVersion: z.string().trim().min(1).max(80).optional() });
const bodyLimit = 65_536;
const otpSendInput = z.strictObject({ email: z.email().max(254), type: z.literal("sign-in") });
const otpSignInInput = z.strictObject({ email: z.email().max(254), otp: z.string().regex(/^\d{8}$/) });

export interface PlatformServerOptions {
  config: PlatformConfig;
  pool: Pool;
  sendMail: SendMail;
  oidcTransport?: Parameters<typeof createOidcClient>[1];
  gateway?: GatewayClient;
  managementGateway?: NewApiGateway;
  rechargeReadGateway?: RechargeReadGateway;
  rechargeGateway?: RechargeGateway;
  rechargeCaseGateway?: RechargeCaseGateway;
  runtimeProbeTransport?: RuntimeProbeTransport;
  cloudHomePairingFetch?: typeof fetch;
  /** Enable Fleet job registration and machine dispatch only for a qualified host execution service. */
  fleetDispatchEnabled?: boolean;
  startRuntimeJobs?: (worker: ReturnType<typeof createRuntimeJobWorker>) => () => void;
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

function isOidcPath(path: string): boolean {
  return path.startsWith("/api/auth/momo-oidc/") || /^\/api\/platform\/v1\/organizations\/[^/]+\/oidc(?:\/self)?$/u.test(path);
}

function withoutOidcBearer(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  for (const cookie of response.headers.getSetCookie()) headers.append("set-cookie", cookie);
  headers.delete("set-auth-token");
  const exposed = (headers.get("access-control-expose-headers") ?? "").split(",").map(value => value.trim()).filter(value => value && value.toLowerCase() !== "set-auth-token");
  if (exposed.length) headers.set("access-control-expose-headers", exposed.join(", "));
  else headers.delete("access-control-expose-headers");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function jsonBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") throw new PlatformError(415, "json_required", "请使用 JSON 提交请求。");
  try { return await request.json(); } catch { throw new PlatformError(400, "invalid_json", "请求 JSON 无效。"); }
}

async function requestFromNode(incoming: IncomingMessage, config: PlatformConfig, signal: AbortSignal, fleetDispatchEnabled: boolean): Promise<Request> {
  const target = incoming.url ?? "/";
  if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")) throw new PlatformError(400, "invalid_target", "请求地址无效。");
  const pathname = new URL(target, config.origin).pathname;
  assertRawWorkspaceMemberTarget(target, new URL(target, config.origin), incoming.method ?? "GET");
  assertRawPortalTarget(target, new URL(target, config.origin));
  if (isFleetWorkspaceOperationPath(pathname) && target.split("?", 1)[0] !== pathname) throw new PlatformError(400, "invalid_target", "请求地址无效。");
  if (isOidcPath(pathname)) assertOidcConsoleRequest(incoming, config);
  if ((isRuntimeSnapshotPath(pathname) || pathname === consoleProbeRedeemPath || isCloudHomeSelfPath(pathname)) && target !== pathname) throw new PlatformError(400, "invalid_target", "请求地址无效。");
  if (isFleetDispatchPath(pathname)) {
    if (target !== pathname) throw new PlatformError(400, "invalid_target", "请求地址无效。");
    if ((incoming.headersDistinct.authorization?.length ?? 0) > 1) throw fleetHostRequired();
  }
  if (fleetDispatchEnabled && incoming.method === "POST" && pathname === fleetJobRegistrationPath && target !== pathname) {
    throw new PlatformError(400, "invalid_target", "请求地址无效。");
  }
  const headers = new Headers();
  for (const [key, value] of Object.entries(incoming.headers)) {
    if (value) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  const address = clientAddress(incoming, config);
  for (const key of ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip", "x-momo-client-ip", "x-momo-proxy-secret", "x-momo-console-authority", "x-momo-ingress-ip", "x-momo-ingress-secret"]) headers.delete(key);
  headers.set("x-momo-client-ip", address);
  const method = incoming.method ?? "GET";
  const limit = isFleetDispatchPath(pathname) ? fleetDispatchBodyLimit(pathname)
    : ["PATCH", "DELETE"].includes(method) && isWorkspaceMemberMutationPath(pathname) ? workspaceMemberMutationBodyLimit
    : method === "POST" && target === appliedSettingsPath ? appliedSettingsBodyLimit
    : method === "POST" && target === consoleProbeRedeemPath ? consoleProbeBodyLimit
    : isCloudHomeSelfPath(pathname) ? cloudHomeSelfBodyLimit
    : portalRequestPath(pathname) ? workspacePortalBodyLimit
    : method === "PATCH" && workspaceSettingsId(target) ? workspaceSettingsBodyLimit
    : method === "POST" && isBrandTemplateWritePath(target) ? brandTemplateBodyLimit : bodyLimit;
  const chunks: Buffer[] = [];
  let length = 0;
  if (Number(headers.get("content-length")) > limit) throw new PlatformError(413, "body_too_large", "请求内容过大。");
  for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if (length > limit) throw new PlatformError(413, "body_too_large", "请求内容过大。");
    chunks.push(buffer);
  }
  if (workspaceSettingsId(pathname) && target !== pathname) throw new PlatformError(400, "invalid_target", "请求地址无效。");
  return new Request(new URL(target, config.origin), { method, headers, signal, ...(!["GET", "HEAD"].includes(method) && length ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}) });
}

async function writeResponse(response: Response, outgoing: ServerResponse, origin: string | null, config: PlatformConfig, refreshHeaders: Headers, oidc = false): Promise<void> {
  if (oidc) response = withoutOidcBearer(response);
  outgoing.statusCode = response.status;
  for (const [key, value] of response.headers) {
    if (key !== "set-cookie") outgoing.setHeader(key, value);
  }
  const cookies = [...response.headers.getSetCookie(), ...refreshHeaders.getSetCookie()];
  if (cookies.length) outgoing.setHeader("set-cookie", cookies);
  if (response.headers.get("cache-control") !== "private, no-store") outgoing.setHeader("cache-control", "no-store");
  outgoing.setHeader("x-content-type-options", "nosniff");
  outgoing.setHeader("referrer-policy", "no-referrer");
  outgoing.setHeader("vary", "Origin");
  if (origin && config.allowedOrigins.includes(origin)) {
    outgoing.setHeader("access-control-allow-origin", origin);
    outgoing.setHeader("access-control-allow-credentials", "true");
    outgoing.setHeader("access-control-expose-headers", oidc ? "x-momo-next-cursor" : "set-auth-token, x-momo-next-cursor");
  }
  outgoing.end(Buffer.from(await response.arrayBuffer()));
}

export function createPlatformServer({ config, pool, sendMail, gateway, managementGateway, rechargeReadGateway, rechargeGateway, rechargeCaseGateway, oidcTransport, runtimeProbeTransport, cloudHomePairingFetch, fleetDispatchEnabled = false, startRuntimeJobs = worker => worker.start() }: PlatformServerOptions) {
  const management = managementGateway ?? (config.gateway ? createNewApiGateway({ ...config.gateway, relayOrigin: config.gatewayRelayOrigin }) : undefined);
  const legacyGateway = gateway ?? (management ? managedGatewayClient(pool, management) : unavailableGateway);
  const billingOperations = createBillingOperations(pool, management);
  const rechargeReads = rechargeReadGateway ?? (config.rechargeReceipts ? createRechargeReadGateway(config.rechargeReceipts) : undefined);
  const recharge = rechargeGateway ?? (config.rechargeCommerce && config.rechargeReceipts ? createRechargeGateway(config.rechargeReceipts) : undefined);
  const rechargeOperations = recharge ? createRechargeOperations(pool, recharge) : undefined;
  const supportGateway = rechargeCaseGateway ?? (config.rechargeSupport ? createRechargeCaseGateway(config.rechargeSupport) : undefined);
  const supportCommands = supportGateway ? createRechargeCaseCommands(pool, supportGateway) : undefined;
  const snapshots = config.runtimeSnapshots && config.runtimeKey ? createRuntimeSnapshots({ pool, secretKey: config.runtimeKey,
    ...(config.gatewayRelayOrigin && management ? { gateway: management } : {}) }) : undefined;
  const probes = config.runtimeSnapshots && config.runtimeKey ? createWorkspaceRuntimeProbes({ pool, config }) : undefined;
  const probeTransport = runtimeProbeTransport ?? (config.runtimeProbes ? createRuntimeProbeTransport(config.runtimeProbes) : undefined);
  const oidcClient = config.oidc ? createOidcClient(config.oidc, oidcTransport) : undefined;
  const auth = createAuth(pool, config, sendMail, oidcClient ? { pool, config, client: oidcClient } : undefined);
  const otp = createOtpCoordinator(pool);
  const passwords = createPasswordAuthentication({ pool, config, gateway: management, operations: billingOperations, otp, sendMail, jsonBody });
  const callbackRates = new Map<string, { count: number; expiresAt: number }>();
  let nextCallbackPrune = 0;
  function admitOidcCallback(source: string): void {
    const now = Date.now();
    if (now >= nextCallbackPrune) {
      for (const [key, rate] of callbackRates) if (rate.expiresAt <= now) callbackRates.delete(key);
      nextCallbackPrune = now + 60_000;
    }
    const rate = callbackRates.get(source);
    if (!rate || rate.expiresAt <= now) {
      if (!rate && callbackRates.size >= 10_000) throw new PlatformError(429, "oidc_callback_limit", "登录请求过多，请稍后重试。");
      callbackRates.set(source, { count: 1, expiresAt: now + 60_000 });
    } else {
      if (rate.count >= 20) throw new PlatformError(429, "oidc_callback_limit", "登录请求过多，请稍后重试。");
      rate.count++;
    }
  }
  async function dispatch(request: Request, refreshHeaders: Headers): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method;
    const origin = request.headers.get("origin");
    if (isFleetDispatchPath(url.pathname)) return fleetDispatchRoute(request, url.pathname, pool, fleetDispatchEnabled, jsonBody, config.runtimeKey);
    if (isCloudHomeSelfPath(url.pathname)) {
      const response = await handleCloudHomeSelf({ request, pool, gateway: management, secretKey: config.runtimeKey });
      if (response) return response;
      throw new PlatformError(404, "not_found", "接口不存在。");
    }
    if (isRuntimeSnapshotPath(url.pathname)) return runtimeSnapshotRoute(request, url, snapshots, jsonBody);
    if (url.pathname === consoleProbeRedeemPath) return workspaceProbeRedeemRoute(request, probes, jsonBody);
    if (isHandoffBackchannel(url.pathname)) {
      const response = await hostedPublicRoute({ request, pool, config, jsonBody });
      if (response) return response;
      throw new PlatformError(404, "not_found", "接口不存在。");
    }
    if (origin && !config.allowedOrigins.includes(origin)) throw new PlatformError(403, "origin_not_allowed", "此来源不能访问平台。");
    if (method === "OPTIONS") {
      if (!origin) throw new PlatformError(403, "origin_required", "缺少请求来源。");
      return new Response(null, { status: 204, headers: { "access-control-allow-methods": isOidcPath(url.pathname) || portalRequestPath(url.pathname) ? "GET, POST, PUT, DELETE, OPTIONS" : "GET, POST, PATCH, DELETE, OPTIONS", "access-control-allow-headers": "content-type, authorization" } });
    }
    if (!["GET", "HEAD"].includes(method) && request.headers.has("cookie") && !origin) throw new PlatformError(403, "origin_required", "此操作需要可信请求来源。");
    const portalRedirect = portalCompatibilityRedirect(request, config);
    if (portalRedirect) return portalRedirect;
    preflightPortalRead(request);
    if (url.pathname === "/healthz" && method === "GET") {
      await pool.query("SELECT 1");
      return json({ status: "ok" });
    }
    const hosted = await hostedPublicRoute({ request, pool, config, jsonBody });
    if (hosted) return hosted;
    if (url.pathname.startsWith("/api/auth/")) {
      const passwordResponse = await passwords.handle(request);
      if (passwordResponse) return passwordResponse;
      if (oidcClient && url.pathname.startsWith("/api/auth/momo-oidc/callback/")) admitOidcCallback(request.headers.get("x-momo-client-ip") ?? "unknown");
      if (oidcClient && ((method === "POST" && url.pathname === "/api/auth/momo-oidc/start") ||
        (method === "GET" && /^\/api\/auth\/momo-oidc\/callback\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(url.pathname)))) return withoutOidcBearer(await auth.handler(request));
      if (method === "POST" && ["/api/auth/email-otp/send-verification-otp", "/api/auth/sign-in/email-otp"].includes(url.pathname)) {
        const schema = url.pathname.endsWith("/send-verification-otp") ? otpSendInput : otpSignInInput;
        const input = schema.parse(await jsonBody(request.clone()));
        const messages: PlatformMail[] = [];
        const response = await otp.run(input.email.toLowerCase(), async database => {
          await assertLegacyOtpAllowed(pool, input.email);
          return createAuth(database, config, async message => { messages.push(message); }).handler(request);
        });
        if (response.ok) {
          try { for (const message of messages) await sendMail(message); }
          catch { throw new PlatformError(503, "otp_delivery_failed", "验证码邮件未能送达，请稍后重试。"); }
        }
        return response;
      }
      if (method === "GET" && url.pathname === "/api/auth/get-session") {
        const current = await readPlatformAccount(auth, pool, config, request, true);
        if (current?.account.oidc) throw new PlatformError(403, "oidc_session_unavailable", "请使用平台会话接口。");
        return auth.handler(request);
      }
      if (method === "POST" && url.pathname === "/api/auth/sign-out") {
        if (request.headers.has("authorization")) await readPlatformAccount(auth, pool, config, request, true);
        return auth.handler(request);
      }
      throw new PlatformError(404, "not_found", "接口不存在。");
    }
    if (["/api/platform/v1/installations/self", "/v1/installations/self"].includes(url.pathname) && method === "GET") {
      const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? "";
      return json(await readInstallation(pool, token));
    }
    const desktop = { request, pool, config, managementGateway: management, source: request.headers.get("x-momo-client-ip") ?? "unknown" };
    if (!url.pathname.startsWith("/api/platform/v1/")) {
      const response = await handleDesktopRoute(desktop);
      if (response) return response;
      throw new PlatformError(404, "not_found", "接口不存在。");
    }
    const authorization = request.headers.get("authorization");
    if (authorization && isHostedApproval(url.pathname)) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
    if (authorization && INSTALLATION_TOKEN.test(authorization.replace(/^Bearer /i, ""))) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
    const rethrowSessionError = (error: unknown): never => {
      if (isHostedApproval(url.pathname)) {
        process.stderr.write("Platform hosted account session interrupted.\n");
        throw new PlatformError(503, "hosted_access_unavailable", "工作区连接服务暂时不可用，请稍后重试。");
      }
      throw error;
    };
    const current = await readPlatformAccount(auth, pool, config, request).catch(rethrowSessionError);
    if (!current) throw new PlatformError(401, "sign_in_required", "请先验证邮箱并登录。");
    const { account, session } = current;
    assertOidcRouteScope(request, account);
    for (const cookie of current.headers.getSetCookie()) refreshHeaders.append("set-cookie", cookie);
    const cloudHome = await handleCloudHomeAccountRoute({ request, account, pool, config, jsonBody, fetchImpl: cloudHomePairingFetch });
    if (cloudHome) return cloudHome;
    const usage = await handleWorkspaceUsageRoute({ request, account, probes, transport: probeTransport });
    if (usage) return usage;
    const people = await handleWorkspacePeopleRoute({ request, account, config, pool });
    if (people) return people;
    const workspaceMember = await handleWorkspaceMemberRoute({ request, account, config, pool, jsonBody });
    if (workspaceMember) return workspaceMember;
    const slack = await handleWorkspaceSlackRoute({ request, account, config, pool, probes, transport: probeTransport, jsonBody });
    if (slack) return slack;
    const userId = account.userId;
    if (isHostedApproval(url.pathname)) {
      const response = await hostedAccountRoute({ request, pool, account, jsonBody });
      if (response) return response;
    }
    const desktopResponse = await handleDesktopRoute({ ...desktop, userId });
    if (desktopResponse) return desktopResponse;
    const organizationOidc = await handleOidcOrganizationRoute(request, account, { pool, config, client: oidcClient, jsonBody });
    if (organizationOidc) return organizationOidc;
    const workspaceConsole = await handleWorkspaceConsoleRoute({ request, account, config, pool, jsonBody });
    if (workspaceConsole) return workspaceConsole;
    const fleetWorkspaceOperation = await handleFleetWorkspaceOperation({ request, account, config, pool });
    if (fleetWorkspaceOperation) return fleetWorkspaceOperation;
    const softwarePlan = await handleSoftwarePlanRoute({ request, account, config, pool, jsonBody });
    if (softwarePlan) return softwarePlan;
    const operatorConsole = await handleOperatorConsoleRoute({ request, account, config, pool, fleetDispatchEnabled, jsonBody });
    if (operatorConsole) return operatorConsole;
    const rechargeSupport = await handleRechargeSupportRoute({ request, account, config, pool, gateway: supportGateway, commands: supportCommands, jsonBody });
    if (rechargeSupport) return rechargeSupport;
    const path = url.pathname.slice("/api/platform/v1".length);
    if (path === "/account/username" && method === "POST") {
      if (account.oidc) throw new PlatformError(403, "password_login_required", "请使用 MoMo 邮箱密码账号修改用户名。");
      return passwords.renameUsername(userId, session.user.email, request);
    }
    if (path === "/session" && method === "GET") {
      const organizations = (await listOrganizations(pool, userId)).filter(organization => !account.oidc || organization.id === account.oidc.organizationId);
      const name = account.oidc ? session.user.name : await passwords.accountName(userId, session.user.email, session.user.name);
      const response: PlatformSession = { user: { id: userId, name, email: session.user.email }, organizations, expiresAt: session.session.expiresAt.toISOString(),
        platformOperator: !account.oidc && await isPlatformOperator(pool, userId), ...(account.oidc ? { oidc: account.oidc } : {}) };
      return json(response);
    }
    if (path === "/organizations") {
      if (method === "GET") return json({ organizations: await listOrganizations(pool, userId) });
      if (method === "POST") return json({ organization: await createOrganization(pool, userId, organizationInput.parse(await jsonBody(request)).name) }, 201);
    }
    const members = /^\/organizations\/([^/]+)\/members(?:\/([^/]+))?$/.exec(path);
    if (members) {
      const organizationId = identifier.parse(members[1]);
      if (!members[2] && method === "GET") return json({ members: await listMembers(pool, userId, organizationId) });
      if (members[2] && ["PATCH", "DELETE"].includes(method)) {
        const targetId = identifier.parse(members[2]);
        const role = method === "DELETE" ? null : memberInput.parse(await jsonBody(request)).role;
        await changeMember(pool, userId, organizationId, targetId, role);
        return new Response(null, { status: 204 });
      }
    }
    const invitations = /^\/organizations\/([^/]+)\/invitations(?:\/([^/]+))?$/.exec(path);
    if (invitations) {
      const organizationId = identifier.parse(invitations[1]);
      if (!invitations[2] && method === "GET") return json({ invitations: await listInvitations(pool, userId, organizationId) });
      if (!invitations[2] && method === "POST") return json({ invitation: await createInvitation(pool, userId, organizationId, invitationInput.parse(await jsonBody(request)), config.origin, sendMail) }, 201);
      if (invitations[2] && method === "DELETE") {
        await revokeInvitation(pool, userId, organizationId, identifier.parse(invitations[2]));
        return new Response(null, { status: 204 });
      }
    }
    if (path === "/invitations/accept" && method === "POST") return json({ organization: await acceptInvitation(pool, userId, session.user.email, acceptInput.parse(await jsonBody(request)).token) });
    if (path === "/workspaces") {
      if (method === "GET") return json({ workspaces: await listWorkspaces(pool, userId, identifier.parse(url.searchParams.get("organizationId")), Boolean(account.oidc)) });
      if (method === "POST") return json({ workspace: await createWorkspace(pool, userId, workspaceInput.parse(await jsonBody(request))) }, 201);
    }
    if (path === "/installations") {
      if (method === "GET") return json({ installations: await listInstallations(pool, userId) });
      if (method === "POST") return json(await registerInstallation(pool, userId, installationInput.parse(await jsonBody(request))), 201);
    }
    const installation = /^\/installations\/([^/]+)(\/credentials\/rotate)?$/.exec(path);
    if (installation) {
      const installationId = identifier.parse(installation[1]);
      if (!installation[2] && method === "DELETE") {
        await revokeInstallation(pool, userId, installationId);
        return new Response(null, { status: 204 });
      }
      if (installation[2] && method === "POST") return json(await rotateInstallation(pool, userId, installationId));
    }
    if (path.startsWith("/billing-accounts")) {
      const rechargeResponse = await handleRechargeRoute({ request, userId, pool, config, gateway: recharge, operations: rechargeOperations,
        checkoutOrigins: config.rechargeCommerce?.checkoutOrigins, jsonBody });
      if (rechargeResponse) return rechargeResponse;
      const response = await handleBillingRoute({ path, url, request, userId, pool, gateway: management, rechargeReads, operations: billingOperations, jsonBody });
      if (response) return response;
    }
    if (path === "/overview" && method === "GET") return json(await overview(pool, legacyGateway, userId, identifier.parse(url.searchParams.get("organizationId"))));
    if (["/model-service", "/usage"].includes(path) && method === "GET") {
      const organizationId = identifier.parse(url.searchParams.get("organizationId"));
      const organization = await organizationFor(pool, userId, organizationId);
      const context = { organizationId, userId, role: organization.role };
      const result = path === "/usage" ? await legacyGateway.usage(context) : { gateway: await legacyGateway.summary(context) };
      await organizationFor(pool, userId, organizationId);
      return json(result);
    }
    throw new PlatformError(404, "not_found", "接口不存在。");
  }
  const bridgeContext = config.gatewayRelayOrigin && config.runtimeKey ? { pool, relayOrigin: config.gatewayRelayOrigin, secretKey: config.runtimeKey } : undefined;
  const server = createServer(async (incoming, outgoing) => {
    let origin = typeof incoming.headers.origin === "string" ? incoming.headers.origin : null;
    const refreshHeaders = new Headers();
    const connection = new AbortController();
    const disconnected = () => { if (!outgoing.writableFinished) connection.abort(); };
    let oidc = false;
    try {
      const pathname = new URL(incoming.url ?? "/", config.origin).pathname;
      oidc = isOidcPath(pathname);
      if (isFleetDispatchPath(pathname)) origin = null;
      const handled = bridgeContext ? await handleModelBridge(incoming, outgoing, bridgeContext) : await handleUnavailableModelBridge(incoming, outgoing, pool);
      if (handled || outgoing.destroyed) return;
      outgoing.once("close", disconnected);
      const request = await requestFromNode(incoming, config, connection.signal, fleetDispatchEnabled);
      if (connection.signal.aborted) return;
      const response = await dispatch(request, refreshHeaders);
      if (!connection.signal.aborted) await writeResponse(response, outgoing, origin, config, refreshHeaders, oidc);
    } catch (error) {
      if (connection.signal.aborted) return;
      const failure = error instanceof PlatformError ? error : error instanceof z.ZodError ? new PlatformError(400, "invalid_request", "请检查请求字段和格式。") : new PlatformError(500, "internal_error", "平台暂时无法处理此请求。");
      if (!(error instanceof PlatformError) && !(error instanceof z.ZodError)) process.stderr.write("Platform request failed.\n");
      if (failure.status === 413) {
        outgoing.setHeader("connection", "close");
        incoming.resume();
      }
      if (!outgoing.destroyed && !outgoing.headersSent) await writeResponse(json({ error: { code: failure.code, message: failure.message } }, failure.status), outgoing, origin, config, refreshHeaders, oidc);
    } finally { outgoing.off("close", disconnected); }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.once("close", () => { void otp.close().catch(() => { process.stderr.write("Platform authentication coordinator shutdown failed.\n"); }); });
  server.once("listening", () => {
    server.once("close", billingOperations.start());
    if (rechargeOperations) server.once("close", rechargeOperations.start());
    server.once("close", startHostedConnectCleanup(pool));
    server.once("close", startFleetSeedCleanup(pool));
    if (probes) {
      let cleaning = false;
      const cleanup = setInterval(() => {
        if (cleaning) return;
        cleaning = true;
        void probes.cleanup().catch(() => { process.stderr.write("Workspace read cleanup deferred.\n"); }).finally(() => { cleaning = false; });
      }, 60_000);
      cleanup.unref(); server.once("close", () => clearInterval(cleanup));
    }
    if (config.runtimeKey) {
      server.once("close", startDesktopEnrollmentCleanup(pool));
      if (management) {
        const worker = createRuntimeJobWorker({ pool, gateway: management, secretKey: config.runtimeKey });
        server.once("close", startRuntimeJobs(worker));
      }
    }
  });
  return server;
}
