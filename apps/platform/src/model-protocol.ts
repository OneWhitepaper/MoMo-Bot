import type { ModelProvider } from "@momo/platform-contracts";
import type { ModelSubjectRoute } from "./model-access.ts";
import { PlatformError } from "./errors.ts";

const desktopPrefix = "/api/desktop/gateway";
const workspacePrefix = "/api/gateway";
const cloudHomePrefix = "/api/cloud/momo/v1/gateway";
const cloudHomeRoute = /^\/api\/cloud\/momo\/v1\/gateway\/([A-Za-z0-9][A-Za-z0-9_-]{2,127})(\/.*)$/;
const workspaceRoute = /^\/api\/gateway\/([a-z][a-z0-9-]{1,30})(\/.*)$/;
const suffixes = new Map<string, { provider: ModelProvider; upstreamPath: string }>([
  ["/anthropic/v1/messages", { provider: "anthropic", upstreamPath: "/v1/messages" }],
  ["/openai/v1/responses", { provider: "openai", upstreamPath: "/v1/responses" }],
  ["/openrouter/v1/chat/completions", { provider: "openrouter", upstreamPath: "/v1/chat/completions" }],
]);

export function parseModelRoute(path: string): { subjectRoute: ModelSubjectRoute; provider: ModelProvider; upstreamPath: string } | null {
  if(path.startsWith(`${cloudHomePrefix}/`)){
    const match=cloudHomeRoute.exec(path),fixed=match&&suffixes.get(match[2]);
    return fixed?{subjectRoute:{kind:"cloudHome",machineId:match[1]},...fixed}:null;
  }
  if (path.startsWith(`${desktopPrefix}/`)) {
    const fixed = suffixes.get(path.slice(desktopPrefix.length));
    return fixed ? { subjectRoute: { kind: "desktop" }, ...fixed } : null;
  }
  const match = workspaceRoute.exec(path);
  const fixed = match && suffixes.get(match[2]);
  return fixed ? { subjectRoute: { kind: "workspace", slug: match[1] }, ...fixed } : null;
}

export function isModelTarget(target: string): boolean {
  const family = (path: string) => [desktopPrefix, workspacePrefix,cloudHomePrefix].some(prefix => path === prefix || path.startsWith(`${prefix}/`));
  if (family(target.split(/[?#]/, 1)[0])) return true;
  try {
    const pathname = new URL(target, "http://invalid.local").pathname;
    return family(pathname) || family(decodeURIComponent(pathname));
  } catch { return false; }
}

const billingFields = new Set(["accountid", "billingaccount", "billingaccountid", "gatewayaccountid", "gatewaykeyid", "gatewaywalletid", "organizationid", "orgid", "walletid", "workspaceid", "keyid"]);
const modelValue = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function readModel(body: Uint8Array,cloudHome=false): string {
  let parsed: unknown;
  let text: string;
  try { text = modelValue.decode(body); parsed = JSON.parse(text); } catch { throw new PlatformError(400, "invalid_json", "请求 JSON 无效。"); }
  if (!record(parsed) || typeof parsed.model !== "string" || !parsed.model || Object.keys(parsed).some(key => key !== "model" && key.toLowerCase() === "model")) {
    throw new PlatformError(400, "invalid_model", "请指定模型名称。");
  }
  if (Object.keys(parsed).some(isBillingField) || (record(parsed.metadata) && Object.keys(parsed.metadata).some(isBillingField))) {
    throw new PlatformError(400, "invalid_billing_metadata", "模型请求不能指定账单主体。");
  }
  if(cloudHome){
    const identity=(key:string)=>new Set(["owner","ownerid","owneruserid","machineid","bindingid","teamid"]).has(key.toLowerCase().replace(/[-_]/g,""));
    if(Object.keys(parsed).some(identity) || (record(parsed.metadata)&&Object.keys(parsed.metadata).some(identity)))throw new PlatformError(400,"invalid_billing_metadata","模型请求不能指定授权主体。");
  }
  rejectAmbiguousFields(text);
  return parsed.model;
}

function rejectAmbiguousFields(json: string): void {
  const seen = new Set<string>();
  let depth = 0;
  let key = false;
  for (let i = 0; i < json.length; i++) {
    const token = json[i];
    if (token === "{" || token === "[") {
      depth++;
      if (depth === 1) key = true;
    } else if (token === "}" || token === "]") depth--;
    else if (depth === 1 && token === ",") key = true;
    else if (token === '"') {
      const start = i++;
      while (json[i] !== '"') {
        if (json[i] === "\\") i++;
        i++;
      }
      if (depth !== 1 || !key) continue;
      key = false;
      const field = JSON.parse(json.slice(start, i + 1)) as string;
      const canonical = field.toLowerCase();
      if (canonical === "model" || canonical === "metadata") {
        if (field !== canonical || seen.has(field)) throw new PlatformError(400, "invalid_json", "模型请求字段重复或存在歧义。");
        seen.add(field);
      }
    }
  }
}

function isBillingField(key: string): boolean {
  return billingFields.has(key.toLowerCase().replace(/[-_]/g, ""));
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function modelError(provider: ModelProvider, failure: PlatformError): unknown {
  const { status, code, message } = failure;
  const type = status === 401 ? "authentication_error" : status === 403 ? "permission_error"
    : status === 404 ? "not_found_error" : status === 429 ? "rate_limit_error" : status >= 500 ? "api_error"
    : code === "insufficient_quota" && provider !== "anthropic" ? "insufficient_quota" : "invalid_request_error";
  const error = { type, code, message };
  return provider === "anthropic" ? { type: "error", error } : { error: { ...error, param: null } };
}

const knownQuotaCodes = new Set(["insufficient_user_quota", "insufficient_quota", "insufficient_balance", "quota_exceeded", "pre_consume_token_quota_failed"]);

// The pinned New API rc.51 fixture drops machine codes from native Messages errors.
const nativeMessagesQuota = /^(?:Insufficient user quota, remaining quota:|Not enough quota to pre-consume for this request:|用户额度不足, 剩余额度:|预扣费额度失败, 用户剩余额度:|使用者額度不足，剩餘額度：|預扣費額度失敗，使用者剩餘額度：)/;

export function nativeFailure(provider: ModelProvider, status: number, payload?: unknown): PlatformError {
  const error = record(payload) && record(payload.error) ? payload.error : record(payload) ? payload : null;
  const nativeMessagesExhausted = provider === "anthropic" && status === 403 && error !== null &&
    typeof error.message === "string" && nativeMessagesQuota.test(error.message);
  if (status === 402 || (error && typeof error.code === "string" && knownQuotaCodes.has(error.code)) || nativeMessagesExhausted) {
    return new PlatformError(402, "insufficient_quota", "网关额度不足。");
  }
  if (status >= 500 || status < 400 || status === 401) return new PlatformError(503, "gateway_unavailable", "模型网关暂时不可用。");
  return new PlatformError(status, status === 429 ? "rate_limit_exceeded" : "gateway_request_rejected", "模型网关拒绝了请求。");
}
