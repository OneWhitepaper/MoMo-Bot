import type { Pool, PoolClient } from "pg";
import type { PlatformConfig } from "./config.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { readOidcSessionScope, type PlatformAccount } from "./oidc/session-access.ts";
import { rechargeOperatorBinding, requireRechargeOperator } from "./recharge-authorization.ts";
import { rechargeCaseState, rechargeCaseActionInput, rechargeOpenCaseInput } from "./recharge-case-schema.ts";
import { RechargeCaseGatewayError, type RechargeCaseGateway } from "./recharge-cases-gateway.ts";
import type { createRechargeCaseCommands } from "./recharge-case-commands.ts";
import { rechargeReadId } from "./recharge-read-gateway.ts";

const prefix = "/api/platform/v1/operations/recharge";
const invalid = () => new PlatformError(400, "invalid_request", "请检查充值运营请求和分页参数。");
const missing = () => new PlatformError(404, "not_found", "接口不存在。");
const unavailable = () => new PlatformError(503, "recharge_unavailable", "充值运营服务暂时不可用，请稍后查询原工单。");
const response = (body: object, status = 200) => Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
function query(url: URL, allowed: readonly string[]) {
  if (url.search.length > 600 || [...url.searchParams].some(([key, value]) => !allowed.includes(key) || !value || url.searchParams.getAll(key).length !== 1)) throw invalid();
  return url.searchParams;
}

export async function handleRechargeSupportRoute({ request, account, config, pool, gateway, commands, jsonBody }: {
  request: Request; account: PlatformAccount; config: PlatformConfig; pool: Pool; gateway?: RechargeCaseGateway;
  commands?: ReturnType<typeof createRechargeCaseCommands>; jsonBody(request: Request): Promise<unknown>;
}): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix + "/") || !gateway || !commands) return;
  const path = url.pathname.slice(prefix.length);
  const resource = /^\/accounts\/([^/]+)\/orders\/([^/]+)\/cases(?:\/([^/]+)\/actions)?$/u.exec(path);
  if (!resource && path !== "/cases" && path !== "/attention") throw missing();
  if (account.oidc) throw missing();
  if (!request.headers.has("cookie") || request.headers.has("authorization")) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
  if (request.method === "POST") {
    if (!request.headers.get("origin") || !config.allowedOrigins.includes(request.headers.get("origin")!)) throw new PlatformError(403, "origin_required", "此操作需要可信请求来源。");
  } else if (request.method !== "GET") throw missing();
  else if (request.headers.has("transfer-encoding") || ![null, "0"].includes(request.headers.get("content-length"))) throw invalid();
  const authorized = (db: PoolClient) => currentSession(db).then(() => requireRechargeOperator(db, account.userId));
  async function currentSession(db: PoolClient) {
    if (await readOidcSessionScope(db, config, account.sessionId, account.userId)) throw missing();
    if (request.signal.aborted) throw unavailable();
  }
  await transaction(pool, authorized);
  try {
    if (resource) {
      const [, accountId, receiptId, caseId] = resource;
      if (![accountId, receiptId, ...(caseId ? [caseId] : [])].every(id => rechargeReadId.safeParse(id).success)) throw invalid();
      query(url, []);
      if (request.method === "POST") {
        const schema = caseId ? rechargeCaseActionInput : rechargeOpenCaseInput;
        const parsed = schema.safeParse(await jsonBody(request)); if (!parsed.success) throw invalid();
        const command = await commands.run(account.userId, accountId, receiptId, caseId ?? null, parsed.data, request.signal, currentSession);
        await transaction(pool, authorized);
        return response({ command }, command.status === "pending" ? 202 : command.status === "rejected" ? 409 : 200);
      }
      if (caseId) throw missing();
      const before = await transaction(pool, async db => { await authorized(db); return rechargeOperatorBinding(db, accountId); });
      const result = await gateway.cases({ accountId, walletId: before.wallet_id }, receiptId, request.signal);
      await transaction(pool, async db => { await authorized(db); if ((await rechargeOperatorBinding(db, accountId)).wallet_id !== before.wallet_id) throw unavailable(); });
      return response(result);
    }
    if (request.method !== "GET") throw missing();
    const search = query(url, path === "/cases" ? ["state", "cursor", "limit"] : ["cursor", "limit"]);
    const rawLimit = search.get("limit"), cursor = search.get("cursor"), rawState = search.get("state");
    if (rawLimit !== null && !/^(?:[1-9]|[1-4][0-9]|50)$/u.test(rawLimit) || cursor !== null && !/^[A-Za-z0-9_-]{1,256}$/u.test(cursor) || rawState !== null && !rechargeCaseState.safeParse(rawState).success) throw invalid();
    const options = { limit: Number(rawLimit ?? 25), ...(cursor ? { cursor } : {}) };
    const result = path === "/cases" ? await gateway.caseQueue({ ...options, ...(rawState ? { state: rechargeCaseState.parse(rawState) } : {}) }, request.signal) : await gateway.attentionQueue(options, request.signal);
    const items = await transaction(pool, async db => {
      await authorized(db);
      const bindings = new Map<string, string>();
      for (const item of result.items) {
        const { externalAccountId, walletId } = item.receipt;
        if (!bindings.has(externalAccountId)) bindings.set(externalAccountId, (await rechargeOperatorBinding(db, externalAccountId)).wallet_id);
        if (bindings.get(externalAccountId) !== walletId) throw unavailable();
      }
      return result.items.map(item => {
        const { externalAccountId, walletId: _wallet, ...receipt } = item.receipt;
        return { ...item, accountId: externalAccountId, receipt };
      });
    });
    return response({ items, nextCursor: result.nextCursor });
  } catch (error) {
    await transaction(pool, authorized);
    if (error instanceof RechargeCaseGatewayError) {
      if (error.code === "invalid_request") throw invalid();
      if (error.code === "not_found") throw missing();
      if (error.code === "recharge_unavailable") throw unavailable();
      throw new PlatformError(409, error.code, "工单状态已变化，请查询原操作并刷新。");
    }
    throw error;
  }
}
