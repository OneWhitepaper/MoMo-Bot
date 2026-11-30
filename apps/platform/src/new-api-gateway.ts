import { constants, publicEncrypt } from "node:crypto";
import { z } from "zod";
import type { BillingModelPrice } from "@momo/platform-contracts";

const prefix = "/internal/momo/v1";
const responseLimit = 1024 * 1024;
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/);
const resourceId = z.string().regex(/^[1-9]\d*$/);
const nativeQuota = z.string().regex(/^-?\d+$/);
const quotaSource = z.enum(["native_cache", "persisted"]);
const positiveQuota = z.string().regex(/^[1-9]\d*$/);
const quotaPerUnit = z.string().regex(/^\d+(?:\.\d+)?$/).refine(value => /[1-9]/.test(value));
const seconds = z.number().int().min(0).max(253402300799);
const model = z.string().min(1);

export const nativePricingModelId = z.string().refine(value => value.length > 0 && Buffer.byteLength(value) <= 255
  && !/[\p{Surrogate}\p{Cc},*]/u.test(value) && !/^\p{White_Space}|\p{White_Space}$/u.test(value));
const priceDecimal = z.string().max(48).regex(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/).refine(value => !/\s/u.test(value));
const priceCategory = z.enum(["input", "output", "cache_read", "cache_write", "cache_write_1h", "cache_write_12h",
  "image_input", "image_cache_read", "image_output", "audio_input", "audio_output"]);
