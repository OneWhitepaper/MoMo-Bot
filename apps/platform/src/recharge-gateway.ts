import { z } from "zod";
import { rechargeCheckoutSchema } from "./recharge-checkout.ts";
import { readRechargeResponseJson, rechargeProtocol as wire, rechargeReadId, type RechargeReadBinding, type RechargeReadGatewayConfig, type RechargeReadOptions, type RechargeReceipt, type RechargeReceiptPage } from "./recharge-read-gateway.ts";

const base = "/internal/momo/v1/recharge/accounts/";
const quoteInput = z.strictObject({ offerId: wire.offerId, method: wire.method });
const createInput = z.strictObject({ operationId: rechargeReadId, quoteId: rechargeReadId });
const quoteWire = z.strictObject({ externalAccountId: rechargeReadId, walletId: wire.walletId, quoteId: rechargeReadId, offerId: wire.offerId,
  method: wire.method, currency: z.literal("CNY"), amountMinor: wire.amountMinor, quotaUnits: wire.quotaUnits, expiresAt: wire.utc });
const errorWire = z.strictObject({ error: z.strictObject({ code: z.enum(["invalid_request", "not_found", "operation_conflict", "open_order_exists", "quote_expired", "checkout_not_available", "recharge_unavailable"]) }), receipt: wire.receipt.optional() });
type ErrorCode = z.output<typeof errorWire>["error"]["code"];
type Bound = { externalAccountId: string; walletId: string };
export type RechargeGateway = ReturnType<typeof createRechargeGateway>;
export type RechargeQuote = Omit<z.output<typeof quoteWire>, keyof Bound>;
export type RechargeOffers = { items: z.output<typeof wire.offers>["items"] };

export class RechargeGatewayError extends Error {
  readonly code: ErrorCode;
  readonly receipt?: RechargeReceipt;
  constructor(code: ErrorCode, receipt?: RechargeReceipt) {
    super(code); this.name = "RechargeGatewayError"; this.code = code; this.receipt = receipt;
  }
}
const unavailable = () => new RechargeGatewayError("recharge_unavailable");
const invalid = () => new RechargeGatewayError("invalid_request");
function publicValue<T extends Bound>({ externalAccountId: _account, walletId: _wallet, ...value }: T): Omit<T, keyof Bound> { return value; }
function boundTo(binding: RechargeReadBinding, value: Bound): boolean { return value.externalAccountId === binding.accountId && value.walletId === binding.walletId; }

