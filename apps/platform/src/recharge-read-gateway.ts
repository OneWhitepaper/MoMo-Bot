import { z } from "zod";

const prefix = "/internal/momo/v1/recharge/accounts/";
const maxBytes = 64 * 1024;
export const rechargeReadId = z.string().length(36).regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  .refine(value => value !== "00000000-0000-0000-0000-000000000000");
const walletId = z.string().regex(/^[1-9][0-9]{0,18}$/);
const amountMinor = z.string().regex(/^[1-9][0-9]{0,8}$/).refine(value => BigInt(value) <= 100_000_000n);
const recordedMinor = z.string().regex(/^(?:0|[1-9][0-9]{0,8})$/);
const quotaUnits = z.string().regex(/^[1-9][0-9]{0,15}$/).refine(value => BigInt(value) <= 9_007_199_254_740_991n);
const method = z.enum(["alipay", "wxpay"]);
const offerId = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/);
const utc = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/)
  .refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19));
const boundFields = { externalAccountId: rechargeReadId, walletId };
const receiptWire = z.strictObject({ ...boundFields, receiptId: rechargeReadId, offerId, method, currency: z.literal("CNY"), amountMinor, quotaUnits,
  state: z.enum(["awaiting_payment", "checking_payment", "paid_credit_pending", "credited", "closed_unpaid", "closed_without_credit"]),
  createdAt: utc, paidAt: utc.nullable(), creditedAt: utc.nullable(), canResume: z.boolean(),
  resolution: z.enum(["none", "under_review", "funds_return_recorded", "dispute_loss_recorded", "resolved_no_return"]),
  recovery: z.enum(["not_required", "review_required", "due", "recovered", "written_off"]), recordedReturnMinor: recordedMinor,
}).refine(({ state, paidAt, creditedAt, canResume, resolution, recovery, amountMinor, recordedReturnMinor }) => {
  const recordedLoss = resolution === "funds_return_recorded" || resolution === "dispute_loss_recorded";
  if (recordedLoss !== (recordedReturnMinor !== "0") || BigInt(recordedReturnMinor) > BigInt(amountMinor)) return false;
  if ((state === "awaiting_payment" || state === "closed_unpaid") && (paidAt || creditedAt)) return false;
  if (state === "credited" && (!paidAt || !creditedAt)) return false;
  if (state === "paid_credit_pending" && (!paidAt || creditedAt)) return false;
  if (state === "closed_without_credit" && (!paidAt || creditedAt || !recordedLoss || recordedReturnMinor !== amountMinor)) return false;
  return !canResume || (state === "awaiting_payment" || state === "checking_payment") && !paidAt && !creditedAt
    && (resolution === "none" || resolution === "resolved_no_return") && recovery === "not_required";
});
const wireCursor = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const pageWire = z.strictObject({ items: z.array(receiptWire).max(50), nextCursor: wireCursor.nullable() });
const offersWire = z.strictObject({ ...boundFields, items: z.array(z.strictObject({ offerId, methods: z.array(method).min(1).max(2),
  currency: z.literal("CNY"), amountMinor, quotaUnits })).max(50) });
const errorWire = z.strictObject({ error: z.strictObject({ code: z.string() }) });

type BoundReceipt = z.output<typeof receiptWire>;
export type RechargeReceipt = Omit<BoundReceipt, keyof typeof boundFields>;
export interface RechargeReceiptPage { items: RechargeReceipt[]; nextCursor: string | null }
export interface RechargeReadBinding { accountId: string; walletId: string }
export interface RechargeReadOptions { limit: number; cursor?: string }
export interface RechargeReadGatewayConfig { origin: string; serviceCredential: string; fixtureLoopback?: boolean; timeoutMs?: number }
export type RechargeReadGateway = ReturnType<typeof createRechargeReadGateway>;

type ReadErrorCode = "invalid_request" | "not_found" | "recharge_unavailable";
export class RechargeReadError extends Error {
  readonly code: ReadErrorCode;
  constructor(code: ReadErrorCode) {
    super(code);
    this.name = "RechargeReadError";
    this.code = code;
  }
}

