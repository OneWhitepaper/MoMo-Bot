import type { Pool } from "pg";
import { z } from "zod";
import type { PlatformConfig } from "./config.ts";
import { accountFor, type AccountRow } from "./billing-accounts.ts";
import { PlatformError } from "./errors.ts";
import { renderRechargeCheckout } from "./recharge-checkout.ts";
import { RechargeGatewayError, type RechargeGateway } from "./recharge-gateway.ts";
import { rechargeReadId } from "./recharge-read-gateway.ts";
import type { createRechargeOperations } from "./recharge-operations.ts";

const base = "/api/platform/v1/billing-accounts/";
const quote = z.strictObject({ offerId: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/u), method: z.enum(["alipay", "wxpay"]) });
const create = z.strictObject({ operationId: rechargeReadId, quoteId: rechargeReadId });
const invalid = () => new PlatformError(400, "invalid_request", "请检查充值请求和查询参数。");
const unavailable = () => new PlatformError(503, "recharge_unavailable", "充值服务暂时不可用，请稍后查询原订单。");
const response = (body: object, status = 200) => Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
const checked = <T>(schema: z.ZodType<T>, value: unknown) => { const parsed = schema.safeParse(value); if (!parsed.success) throw invalid(); return parsed.data; };
function query(url: URL, allowed: readonly string[]) {
  if (url.search.length > 600 || [...url.searchParams].some(([key]) => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) throw invalid();
  return url.searchParams;
}

export async function handleRechargeRoute({ request, userId, pool, config, gateway, operations, checkoutOrigins, jsonBody }: {
  request: Request; userId: string; pool: Pool; config: PlatformConfig; gateway?: RechargeGateway;
  operations?: ReturnType<typeof createRechargeOperations>; checkoutOrigins?: ReadonlyMap<string, string>; jsonBody(request: Request): Promise<unknown>;
}): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(base) || !gateway || !operations) return;
  const match = /^([^/]+)\/recharge\/(offers|quotes|orders|operations)(?:\/([^/]+)(?:\/(checkout))?)?$/u.exec(url.pathname.slice(base.length));
  if (!match) return;
  const [, accountId, collection, resource, checkout] = match;
  if (!rechargeReadId.safeParse(accountId).success || resource && !rechargeReadId.safeParse(resource).success) throw invalid();
  const mutate = request.method === "POST";
  if (request.method !== "GET" && !mutate) throw new PlatformError(404, "not_found", "接口不存在。");
  if (request.headers.has("authorization") || !request.headers.has("cookie")) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
  if (mutate) {
    const origin = request.headers.get("origin");
    if (!origin || !config.allowedOrigins.includes(origin)) throw new PlatformError(403, "origin_required", "此操作需要可信请求来源。");
  } else if (request.headers.has("transfer-encoding") || ![null, "0"].includes(request.headers.get("content-length"))) throw invalid();
  const before = await accountFor(pool, userId, accountId, true);
  if (!before.wallet_id || before.activating) throw new PlatformError(409, "billing_account_not_ready", "账务账号尚未就绪。");
  const binding = { accountId, walletId: before.wallet_id };
  async function recheck() {
    const current = await accountFor(pool, userId, accountId, true);
    if (current.wallet_id !== before.wallet_id || current.activating || request.signal.aborted) throw unavailable();
    return current;
  }
  async function read<T>(work: (account: AccountRow) => Promise<T>): Promise<T> {
    let result: T | undefined, error: unknown;
    try { result = await work(before); } catch (caught) { error = caught; }
    await recheck();
    if (error) throw error;
    return result as T;
  }
  try {
    if (collection === "offers" && !resource && !mutate) { query(url, []); return response(await read(() => gateway.offers(binding, request.signal))); }
    if (collection === "quotes" && !resource && mutate) {
      query(url, []); const input = checked(quote, await jsonBody(request));
      return response(await read(() => gateway.quote(binding, input, request.signal)), 201);
    }
    if (collection === "operations" && resource && !checkout && !mutate) {
      query(url, []); const operation = await read(() => operations.lookup(userId, accountId, resource));
      return response({ operation }, operation.status === "pending" ? 202 : 200);
    }
    if (collection === "orders" && !resource && mutate) {
      query(url, []); const input = checked(create, await jsonBody(request));
      const operation = await read(() => operations.submit(userId, accountId, input.operationId, input.quoteId));
      return response({ operation }, operation.status === "pending" ? 202 : 200);
    }
    if (collection === "orders" && !resource && !mutate) {
      const search = query(url, ["limit", "cursor"]), limit = search.get("limit"), cursor = search.get("cursor");
      if (limit !== null && !/^(?:[1-9]|[1-4][0-9]|50)$/u.test(limit) || cursor !== null && !/^[A-Za-z0-9_-]{1,160}$/u.test(cursor)) throw invalid();
      return response(await read(() => gateway.list(binding, { limit: Number(limit ?? 25), ...(cursor ? { cursor } : {}) }, request.signal)));
    }
    if (collection === "orders" && resource && !checkout && !mutate) {
      query(url, []); return response(await read(() => gateway.read(binding, resource, request.signal)));
    }
    if (collection === "orders" && resource && checkout && mutate) {
      query(url, []);
      if (request.headers.get("content-type") !== "application/x-www-form-urlencoded" || (await request.text()) !== "") throw invalid();
      if (!checkoutOrigins?.size) throw unavailable();
      const receipt = await read(() => gateway.read(binding, resource, request.signal));
      if (!receipt.canResume) throw new PlatformError(409, "checkout_not_available", "此订单目前不能继续支付，请查看订单状态。");
      const form = await read(() => gateway.checkout(binding, resource, request.signal));
      return renderRechargeCheckout(form, checkoutOrigins, { accountId, receiptId: resource, consoleOrigin: config.consoleOrigin ?? config.origin,
        method: receipt.method, amountMinor: receipt.amountMinor });
    }
  } catch (error) {
    if (error instanceof RechargeGatewayError) {
      if (error.code === "invalid_request") throw invalid();
      if (error.code === "not_found") throw new PlatformError(404, "not_found", "充值记录不存在。");
      if (error.code === "recharge_unavailable") throw unavailable();
      return response({ error: { code: error.code, message: "此充值操作暂不能继续，请查看原订单。" }, ...(error.receipt ? { receipt: error.receipt } : {}) }, 409);
    }
    throw error;
  }
  throw new PlatformError(404, "not_found", "接口不存在。");
}
