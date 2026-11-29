import type { Pool } from "pg";
import type { BillingModelPrice } from "@momo/platform-contracts";
import { accountFor } from "./billing-accounts.ts";
import type { AccountRow } from "./billing-accounts.ts";
import { PlatformError } from "./errors.ts";
import { nativePricingModelId, NewApiGatewayError } from "./new-api-gateway.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";

const pricingUnavailable = () => new PlatformError(503, "model_pricing_unavailable", "模型价格说明暂时不可用，请稍后重试。");
const pricingAccountNotReady = () => new PlatformError(409, "billing_account_not_ready", "请等待账务账号启用后再查看价格说明。");

function pricingModel(url: URL): string {
  const raw = url.search.slice(1);
  const parts = raw.split("&");
  if (raw.length > 2048 || raw.includes(";") || parts.length !== 1) throw new PlatformError(400, "invalid_request", "模型参数无效。");
  try {
    const separator = parts[0].indexOf("=");
    const name = decodeURIComponent(parts[0].slice(0, separator).replaceAll("+", " "));
    const value = decodeURIComponent(parts[0].slice(separator + 1).replaceAll("+", " "));
    if (separator < 0 || name !== "model" || !nativePricingModelId.safeParse(value).success) throw new Error();
    return value;
  } catch {
    throw new PlatformError(400, "invalid_request", "模型参数无效。");
  }
}

async function readBoundModelPrice(gateway: NewApiGateway, account: AccountRow, modelId: string, signal: AbortSignal): Promise<{ kind: "price"; price: BillingModelPrice } | { kind: "missing_model" }> {
  try {
    const wire = await gateway.readModelPrice(account.id, modelId, signal);
    if (wire.binding.externalAccountId !== account.id || wire.binding.walletId !== account.wallet_id || wire.price.modelId !== modelId) throw pricingUnavailable();
    return { kind: "price", price: wire.price };
  } catch (error) {
    if (error instanceof NewApiGatewayError && error.code === "model_price_not_found") return { kind: "missing_model" };
    throw pricingUnavailable();
  }
}

export async function billingModelPrice({ pool, userId, accountId, url, request, gateway }: {
  pool: Pool; userId: string; accountId: string; url: URL; request: Request; gateway?: NewApiGateway;
}): Promise<Response> {
  const modelId = pricingModel(url);
  if (request.body || (request.headers.has("content-length") && request.headers.get("content-length") !== "0") || request.headers.has("transfer-encoding")) {
    throw new PlatformError(400, "invalid_request", "模型参数无效。");
  }
  try {
    const before = await accountFor(pool, userId, accountId, false);
    if (!gateway) throw pricingUnavailable();
    if (!before.wallet_id || before.activating) throw pricingAccountNotReady();
    const outcome = await readBoundModelPrice(gateway, before, modelId, request.signal);
    const after = await accountFor(pool, userId, accountId, false);
    if (after.wallet_id !== before.wallet_id || after.activating) throw pricingUnavailable();
    if (outcome.kind === "missing_model") throw new PlatformError(404, "model_price_not_found", "该账户不再提供此模型");
    return Response.json(outcome.price, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw pricingUnavailable();
  }
}