function unavailable(): never { throw new RechargeReadError("recharge_unavailable"); }
function invalid(): never { throw new RechargeReadError("invalid_request"); }

type PagePosition = Pick<RechargeReceipt, "createdAt" | "receiptId">;
function cursorPosition(cursor: string, accountId: string): PagePosition | null {
  if (!wireCursor.safeParse(cursor).success) return null;
  const bytes = Buffer.from(cursor, "base64url");
  if (bytes.toString("base64url") !== cursor) return null;
  const [account, createdAt, receiptId, ...unexpected] = bytes.toString("utf8").split("|");
  if (unexpected.length || account !== accountId || !utc.safeParse(createdAt).success || !rechargeReadId.safeParse(receiptId).success) return null;
  if (createdAt.includes(".") && createdAt.endsWith("0Z")) return null;
  return { createdAt, receiptId };
}

function orderedTime(value: string): string {
  return value.slice(0, 19) + value.slice(19, -1).replace(".", "").padEnd(9, "0");
}

function olderThan(item: PagePosition, prior: PagePosition): boolean {
  const time = orderedTime(item.createdAt), priorTime = orderedTime(prior.createdAt);
  return time < priorTime || time === priorTime && item.receiptId < prior.receiptId;
}

function bindingMatches(target: RechargeReadBinding, value: z.output<typeof offersWire> | BoundReceipt): boolean {
  return value.externalAccountId === target.accountId && value.walletId === target.walletId;
}

function publicReceipt({ externalAccountId: _account, walletId: _wallet, ...receipt }: BoundReceipt): RechargeReceipt {
  return { ...receipt, canResume: false };
}

function parseReadJson(text: string): unknown {
  let cursor = 0;
  function space() { while (/[\t\r\n ]/.test(text[cursor] ?? "")) cursor++; }
  function word(): string {
    if (text[cursor] !== '"') unavailable();
    const start = cursor++;
    while (cursor < text.length) {
      const character = text[cursor++];
      if (character === '"') return JSON.parse(text.slice(start, cursor)) as string;
      if (character === "\\") cursor++;
    }
    return unavailable();
  }
  function scan(depth: number): void {
    if (depth > 8) unavailable();
    space();
    const character = text[cursor];
    if (character === '"') { word(); return; }
    if (character !== "{" && character !== "[") {
      const start = cursor;
      while (cursor < text.length && !/[\t\r\n ,}\]]/.test(text[cursor]!)) cursor++;
      if (start === cursor) unavailable();
      return;
    }
    cursor++;
    const closing = character === "{" ? "}" : "]";
    const keys = character === "{" ? new Set<string>() : null;
    space();
    if (text[cursor] === closing) { cursor++; return; }
    for (;;) {
      if (keys) {
        const key = word();
        if (keys.has(key)) unavailable();
        keys.add(key);
        space();
        if (text[cursor++] !== ":") unavailable();
      }
      scan(depth + 1);
      space();
      if (text[cursor] === closing) { cursor++; return; }
      if (text[cursor++] !== ",") unavailable();
      space();
    }
  }
  scan(0);
  space();
  if (cursor !== text.length) unavailable();
  return JSON.parse(text);
}

