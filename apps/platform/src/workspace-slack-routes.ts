import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { slackProbeResult, type SlackProbePurpose, type SlackProbeResult } from "../../../packages/platform-contracts/src/workspace-console-probe.ts";
import { workspacePortalSlug, workspacePortalUuid, workspaceSlackBot, type SlackManagementView, type WorkspaceRuntimeSignIn } from "../../../packages/platform-contracts/src/workspace-portal.ts";
import type { PlatformConfig } from "./config.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { requirePlatformOperator } from "./fleet-authorization.ts";
import { findLiveConsoleGrant } from "./hosted-handoff.ts";
import type { PlatformAccount } from "./oidc/session-access.ts";
import type { RuntimeProbeTransport } from "./runtime-probe-transport.ts";
import { activeBinding } from "./workspace-access.ts";
import { workspaceConsoleMissing, workspaceForConsole } from "./workspace-console-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";
import { assertPortalRead, invalidPortalInput, portalHeaders, portalSlackRoute, recheckPortalSession, requirePortalCookie, requirePortalMutationOrigin } from "./workspace-portal-links.ts";
import type { createWorkspaceRuntimeProbes } from "./workspace-runtime-probe.ts";
import { listSlackManagement, mutateSlackManagement, parseSlackOperation, readWorkspaceSlack, requestSlackSetup, slackState } from "./workspace-slack-store.ts";

const unavailable = () => new PlatformError(503, "slack_management_unavailable", "当前无法读取工作区的 Slack 管理状态，请稍后重试。");
const permissionDenied = () => new PlatformError(403, "permission_denied", "此操作需要工作区管理权限。");
const unconfigured = () => new PlatformError(409, "slack_management_unconfigured", "此工作区尚未配置 Slack 管理入口。");
const operatorRoute = /^\/api\/platform\/v1\/operations\/slack-management(?:\/([^/]+)\/([^/]+))?$/u;
const resultLimit = 4096;
const answer = (value: unknown, status = 200) => Response.json(value, { status, headers: portalHeaders });

function signInPending(origin: string): Response {
  const base = URL.parse(origin);
  if (!base || base.protocol !== "https:" || base.origin !== origin) throw unavailable();
  const error: WorkspaceRuntimeSignIn = { code: "runtime_sign_in_required", message: "请先登录此工作区。", entryUrl: new URL("/api/auth/hosted/start", base).href };
  return answer({ error }, 403);
}

type Route = NonNullable<ReturnType<typeof portalSlackRoute>>;
function canManage(workspace: Awaited<ReturnType<typeof workspaceForConsole>>): boolean {
  return workspace.orgRole !== "member" || workspace.workspaceRole === "admin";
}

async function authorizedSlack(db: PoolClient, account: PlatformAccount, config: PlatformConfig, route: Route) {
  const initial = await workspaceForConsole(db, account.userId, route.scope, "settings-read");
  if (await lockWorkspaceAuthority(db, initial.id, [account.userId]) !== initial.organizationId) throw workspaceConsoleMissing();
  await recheckPortalSession(db, config, account);
  const workspace = await workspaceForConsole(db, account.userId, route.scope, "settings-read");
  if (workspace.id !== initial.id || workspace.organizationId !== initial.organizationId) throw workspaceConsoleMissing();
  const binding = await activeBinding(db, workspace.id);
  if (workspace.status !== "running" || !binding) throw unavailable();
  const grant = await findLiveConsoleGrant(db, { workspaceId: workspace.id, bindingId: binding.id, userId: account.userId, accountSessionId: account.sessionId });
  if (grant.kind === "denied") throw workspaceConsoleMissing();
  if (route.action === "setup-request" && !canManage(workspace)) throw permissionDenied();
  return { workspace, binding, grant };
}

async function readSlackProbe(response: Response, identity: { nonce: string; bindingId: string; workspaceId: string }, signal: AbortSignal): Promise<SlackProbeResult> {
  if (response.status !== 200 || !/^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "")) {
    void response.body?.cancel().catch(() => {});
    throw unavailable();
  }
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > resultLimit) throw unavailable();
      chunks.push(value);
    }
    signal.throwIfAborted();
    return z.strictObject({ version: z.literal(1), nonce: z.literal(identity.nonce), workspaceId: z.literal(identity.workspaceId),
      bindingId: z.literal(identity.bindingId), result: slackProbeResult }).parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))).result;
  } finally { void reader.cancel().catch(() => {}); }
}