const includedCategory = z.enum(["cache_read", "cache_write", "cache_write_1h", "cache_write_12h", "image_input", "image_cache_read", "audio_input"]);
const priceDependency = z.enum(["context_length", "request", "time", "quantity", "usage_category", "route", "other"]);
const priceReason = z.enum(["unconfigured", "invalid_rate", "unverified_route", "unrecognized_rule"]);
const contextBound = z.strictObject({ operator: z.enum(["lt", "lte", "gt", "gte", "eq"]), tokens: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
const priceSnapshot = z.strictObject({
  source: z.literal("gateway_model_pricing"),
  version: z.string().length(64).regex(/^[a-f0-9]+$/),
  observed_at: z.string().length(24).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
    .refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value),
});
const priceBase = { model_id: nativePricingModelId, snapshot: priceSnapshot };
const empty = z.tuple([]);
const tokenPriceWire = z.strictObject({
  ...priceBase, kind: z.literal("fixed_tokens"), currency: z.literal("USD"), group_multiplier: priceDecimal,
  rates: z.array(z.strictObject({ category: priceCategory, unit: z.literal("per_million_tokens"), amount: priceDecimal })).min(2).max(11),
  included_in_input: z.array(includedCategory).max(7), dependencies: empty, context_bounds: empty, reason: z.null(),
}).refine(value => {
  const categories = value.rates.map(rate => rate.category);
  return new Set(categories).size === categories.length && categories.includes("input") && categories.includes("output")
    && new Set(value.included_in_input).size === value.included_in_input.length
    && value.included_in_input.every(category => !categories.includes(category));
});
const requestPriceWire = z.strictObject({
  ...priceBase, kind: z.literal("fixed_request"), currency: z.literal("USD"), group_multiplier: priceDecimal,
  rates: z.tuple([z.strictObject({ category: z.literal("request"), unit: z.literal("per_request"), amount: priceDecimal })]),
  included_in_input: empty, dependencies: empty, context_bounds: empty, reason: z.null(),
});
const dynamicPriceWire = z.strictObject({
  ...priceBase, kind: z.literal("dynamic"), currency: z.literal("USD").nullable(), group_multiplier: priceDecimal.nullable(),
  rates: empty, included_in_input: empty, dependencies: z.array(priceDependency).min(1).max(7),
  context_bounds: z.array(contextBound).max(4), reason: z.null(),
}).refine(value => new Set(value.dependencies).size === value.dependencies.length
  && (value.context_bounds.length === 0 || value.dependencies.includes("context_length"))
  && new Set(value.context_bounds.map(bound => bound.operator + ":" + bound.tokens)).size === value.context_bounds.length);
const unknownPriceWire = z.strictObject({
  ...priceBase, kind: z.literal("unknown"), currency: z.null(), group_multiplier: priceDecimal.nullable(),
  rates: empty, included_in_input: empty, dependencies: empty, context_bounds: empty, reason: priceReason,
});
const priceWire = z.discriminatedUnion("kind", [tokenPriceWire, requestPriceWire, dynamicPriceWire, unknownPriceWire]);

function publicModelPrice(value: z.output<typeof priceWire>): BillingModelPrice {
  const base = { modelId: value.model_id, snapshot: { source: value.snapshot.source, version: value.snapshot.version, observedAt: value.snapshot.observed_at } };
  switch (value.kind) {
    case "fixed_tokens":
      return { ...base, kind: value.kind, currency: value.currency, groupMultiplier: value.group_multiplier, rates: value.rates,
        includedInInput: value.included_in_input, dependencies: value.dependencies, contextBounds: value.context_bounds, reason: value.reason };
    case "fixed_request":
      return { ...base, kind: value.kind, currency: value.currency, groupMultiplier: value.group_multiplier, rates: value.rates,
        includedInInput: value.included_in_input, dependencies: value.dependencies, contextBounds: value.context_bounds, reason: value.reason };
    case "dynamic":
      return { ...base, kind: value.kind, currency: value.currency, groupMultiplier: value.group_multiplier, rates: value.rates,
        includedInInput: value.included_in_input, dependencies: value.dependencies, contextBounds: value.context_bounds, reason: value.reason };
    case "unknown":
      return { ...base, kind: value.kind, currency: value.currency, groupMultiplier: value.group_multiplier, rates: value.rates,
        includedInInput: value.included_in_input, dependencies: value.dependencies, contextBounds: value.context_bounds, reason: value.reason };
  }
}

const modelPriceWire = z.strictObject({
  binding: z.strictObject({
    external_account_id: identifier.refine(value => !/\s/u.test(value)),
    wallet_id: resourceId.refine(value => !/\s/u.test(value)),
  }).transform(value => ({ externalAccountId: value.external_account_id, walletId: value.wallet_id })),
  price: priceWire.transform(publicModelPrice),
});

const walletWire = z.object({
  external_account_id: identifier,
  wallet_id: resourceId,
  quota: nativeQuota,
  quota_source: quotaSource,
  used_quota: nativeQuota,
  used_quota_source: z.literal("persisted"),
  quota_per_unit: quotaPerUnit,
}).transform(value => ({
  externalAccountId: value.external_account_id,
  walletId: value.wallet_id,
  quota: value.quota,
  quotaSource: value.quota_source,
  usedQuota: value.used_quota,
  usedQuotaSource: value.used_quota_source,
  quotaPerUnit: value.quota_per_unit,
}));

const keyWire = z.object({
  key_id: resourceId,
  external_account_id: identifier,
  name: z.string(),
  models: z.array(model),
  created_at: seconds,
  expires_at: seconds,
  remaining_quota: nativeQuota,
  quota_source: quotaSource,
  used_quota: nativeQuota,
  used_quota_source: quotaSource,
  status: z.enum(["active", "inactive", "revocation_pending", "revoked"]),
}).transform(value => ({
  keyId: value.key_id,
  externalAccountId: value.external_account_id,
  name: value.name,
  models: value.models,
  createdAt: value.created_at,
  expiresAt: value.expires_at,
  remainingQuota: value.remaining_quota,
  quotaSource: value.quota_source,
  usedQuota: value.used_quota,
  usedQuotaSource: value.used_quota_source,
  status: value.status,
}));

const operationWire = z.object({
  operation_id: identifier,
  kind: z.enum(["account_create", "key_create"]),
  status: z.literal("succeeded"),
  external_account_id: identifier,
  resource_id: resourceId,
  delivery_status: z.enum(["pending", "acknowledged", "unavailable"]).optional(),
}).transform(value => ({
  operationId: value.operation_id,
  kind: value.kind,
  status: value.status,
  externalAccountId: value.external_account_id,
  resourceId: value.resource_id,
  ...(value.delivery_status ? { deliveryStatus: value.delivery_status } : {}),
}));

const deliveryWire = z.object({
  key_id: resourceId,
  secret: z.string().regex(/^sk-[A-Za-z0-9_-]+$/),
  expires_at: seconds,
}).transform(value => ({ keyId: value.key_id, secret: value.secret, expiresAt: value.expires_at }));

const usageWire = z.object({
  id: z.string().min(1),
  model,
  created_at: seconds,
  quota: nativeQuota,
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  request_id: z.string(),
}).transform(value => ({
  id: value.id,
  model: value.model,
  createdAt: value.created_at,
  quota: value.quota,
  promptTokens: value.prompt_tokens,
  completionTokens: value.completion_tokens,
  requestId: value.request_id,
}));

function pageWire<T>(item: z.ZodType<T>) {
  return z.object({ items: z.array(item).max(100), next_cursor: z.string() }).transform(value => ({
    items: value.items,
    nextCursor: value.next_cursor || null,
  }));
}

const modelPageWire = pageWire(z.object({ id: model }));
const keyPageWire = pageWire(keyWire);
const usagePageWire = pageWire(usageWire);

const knownErrors = {
  invalid_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  model_price_not_found: 404,
  operation_conflict: 409,
  key_limit_reached: 409,
  replacement_not_ready: 409,
  delivery_unavailable: 410,
  body_too_large: 413,
  unsupported_media_type: 415,
  invalid_model: 422,
  unavailable: 503,
  revocation_pending: 503,
  usage_unavailable: 503,
  identity_conflict: 409,
  username_conflict: 409,
  invalid_username: 400,
  identity_restricted: 403,
  invalid_credentials: 401,
  additional_verification_required: 403,
  rate_limited: 429,
} as const;

export type NewApiGatewayErrorCode = keyof typeof knownErrors;
export class NewApiGatewayError extends Error {
  readonly code: NewApiGatewayErrorCode;

  constructor(code: NewApiGatewayErrorCode) {
    super(code);
    this.name = "NewApiGatewayError";
    this.code = code;
  }
}

const errorWire = z.object({ error: z.object({ code: z.string() }) });

function responseError(status: number, body: unknown): NewApiGatewayError {
  const parsed = errorWire.safeParse(body);
  const code = parsed.success ? parsed.data.error.code : "";
  if (Object.hasOwn(knownErrors, code) && knownErrors[code as NewApiGatewayErrorCode] === status) {
    return new NewApiGatewayError(code as NewApiGatewayErrorCode);
  }
  return new NewApiGatewayError("unavailable");
}

export interface NewApiGatewayConfig {
  origin: string;
  serviceCredential: string;
  relayOrigin?: string;
  timeoutMs?: number;
}

function gatewayOrigin(value: string): string {
  const url = URL.parse(value);
  const loopback = url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!url || url.origin !== value || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error("Gateway origin must be an exact HTTPS origin or a loopback HTTP origin.");
  }
  return url.origin;
}