export async function readRechargeResponseJson(response: Response): Promise<unknown> {
  const mediaType = /^application\/json(?:\s*;\s*charset\s*=\s*utf-8)?$/i;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const reader = response.body?.getReader();
  if (!reader) unavailable();
  let size = 0, text = "";
  try {
    if (!mediaType.test(response.headers.get("content-type") ?? "") || Number(response.headers.get("content-length")) > maxBytes) unavailable();
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return parseReadJson(text + decoder.decode());
      size += chunk.value.byteLength;
      if (size > maxBytes) unavailable();
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function createRechargeReadGateway({ origin, serviceCredential, fixtureLoopback = false, timeoutMs = 5000 }: RechargeReadGatewayConfig) {
  const url = URL.parse(origin);
  if (!url || url.origin !== origin || (url.protocol !== "https:" && !(fixtureLoopback && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw new Error("Recharge read origin must use exact HTTPS or an explicit loopback fixture.");
  }
  const credential = Buffer.from(serviceCredential, "base64url");
  const validCredential = credential.length === 32 && credential.toString("base64url") === serviceCredential;
  credential.fill(0);
  if (!validCredential || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new Error("Invalid recharge read transport configuration.");

  function signalFor(signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(timeoutMs);
    return signal ? AbortSignal.any([deadline, signal]) : deadline;
  }

  async function request<T>(path: string, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    try {
      const response = await fetch(`${origin}${prefix}${path}`, { method: "GET", redirect: "error", cache: "no-store", signal,
        headers: { authorization: `Bearer ${serviceCredential}`, accept: "application/json" } });
      const wire = await readRechargeResponseJson(response);
      if (response.status === 200) {
        const parsed = schema.safeParse(wire);
        if (parsed.success) return parsed.data;
      } else {
        const parsed = errorWire.safeParse(wire);
        if (parsed.success && response.status === 400 && parsed.data.error.code === "invalid_request") invalid();
        if (parsed.success && response.status === 404 && parsed.data.error.code === "not_found") throw new RechargeReadError("not_found");
      }
    } catch (error) {
      if (error instanceof RechargeReadError) throw error;
    }
    return unavailable();
  }

  function validateBinding(binding: RechargeReadBinding): void {
    if (!rechargeReadId.safeParse(binding.accountId).success || !walletId.safeParse(binding.walletId).success) unavailable();
  }

  async function verifyWallet(binding: RechargeReadBinding, signal: AbortSignal): Promise<void> {
    try {
      if (bindingMatches(binding, await request(`${binding.accountId}/offers`, offersWire, signal))) return;
    } catch {
      unavailable();
    }
    unavailable();
  }

  return Object.freeze({
    async list(binding: RechargeReadBinding, { limit, cursor }: RechargeReadOptions, signal?: AbortSignal): Promise<RechargeReceiptPage> {
      validateBinding(binding);
      const position = cursor === undefined ? null : cursorPosition(cursor, binding.accountId);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || cursor !== undefined && !position) invalid();
      const query = new URLSearchParams({ limit: String(limit) });
      if (cursor !== undefined) query.set("cursor", cursor);
      const scopedSignal = signalFor(signal);
      let page: z.output<typeof pageWire>;
      try { page = await request(`${binding.accountId}/orders?${query}`, pageWire, scopedSignal); }
      catch (error) {
        if (error instanceof RechargeReadError && error.code === "invalid_request") invalid();
        return unavailable();
      }
      if (page.items.length > limit) unavailable();
      let prior = position;
      const receiptIds = new Set<string>();
      for (const item of page.items) {
        if (!bindingMatches(binding, item) || receiptIds.has(item.receiptId) || prior && !olderThan(item, prior)) unavailable();
        receiptIds.add(item.receiptId);
        prior = item;
      }
      if (page.nextCursor !== null) {
        const next = cursorPosition(page.nextCursor, binding.accountId);
        const last = page.items.at(-1);
        if (!next || !last || next.receiptId !== last.receiptId || orderedTime(next.createdAt) !== orderedTime(last.createdAt)) unavailable();
      }
      if (page.items.length === 0) await verifyWallet(binding, scopedSignal);
      return { items: page.items.map(publicReceipt), nextCursor: page.nextCursor };
    },
    async read(binding: RechargeReadBinding, receiptId: string, signal?: AbortSignal): Promise<RechargeReceipt> {
      validateBinding(binding);
      if (!rechargeReadId.safeParse(receiptId).success) invalid();
      const scopedSignal = signalFor(signal);
      try {
        const receipt = await request(`${binding.accountId}/orders/${receiptId}`, receiptWire, scopedSignal);
        if (!bindingMatches(binding, receipt) || receipt.receiptId !== receiptId) return unavailable();
        return publicReceipt(receipt);
      } catch (error) {
        if (error instanceof RechargeReadError && error.code === "not_found") {
          await verifyWallet(binding, scopedSignal);
          throw error;
        }
        return unavailable();
      }
    },
  });
}

export const rechargeProtocol = { receipt: receiptWire, offers: offersWire, page: pageWire, walletId, method, offerId, amountMinor, quotaUnits, utc, cursorPosition, olderThan };
