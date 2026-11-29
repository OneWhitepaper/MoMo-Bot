import { z } from "zod";
import { PlatformError } from "./errors.ts";

const providerFields = ["pid", "type", "out_trade_no", "notify_url", "return_url", "name", "money", "param", "sign", "sign_type"] as const;
const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const allZeroId = "00000000-0000-0000-0000-000000000000";
const lifetimeMs = 5 * 60_000;
const expiryFormat = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
export const rechargeCheckoutSchema = z.strictObject({
  action: z.string().max(400), expiresAt: z.string().max(30),
  fields: z.strictObject({
    pid: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
    type: z.enum(["alipay", "wxpay"]), out_trade_no: z.string().regex(/^\d{1,32}$/),
    notify_url: z.string().max(512), return_url: z.string().max(512),
    name: z.string().min(1).max(200).refine(value => value.trim().length > 0 && [...value].length <= 100 && Buffer.byteLength(value) <= 300 && !/[&=\p{Cc}\p{Cs}]/u.test(value)),
    money: z.string().regex(/^(?:0|[1-9]\d{0,6})\.\d{2}$/), param: z.string().length(36),
    sign: z.string().regex(/^[0-9a-f]{32}$/), sign_type: z.literal("MD5"),
  }),
});

export interface RechargeCheckoutBinding {
  accountId: string;
  receiptId: string;
  consoleOrigin: string;
  method: "alipay" | "wxpay";
  amountMinor: string;
}

function unavailable(): never {
  throw new PlatformError(503, "recharge_checkout_unavailable", "暂时无法继续此订单的付款。");
}

function exactHttpsOrigin(raw: string): boolean {
  const url = URL.parse(raw);
  return url?.protocol === "https:" && raw === url.origin && !/[\s;\p{Cc}]/u.test(raw);
}

function validateExpiry(expiry: string, now: Date): void {
  const timestamp = new Date(expiry);
  if (!expiryFormat.test(expiry) || !Number.isFinite(timestamp.getTime()) || !Number.isFinite(now.getTime()) ||
    timestamp.toISOString().slice(0, 19) !== expiry.slice(0, 19) || timestamp.getTime() <= now.getTime() || timestamp.getTime() - now.getTime() > lifetimeMs) unavailable();
}

const escapeValue = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");

export function renderRechargeCheckout(input: unknown, origins: ReadonlyMap<string, string>, binding: RechargeCheckoutBinding, now = new Date()): Response {
  const result = rechargeCheckoutSchema.safeParse(input);
  if (!result.success || !id.test(binding.accountId) || !id.test(binding.receiptId) || binding.accountId === allZeroId || binding.receiptId === allZeroId ||
    !exactHttpsOrigin(binding.consoleOrigin) || !/^[1-9]\d{0,8}$/.test(binding.amountMinor) || BigInt(binding.amountMinor) > 100_000_000n) unavailable();
  const { action, expiresAt, fields } = result.data;
  const target = URL.parse(action);
  const cashierOrigin = target?.origin;
  if (!cashierOrigin || !exactHttpsOrigin(cashierOrigin) || action !== `${cashierOrigin}/submit.php`) unavailable();
  const callbackOrigin = origins.get(cashierOrigin);
  if (!callbackOrigin || !exactHttpsOrigin(callbackOrigin)) unavailable();
  if (fields.return_url !== `${binding.consoleOrigin}/billing/recharge/return/${binding.accountId}/${binding.receiptId}` ||
    fields.notify_url !== `${callbackOrigin}/api/momo/payments/zpay/notify` || fields.param !== binding.receiptId || fields.type !== binding.method ||
    BigInt(fields.money.replace(".", "")) !== BigInt(binding.amountMinor)) unavailable();
  validateExpiry(expiresAt, now);

  const hiddenInputs = providerFields.map(field => `<input type="hidden" name="${field}" value="${escapeValue(fields[field])}">`).join("\n");
  const text = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>MoMo 模型充值</title></head><body><main>
<h1>确认前往收银台</h1><p>订单金额：¥${escapeValue(fields.money)}</p>
<form method="post" action="${escapeValue(action)}">
${hiddenInputs}
<button type="submit">前往支付</button>
</form></main></body></html>`;
  return new Response(text, { status: 200, headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
    "content-security-policy": `default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action ${cashierOrigin}`,
  } });
}
