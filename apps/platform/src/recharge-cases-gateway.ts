import { z } from "zod";
import { rechargeCaseActionInput, rechargeCaseSchema, rechargeCaseState, rechargeOpenCaseInput, rechargeOperatorId, rechargeAttentionReason } from "./recharge-case-schema.ts";
import { readRechargeResponseJson, rechargeProtocol as wire, rechargeReadId, type RechargeReadBinding, type RechargeReadGatewayConfig } from "./recharge-read-gateway.ts";

const base = "/internal/momo/v1/recharge";
const openInput = rechargeOpenCaseInput.extend({ operatorId: rechargeOperatorId });
const actionInput = rechargeCaseActionInput.extend({ operatorId: rechargeOperatorId });
const cursorSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u);
const caseList = z.strictObject({ items: z.array(rechargeCaseSchema).max(2) });
const casePage = z.strictObject({ items: z.array(z.strictObject({ receipt: wire.receipt, case: rechargeCaseSchema })).max(20), nextCursor: cursorSchema.nullable() });
const attentionPage = z.strictObject({ items: z.array(z.strictObject({ receipt: wire.receipt, reason: rechargeAttentionReason, since: wire.utc, lastVerifiedAt: wire.utc.nullable() })).max(20), nextCursor: cursorSchema.nullable() });
const errorSchema = z.strictObject({ error: z.strictObject({ code: z.enum(["invalid_request", "not_found", "operation_conflict", "state_conflict", "recharge_unavailable"]) }) });
type ErrorCode = z.output<typeof errorSchema>["error"]["code"];
export type RechargeCaseGateway = ReturnType<typeof createRechargeCaseGateway>;
export class RechargeCaseGatewayError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) { super(code); this.name = "RechargeCaseGatewayError"; this.code = code; }
}
const invalid = () => new RechargeCaseGatewayError("invalid_request");
const unavailable = () => new RechargeCaseGatewayError("recharge_unavailable");
const checked = <T>(schema: z.ZodType<T>, input: unknown): T => { const parsed = schema.safeParse(input); if (!parsed.success) throw invalid(); return parsed.data; };
type PageOptions = { limit: number; cursor?: string; state?: z.output<typeof rechargeCaseState> };
type Position = { at: string; id: string };
function cursorPosition(value: string, kind: "cases" | "attention", filter: string): Position | null {
  if (!cursorSchema.safeParse(value).success) return null;
  const raw = Buffer.from(value, "base64url");
  const [cursorKind, cursorFilter, at, id, ...rest] = raw.toString("utf8").split("|");
  if (raw.toString("base64url") !== value || rest.length || cursorKind !== kind || (kind === "cases" ? cursorFilter !== filter : !rechargeAttentionReason.safeParse(cursorFilter).success) ||
    !wire.utc.safeParse(at).success || Number(at.slice(0, 4)) === 0 || at.includes(".") && at.endsWith("0Z") || !rechargeReadId.safeParse(id).success) return null;
  return { at, id };
}
function query(kind: "cases" | "attention", input: PageOptions) {
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50 || input.state !== undefined && (kind !== "cases" || !rechargeCaseState.safeParse(input.state).success)) throw invalid();
  const position = input.cursor ? cursorPosition(input.cursor, kind, input.state ?? "") : null;
  if (input.cursor !== undefined && !position) throw invalid();
  const search = new URLSearchParams({ limit: String(input.limit) });
  if (input.state) search.set("state", input.state);
  if (input.cursor) search.set("cursor", input.cursor);
  return { search, position };
}
function older(item: Position, prior: Position) {
  const time = (value: string) => value.slice(0, 19) + value.slice(19, -1).replace(".", "").padEnd(9, "0");
  return time(item.at) < time(prior.at) || time(item.at) === time(prior.at) && item.id < prior.id;
}
function checkPage(kind: "cases" | "attention", input: PageOptions, next: string | null, positions: Position[], before: Position | null) {
  if (positions.length > input.limit || new Set(positions.map(item => item.id)).size !== positions.length) throw unavailable();
  let previous = before;
  for (const position of positions) { if (previous && !older(position, previous)) throw unavailable(); previous = position; }
  if (next) {
    const position = cursorPosition(next, kind, input.state ?? "");
    if (!position || !previous || !positions.length || position.id !== previous.id || position.at !== previous.at) throw unavailable();
  }
}

