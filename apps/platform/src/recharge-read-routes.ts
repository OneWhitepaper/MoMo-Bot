import type { Pool } from "pg";
import { z } from "zod";
import { accountFor } from "./billing-accounts.ts";
import { PlatformError } from "./errors.ts";
import { RechargeReadError, rechargeReadId, type RechargeReadGateway, type RechargeReadOptions } from "./recharge-read-gateway.ts";

const queryFields = z.strictObject({ limit: z.string().regex(/^(?:[1-9][0-9]?|100)$/).optional(), cursor: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/).optional() });
const invalid = () => new PlatformError(400, "invalid_request", "充值记录查询参数无效。");
const unavailable = () => new PlatformError(503, "recharge_unavailable", "充值记录暂时不可用，请稍后重试。");

function orderPage(search: string): RechargeReadOptions {
  if (search.length > 600 || search.includes(";")) throw invalid();
  const seen = new Set<string>();
  const query: Record<string, string> = Object.create(null);
  for (const entry of search ? search.slice(1).split("&") : []) {
    const match = /^(limit|cursor)=([A-Za-z0-9_-]+)$/.exec(entry);
    if (!match || seen.has(match[1])) throw invalid();
    seen.add(match[1]);
    query[match[1]] = match[2];
  }
  const parsed = queryFields.safeParse(query);
  if (!parsed.success) throw invalid();
  return { limit: Number(parsed.data.limit ?? 25), ...(parsed.data.cursor ? { cursor: parsed.data.cursor } : {}) };
}

export async function handleRechargeReadRoute({ rest, url, request, userId, accountId, pool, gateway }: {
  rest: string; url: URL; request: Request; userId: string; accountId: string; pool: Pool; gateway: RechargeReadGateway;
}): Promise<Response | undefined> {
  const path = /^\/recharge\/orders(?:\/([^/]+))?$/.exec(rest);
  if (request.method !== "GET" || !path) return undefined;
  if (!rechargeReadId.safeParse(accountId).success || request.body || request.headers.has("transfer-encoding") ||
    request.headers.has("content-length") && request.headers.get("content-length") !== "0") throw invalid();
  const receiptId = path[1];
  if (receiptId && (!rechargeReadId.safeParse(receiptId).success || url.search)) throw invalid();
  const page = receiptId ? undefined : orderPage(url.search);
  const before = await accountFor(pool, userId, accountId, true);
  if (!before.wallet_id || before.activating) throw new PlatformError(409, "billing_account_not_ready", "请等待账务账号启用后再查看充值记录。");
  const binding = { accountId: before.id, walletId: before.wallet_id };
  let result: Awaited<ReturnType<RechargeReadGateway["list"] | RechargeReadGateway["read"]>> | undefined;
  let error: unknown;
  try { result = page ? await gateway.list(binding, page, request.signal) : await gateway.read(binding, receiptId, request.signal); }
  catch (caught) { error = caught; }
  let after;
  try { after = await accountFor(pool, userId, accountId, true); }
  catch (caught) {
    if (caught instanceof PlatformError) throw caught;
    throw unavailable();
  }
  if (after.wallet_id !== before.wallet_id || after.activating || request.signal.aborted) throw unavailable();
  if (error instanceof RechargeReadError && error.code === "invalid_request") throw invalid();
  if (receiptId && error instanceof RechargeReadError && error.code === "not_found") throw new PlatformError(404, "not_found", "充值订单不存在。");
  if (!result) throw unavailable();
  return Response.json(result, { headers: { "cache-control": "private, no-store" } });
}