export function createRechargeGateway({ origin, serviceCredential, fixtureLoopback = false, timeoutMs = 5000 }: RechargeReadGatewayConfig) {
  const url = URL.parse(origin), bytes = Buffer.from(serviceCredential, "base64url");
  const validCredential = bytes.length === 32 && bytes.toString("base64url") === serviceCredential; bytes.fill(0);
  if (!url || url.origin !== origin || (url.protocol !== "https:" && !(fixtureLoopback && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) ||
    !validCredential || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new Error("Invalid recharge transport configuration.");
  const signalFor = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  function checkedBinding(binding: RechargeReadBinding) {
    if (!rechargeReadId.safeParse(binding.accountId).success || !wire.walletId.safeParse(binding.walletId).success) throw invalid();
  }
  async function request<T>(binding: RechargeReadBinding, path: string, schema: z.ZodType<T>, status: number, signal: AbortSignal, input?: object): Promise<T> {
    checkedBinding(binding);
    try {
      const response = await fetch(origin + base + binding.accountId + path, { method: input ? "POST" : "GET", redirect: "error", cache: "no-store", signal,
        headers: { authorization: `Bearer ${serviceCredential}`, accept: "application/json", ...(input ? { "content-type": "application/json" } : {}) }, ...(input ? { body: JSON.stringify(input) } : {}) });
      const json = await readRechargeResponseJson(response);
      if (response.status === status) {
        const parsed = schema.safeParse(json);
        if (parsed.success) return parsed.data;
      } else {
        const parsed = errorWire.safeParse(json);
        if (parsed.success) {
          const { error: { code }, receipt } = parsed.data;
          if (response.status === 404 && code === "not_found" && !receipt) throw new RechargeGatewayError(code);
          if (response.status === 400 && code === "invalid_request" && !receipt) throw invalid();
          if (response.status === 409) {
            if (code === "open_order_exists" && receipt && boundTo(binding, receipt)) throw new RechargeGatewayError(code, publicValue(receipt));
            if (["operation_conflict", "quote_expired", "checkout_not_available"].includes(code) && !receipt) throw new RechargeGatewayError(code);
          }
        }
      }
    } catch (error) {
      if (error instanceof RechargeGatewayError) throw error;
    }
    throw unavailable();
  }
  async function offers(binding: RechargeReadBinding, signal: AbortSignal): Promise<RechargeOffers> {
    const value = await request(binding, "/offers", wire.offers, 200, signal);
    if (!boundTo(binding, value) || new Set(value.items.map(item => item.offerId)).size !== value.items.length ||
      value.items.some(item => new Set(item.methods).size !== item.methods.length)) throw unavailable();
    return { items: value.items };
  }
  async function readReceipt(binding: RechargeReadBinding, path: string, status: number, signal: AbortSignal, input?: object, receiptId?: string): Promise<RechargeReceipt> {
    const value = await request(binding, path, wire.receipt, status, signal, input);
    if (!boundTo(binding, value) || receiptId && value.receiptId !== receiptId) throw unavailable();
    return publicValue(value);
  }
  return Object.freeze({
    offers: (binding: RechargeReadBinding, signal?: AbortSignal) => offers(binding, signalFor(signal)),
    async quote(binding: RechargeReadBinding, input: z.output<typeof quoteInput>, signal?: AbortSignal): Promise<RechargeQuote> {
      const parsed = quoteInput.safeParse(input); if (!parsed.success) throw invalid();
      const result = await request(binding, "/quotes", quoteWire, 201, signalFor(signal), parsed.data);
      const now = Date.now(), expiry = Date.parse(result.expiresAt);
      if (!boundTo(binding, result) || result.offerId !== input.offerId || result.method !== input.method || expiry <= now || expiry > now + 605_000) throw unavailable();
      return publicValue(result);
    },
    async create(binding: RechargeReadBinding, input: z.output<typeof createInput>, signal?: AbortSignal): Promise<RechargeReceipt> {
      const parsed = createInput.safeParse(input); if (!parsed.success) throw invalid();
      return readReceipt(binding, "/orders", 201, signalFor(signal), parsed.data);
    },
    async operation(binding: RechargeReadBinding, operationId: string, signal?: AbortSignal): Promise<RechargeReceipt | null> {
      if (!rechargeReadId.safeParse(operationId).success) throw invalid();
      const deadline = signalFor(signal);
      try { return await readReceipt(binding, `/operations/${operationId}`, 200, deadline); }
      catch (error) {
        if (!(error instanceof RechargeGatewayError) || error.code !== "not_found") throw error;
        try { await offers(binding, deadline); } catch { throw unavailable(); }
        return null;
      }
    },
    async read(binding: RechargeReadBinding, receiptId: string, signal?: AbortSignal): Promise<RechargeReceipt> {
      if (!rechargeReadId.safeParse(receiptId).success) throw invalid();
      const deadline = signalFor(signal);
      try { return await readReceipt(binding, `/orders/${receiptId}`, 200, deadline, undefined, receiptId); }
      catch (error) {
        if (error instanceof RechargeGatewayError && error.code === "not_found") {
          try { await offers(binding, deadline); } catch { throw unavailable(); }
        }
        throw error;
      }
    },
    async list(binding: RechargeReadBinding, { limit, cursor }: RechargeReadOptions, signal?: AbortSignal): Promise<RechargeReceiptPage> {
      const position = cursor === undefined ? null : wire.cursorPosition(cursor, binding.accountId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50 || cursor !== undefined && !position) throw invalid();
      const query = new URLSearchParams({ limit: String(limit), ...(cursor ? { cursor } : {}) }), deadline = signalFor(signal);
      const page = await request(binding, `/orders?${query}`, wire.page, 200, deadline);
      if (page.items.length > limit) throw unavailable();
      let previous = position;
      const ids = new Set<string>();
      for (const item of page.items) {
        if (!boundTo(binding, item) || ids.has(item.receiptId) || previous && !wire.olderThan(item, previous)) throw unavailable();
        ids.add(item.receiptId); previous = item;
      }
      if (page.nextCursor !== null) {
        const next = wire.cursorPosition(page.nextCursor, binding.accountId), last = page.items.at(-1);
        if (!next || !last || next.receiptId !== last.receiptId || wire.olderThan(next, last) || wire.olderThan(last, next)) throw unavailable();
      }
      if (!page.items.length) await offers(binding, deadline);
      return { items: page.items.map(item => publicValue(item)), nextCursor: page.nextCursor };
    },
    async checkout(binding: RechargeReadBinding, receiptId: string, signal?: AbortSignal): Promise<z.output<typeof rechargeCheckoutSchema>> {
      if (!rechargeReadId.safeParse(receiptId).success) throw invalid();
      const form = await request(binding, `/orders/${receiptId}/checkout`, rechargeCheckoutSchema, 200, signalFor(signal), {});
      if (form.fields.param !== receiptId) throw unavailable();
      return form;
    },
  });
}