async function limitedJson(response: Response, byteLimit = responseLimit): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await reader?.cancel();
    throw new NewApiGatewayError("unavailable");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(text + decoder.decode());
      size += chunk.value.byteLength;
      if (size > byteLimit) throw new NewApiGatewayError("unavailable");
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

interface PageOptions {
  limit?: number;
  cursor?: string;
}

interface CreateKeyInput {
  operationId: string;
  creatorId: string;
  name: string;
  models: string[];
  expiresAt: number;
  quota: string;
  replacesKeyId?: string;
}

function pageQuery({ limit = 50, cursor }: PageOptions): string {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new NewApiGatewayError("invalid_request");
  const query = new URLSearchParams({ limit: String(limit) });
  if (cursor) query.set("cursor", cursor);
  return `?${query}`;
}

function idSegment(schema: z.ZodType<string>, value: string): string {
  if (!schema.safeParse(value).success) throw new NewApiGatewayError("invalid_request");
  return encodeURIComponent(value);
}

const accountPath = (id: string) => `/accounts/${idSegment(identifier, id)}`;
const operationPath = (id: string) => `/operations/${idSegment(identifier, id)}`;

function requireAccount<T extends { externalAccountId: string }>(accountId: string, value: T): T {
  if (value.externalAccountId !== accountId) throw new NewApiGatewayError("unavailable");
  return value;
}