export async function handleWorkspaceSlackRoute(options: {
  request: Request; account: PlatformAccount; config: PlatformConfig; pool: Pool;
  probes: ReturnType<typeof createWorkspaceRuntimeProbes> | undefined; transport: RuntimeProbeTransport | undefined;
  jsonBody: (request: Request) => Promise<unknown>;
}): Promise<Response | undefined> {
  const { request, account, config, pool, probes, transport, jsonBody } = options;
  const url = new URL(request.url), targets = config.slackTargets;
  const operator = operatorRoute.exec(url.pathname);
  if (operator) {
    const [, workspaceId, botId] = operator;
    if (!workspaceId && request.method !== "GET" || workspaceId && request.method !== "PUT") return;
    requirePortalCookie(request);
    if (!workspaceId) assertPortalRead(request);
    else {
      requirePortalMutationOrigin(request, config);
      if (!workspacePortalUuid.test(workspaceId) || !workspaceSlackBot.test(botId) || url.search) throw invalidPortalInput();
    }
    return transaction(pool, async db => {
      await requirePlatformOperator(db, account.userId);
      await recheckPortalSession(db, config, account);
      if (!workspaceId) return answer(await listSlackManagement(db, url, targets));
      const input = parseSlackOperation(await jsonBody(request));
      return answer(await mutateSlackManagement(db, { workspaceId, botId, actorId: account.userId, operation: input, targets }));
    });
  }
  const route = portalSlackRoute(url);
  if (!route || request.method !== (route.action === "view" ? "GET" : "POST")) return;
  requirePortalCookie(request);
  if (route.action === "view") assertPortalRead(request);
  else {
    requirePortalMutationOrigin(request, config);
    z.strictObject({}).parse(await jsonBody(request));
  }
  const { workspace, binding, grant } = await transaction(pool, db => authorizedSlack(db, account, config, route));
  if (grant.kind === "none") return signInPending(binding.origin);
  if (!probes || !transport) throw unavailable();
  const workspaceId = workspace.id, purpose: SlackProbePurpose = {
    kind: route.action === "setup-request" ? "slack-edit" : "slack-view", botId: route.botId, grantDigest: grant.grantDigest,
  };
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]);
  const issued = await probes.issue({ account, workspaceId, purpose });
  try {
    if (issued.work.bindingId !== binding.id || issued.origin !== binding.origin) throw workspaceConsoleMissing();
    let result: SlackProbeResult;
    try {
      const response = await transport(issued.origin, issued.input, signal);
      result = await readSlackProbe(response, { workspaceId, bindingId: binding.id, nonce: issued.input.nonce }, signal);
    } catch { throw unavailable(); }
    return await probes.completeSlack(issued.input, account, workspaceId, async (db, verified) => {
      signal.throwIfAborted();
      const verifiedPurpose = verified.purpose;
      if (verified.bindingId !== binding.id || verifiedPurpose.kind !== purpose.kind || verifiedPurpose.grantDigest !== purpose.grantDigest || verifiedPurpose.botId !== purpose.botId) throw workspaceConsoleMissing();
      const current = await workspaceForConsole(db, account.userId, { id: workspaceId }, "settings-read");
      const manage = canManage(current);
      if (route.action === "setup-request" && !manage) throw permissionDenied();
      if (result.decision === "sign_in_required") return signInPending(binding.origin);
      if (result.decision !== "allowed" || result.botId !== purpose.botId || purpose.kind === "slack-edit" && result.level !== "edit") throw workspaceConsoleMissing();
      const scope = { id: workspaceId, organizationId: current.organizationId, name: current.name };
      let record = await readWorkspaceSlack(db, workspaceId, binding.id, result.botId);
      if (route.action === "setup-request" && !["setup_requested", "unconfigured"].includes(slackState(record, targets))) throw unconfigured();
      if (route.action === "setup-request" && (!record || record.state === "unconfigured" || record.targetId && !targets?.has(record.targetId))) {
        record = await requestSlackSetup(db, scope, binding.id, result.botId, account.userId);
      }
      const target = record?.targetId ? targets?.get(record.targetId) : undefined;
      if (route.action === "continue") {
        if (!target || !workspacePortalSlug.test(current.slug)) throw unconfigured();
        const url = new URL(target);
        url.searchParams.set("workspace", current.slug);
        url.searchParams.set("bot", result.botId);
        signal.throwIfAborted();
        return answer({ url: url.href });
      }
      const state = slackState(record, targets), view: SlackManagementView = { workspace: scope, botId: result.botId, state,
        recordedAt: record?.recordedAt ?? null, canRequestSetup: manage && result.level === "edit" && state === "unconfigured", canContinue: Boolean(target) };
      signal.throwIfAborted();
      return answer(view, route.action === "setup-request" ? 202 : 200);
    });
  } catch (error) {
    await probes.discardSlack(issued.input, account).catch(() => {});
    throw error;
  }
}