export function createRechargeCaseGateway({ origin, serviceCredential, fixtureLoopback = false, timeoutMs = 5000 }: RechargeReadGatewayConfig) {
  const url = URL.parse(origin), bytes = Buffer.from(serviceCredential, "base64url");
  const validCredential = bytes.length === 32 && bytes.toString("base64url") === serviceCredential; bytes.fill(0);
  if (!url || url.origin !== origin || (url.protocol !== "https:" && !(fixtureLoopback && url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) ||
    !validCredential || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000) throw new Error("Invalid recharge support transport configuration.");
  const signalFor = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  async function request<T>(path: string, schema: z.ZodType<T>, status: number, signal: AbortSignal, input?: object): Promise<T> {
    try {
      const response = await fetch(origin + base + path, { method: input ? "POST" : "GET", redirect: "error", cache: "no-store", signal,
        headers: { authorization: `Bearer ${serviceCredential}`, accept: "application/json", ...(input ? { "content-type": "application/json" } : {}) }, ...(input ? { body: JSON.stringify(input) } : {}) });
      const value = await readRechargeResponseJson(response);
      if (response.status === status) { const parsed = schema.safeParse(value); if (parsed.success) return parsed.data; }
      else {
        const parsed = errorSchema.safeParse(value);
        if (parsed.success) {
          const code = parsed.data.error.code;
          if (response.status === 400 && code === "invalid_request" || response.status === 404 && code === "not_found" || response.status === 409 && ["operation_conflict", "state_conflict"].includes(code)) throw new RechargeCaseGatewayError(code);
        }
      }
    } catch (error) { if (error instanceof RechargeCaseGatewayError) throw error; }
    throw unavailable();
  }
  async function checkBinding(binding: RechargeReadBinding, receiptId: string, signal: AbortSignal) {
    checked(rechargeReadId, binding.accountId); checked(wire.walletId, binding.walletId); checked(rechargeReadId, receiptId);
    const receipt = await request(`/accounts/${binding.accountId}/orders/${receiptId}`, wire.receipt, 200, signal);
    if (receipt.externalAccountId !== binding.accountId || receipt.walletId !== binding.walletId || receipt.receiptId !== receiptId) throw unavailable();
  }
  return Object.freeze({
    async cases(binding: RechargeReadBinding, receiptId: string, signal?: AbortSignal) {
      const deadline = signalFor(signal); await checkBinding(binding, receiptId, deadline);
      const page = await request(`/accounts/${binding.accountId}/orders/${receiptId}/cases`, caseList, 200, deadline);
      if (page.items.some(item => item.receiptId !== receiptId) || new Set(page.items.map(item => item.caseId)).size !== page.items.length || new Set(page.items.map(item => item.kind)).size !== page.items.length) throw unavailable();
      return page;
    },
    async openCase(binding: RechargeReadBinding, receiptId: string, input: z.input<typeof openInput>, signal?: AbortSignal) {
      const parsed = checked(openInput, input), deadline = signalFor(signal); await checkBinding(binding, receiptId, deadline);
      const result = await request(`/accounts/${binding.accountId}/orders/${receiptId}/cases`, rechargeCaseSchema, 201, deadline, parsed);
      if (result.receiptId !== receiptId || result.kind !== parsed.kind) throw unavailable();
      return result;
    },
    async actOnCase(binding: RechargeReadBinding, receiptId: string, caseId: string, input: z.input<typeof actionInput>, signal?: AbortSignal) {
      checked(rechargeReadId, caseId); const parsed = checked(actionInput, input), deadline = signalFor(signal); await checkBinding(binding, receiptId, deadline);
      const result = await request(`/accounts/${binding.accountId}/orders/${receiptId}/cases/${caseId}/actions`, rechargeCaseSchema, 200, deadline, parsed);
      if (result.receiptId !== receiptId || result.caseId !== caseId) throw unavailable();
      return result;
    },
    async caseQueue(input: PageOptions, signal?: AbortSignal) {
      const { search, position } = query("cases", input);
      const page = await request(`/cases?${search}`, casePage, 200, signalFor(signal));
      if (page.items.some(item => item.case.receiptId !== item.receipt.receiptId || input.state && item.case.state !== input.state)) throw unavailable();
      checkPage("cases", input, page.nextCursor, page.items.map(item => ({ at: item.case.updatedAt, id: item.case.caseId })), position);
      return page;
    },
    async attentionQueue(input: Omit<PageOptions, "state">, signal?: AbortSignal) {
      const { search, position } = query("attention", input);
      const page = await request(`/attention?${search}`, attentionPage, 200, signalFor(signal));
      checkPage("attention", input, page.nextCursor, page.items.map(item => ({ at: item.since, id: item.receipt.receiptId })), position);
      return page;
    },
  });
}