export type GatewayWallet = z.output<typeof walletWire>;
export type GatewayKey = z.output<typeof keyWire>;
export type GatewayOperation = z.output<typeof operationWire>;
export type GatewayUsage = z.output<typeof usageWire>;
type CompleteGateway = ReturnType<typeof createNewApiGateway>;
type PasswordGatewayMethod = "readIdentity" | "updateIdentity" | "nativeSignIn";
export type NewApiGateway = Omit<CompleteGateway, PasswordGatewayMethod> & Partial<Pick<CompleteGateway, PasswordGatewayMethod>>;

export function createNewApiGateway({ origin, serviceCredential, relayOrigin, timeoutMs = 5000 }: NewApiGatewayConfig) {
  const base = gatewayOrigin(origin) + prefix;
  const nativeOrigin = relayOrigin ? gatewayOrigin(relayOrigin) : undefined;
  if (!/^[A-Za-z0-9._~+/-]+={0,2}$/.test(serviceCredential) || serviceCredential.length > 512) {
    throw new Error("Invalid gateway service credential.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) throw new Error("Invalid gateway timeout.");

  async function request<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, schema: z.ZodType<T>, body?: object, expectedStatus = 200, signal?: AbortSignal, byteLimit = responseLimit): Promise<T> {
    try {
      const headers = new Headers({ Authorization: `Bearer ${serviceCredential}`, Accept: "application/json" });
      if (body) headers.set("Content-Type", "application/json");
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await fetch(base + path, {
        method, headers, ...(method === "GET" || body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout, cache: "no-store",
      });
      const data = response.status === 204 ? undefined : await limitedJson(response, byteLimit);
      if (response.status !== expectedStatus) throw responseError(response.status, data);
      const parsed = schema.safeParse(data);
      if (!parsed.success) throw new NewApiGatewayError("unavailable");
      return parsed.data;
    } catch (error) {
      if (error instanceof NewApiGatewayError) throw error;
      throw new NewApiGatewayError("unavailable");
    }
  }

  const identityWire = z.object({ external_account_id: identifier, wallet_id: resourceId, email: z.string().max(50), username: z.string().min(1).max(20).optional() })
    .transform(value => ({ externalAccountId: value.external_account_id, walletId: value.wallet_id, email: value.email, ...(value.username ? { username: value.username } : {}) }));

  async function nativeRequest(path: string, body?: object): Promise<unknown> {
    if (!nativeOrigin) throw new NewApiGatewayError("unavailable");
    try {
      const response = await fetch(nativeOrigin + path, { method: body ? "POST" : "GET", headers: { Accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs), redirect: "error", cache: "no-store" });
      if (response.status === 429) throw new NewApiGatewayError("rate_limited");
      if (!response.ok) throw new NewApiGatewayError(response.status === 401 ? "invalid_credentials" : "unavailable");
      return await limitedJson(response, 32 * 1024);
    } catch (error) {
      if (error instanceof NewApiGatewayError) throw error;
      throw new NewApiGatewayError("unavailable");
    }
  }

  return {
    async readIdentity(accountId: string) {
      return requireAccount(accountId, await request("GET", `${accountPath(accountId)}/identity`, identityWire));
    },
    async updateIdentity(accountId: string, input: { operationId: string } & (
      { purpose: "register"; username: string; email: string; password: string }
      | { purpose: "reset"; email: string; password: string }
      | { purpose: "rename"; username: string }
    )) {
      return requireAccount(accountId, await request("PUT", `${accountPath(accountId)}/identity`, identityWire,
        { operation_id: input.operationId, purpose: input.purpose,
          ...(input.purpose === "register" ? { username: input.username, email: input.email, password: input.password }
            : input.purpose === "reset" ? { email: input.email, password: input.password } : { username: input.username }) }));
    },
    async nativeSignIn(email: string, password: string) {
      const encryption = z.object({ success: z.literal(true), data: z.object({ enabled: z.boolean(), kid: z.string().optional(), public_key: z.string().max(8192).optional() }) }).safeParse(await nativeRequest("/api/user/login/encryption-key"));
      if (!encryption.success) throw new NewApiGatewayError("unavailable");
      let credentials: object = { username: email, password };
      if (encryption.data.data.enabled) {
        const { kid, public_key: key } = encryption.data.data;
        if (!kid || !key) throw new NewApiGatewayError("unavailable");
        try { credentials = { username: email, password_encrypted: publicEncrypt({ key, oaepHash: "sha256", padding: constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(password)).toString("base64"), encryption_key_id: kid }; }
        catch { throw new NewApiGatewayError("unavailable"); }
      }
      const result = z.object({ success: z.boolean(), data: z.unknown().optional() }).safeParse(await nativeRequest("/api/user/login", credentials));
      if (!result.success) throw new NewApiGatewayError("unavailable");
      if (!result.data.success) throw new NewApiGatewayError("invalid_credentials");
      const challenge = z.union([z.object({ require_verification: z.literal(true) }), z.object({ require_2fa: z.literal(true) })]).safeParse(result.data.data);
      if (challenge.success) throw new NewApiGatewayError("additional_verification_required");
      const data = z.object({ access_token: z.string().min(1), token_type: z.literal("Bearer"), user: z.object({ id: z.number().int().positive().safe(), email: z.email().max(50), status: z.literal(1) }) }).safeParse(result.data.data);
      if (!data.success) throw new NewApiGatewayError("unavailable");
      return { id: String(data.data.user.id), email: data.data.user.email.toLowerCase() };
    },
    async readModelPrice(accountId: string, modelId: string, signal?: AbortSignal) {
      if (!nativePricingModelId.safeParse(modelId).success) throw new NewApiGatewayError("invalid_request");
      const query = new URLSearchParams({ model: modelId });
      try {
        return await request("GET", `${accountPath(accountId)}/model-price?${query}`, modelPriceWire, undefined, 200, signal, 16 * 1024);
      } catch (error) {
        if (error instanceof NewApiGatewayError && error.code === "not_found") throw new NewApiGatewayError("unavailable");
        throw error;
      }
    },
    async createAccount(operationId: string, accountId: string) {
      return requireAccount(accountId, await request("POST", "/accounts", walletWire, { operation_id: operationId, external_account_id: accountId }));
    },
    async readAccount(accountId: string) {
      return requireAccount(accountId, await request("GET", accountPath(accountId), walletWire));
    },
    async listModels(accountId: string, page: PageOptions = {}) {
      return request("GET", `${accountPath(accountId)}/models${pageQuery(page)}`, modelPageWire);
    },
    async createKey(accountId: string, input: CreateKeyInput) {
      if (!positiveQuota.safeParse(input.quota).success) throw new NewApiGatewayError("invalid_request");
      return requireAccount(accountId, await request("POST", `${accountPath(accountId)}/keys`, keyWire, {
        operation_id: input.operationId, creator_id: input.creatorId, name: input.name, models: input.models, expires_at: input.expiresAt, quota: input.quota,
        ...(input.replacesKeyId ? { replaces_key_id: input.replacesKeyId } : {}),
      }));
    },
    async listKeys(accountId: string, page: PageOptions = {}) {
      const result = await request("GET", `${accountPath(accountId)}/keys${pageQuery(page)}`, keyPageWire);
      for (const item of result.items) requireAccount(accountId, item);
      return result;
    },
    async readOperation(operationId: string, signal?: AbortSignal) {
      try {
        const operation = await request("GET", operationPath(operationId), operationWire, undefined, 200, signal);
        if (operation.operationId !== operationId) throw new NewApiGatewayError("unavailable");
        return operation;
      } catch (error) {
        if (error instanceof NewApiGatewayError && error.code === "not_found") return null;
        throw error;
      }
    },
    async deliverKey(operationId: string, creatorId: string) {
      return request("POST", `${operationPath(operationId)}/delivery`, deliveryWire, { creator_id: creatorId });
    },
    async acknowledgeKey(operationId: string, creatorId: string) {
      await request("POST", `${operationPath(operationId)}/acknowledge`, z.undefined(), { creator_id: creatorId }, 204);
    },
    async revokeKey(accountId: string, keyId: string) {
      const value = requireAccount(accountId, await request("DELETE", `${accountPath(accountId)}/keys/${idSegment(resourceId, keyId)}`, keyWire));
      if (value.keyId !== keyId || value.status !== "revoked") throw new NewApiGatewayError("unavailable");
      return value;
    },
    async listUsage(accountId: string, page: PageOptions = {}) {
      return request("GET", `${accountPath(accountId)}/usage${pageQuery(page)}`, usagePageWire);
    },
  };
}
