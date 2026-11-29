import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ModelProvider } from "@momo/platform-contracts";
import type { Pool, PoolClient } from "pg";
import { exactOrigin } from "./config.ts";
import { PlatformError } from "./errors.ts";
import { requireAssignedModel, resolveModelSubject } from "./model-access.ts";
import { isModelTarget, modelError, nativeFailure, parseModelRoute, readModel } from "./model-protocol.ts";
import { withRuntimeKey } from "./runtime-credentials.ts";
import { hasCloudAuthorityHeader } from "./cloud-home-self.ts";

export interface ModelBridgeContext {
  pool: Pool;
  relayOrigin: string;
  secretKey: Buffer;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const bodyLimit = 32 * 1024 * 1024;
const errorLimit = 8192;
const headerTimeout = 30_000;
const idleTimeout = 120_000;
const totalTimeout = 30 * 60_000;
const maxNativeRequestId = /^[A-Za-z0-9_-]{1,96}$/;

function pending(): PlatformError {
  return new PlatformError(503, "runtime_credential_pending", "模型访问尚未就绪，请稍后重试。");
}

function unavailable(): PlatformError {
  return new PlatformError(503, "gateway_unavailable", "模型网关暂时不可用。");
}

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  return Promise.race([operation, cancelled]).finally(() => signal.removeEventListener("abort", abort));
}

function requestDatabase(pool: Pool, signal: AbortSignal): Pool {
  async function connect(): Promise<PoolClient> {
    signal.throwIfAborted();
    const pending = pool.connect();
    void pending.then(client => { if (signal.aborted) client.release(true); }, () => {});
    const client = await abortable(pending, signal);
    signal.throwIfAborted();
    let released = false;
    const release = (destroy = false) => {
      if (released) return;
      released = true;
      signal.removeEventListener("abort", cancel);
      client.release(destroy);
    };
    const cancel = () => release(true);
    signal.addEventListener("abort", cancel, { once: true });
    return new Proxy(client, { get(target, property) {
      if (property === "release") return release;
      if (property === "query") return async (text: string, values?: unknown[]) => {
        signal.throwIfAborted();
        const result = await abortable(target.query(text, values), signal);
        if (text === "BEGIN") await abortable(target.query("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='5s'"), signal);
        return result;
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  }
  return new Proxy(pool, { get(target, property) {
    if (property === "connect") return connect;
    if (property === "query") return async (text: string, values?: unknown[]) => {
      const client = await connect();
      try {
        await client.query("BEGIN");
        const result = await client.query(text, values);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { client.release(true); }
        throw error;
      }
      finally { client.release(); }
    };
    const value = Reflect.get(target, property);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

function singleBearer(req: IncomingMessage, provider: ModelProvider): string {
  const auth = req.headersDistinct.authorization ?? [];
  const apiKeys = req.headersDistinct["x-api-key"] ?? [];
  const token = auth.length === 1 && !apiKeys.length ? /^Bearer ([A-Za-z0-9_-]+)$/i.exec(auth[0])?.[1]
    : provider === "anthropic" && !auth.length && apiKeys.length === 1 ? apiKeys[0] : undefined;
  if (!token) throw new PlatformError(401, "invalid_model_bearer", "模型访问凭据无效。");
  return token;
}

async function readBody(req: IncomingMessage, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if ((req.headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") throw new PlatformError(415, "identity_required", "模型请求不能使用压缩编码。");
  if (req.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") throw new PlatformError(415, "json_required", "请使用 JSON 提交请求。");
  const tooLarge = () => new PlatformError(413, "body_too_large", "模型请求内容过大。");
  if (Number(req.headers["content-length"]) > bodyLimit) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    signal.throwIfAborted();
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > bodyLimit) throw tooLarge();
    chunks.push(bytes);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const bytes of chunks) {
    body.set(bytes, offset);
    offset += bytes.length;
  }
  return body;
}

function relayHeaders(req: IncomingMessage, key: string, provider: ModelProvider): Headers {
  const headers = new Headers();
  for (const name of ["content-type", "accept", ...(provider === "anthropic" ? ["anthropic-version"] : [])]) {
    const value = req.headers[name];
    if (typeof value === "string") headers.set(name, value);
  }
  if (provider === "anthropic") headers.set("x-api-key", key);
  else headers.set("authorization", `Bearer ${key}`);
  return headers;
}

async function readNativeError(response: Response, controller: AbortController): Promise<unknown> {
  if (!response.body || response.headers.get("content-type")?.split(";", 1)[0] !== "application/json") return null;
  const reader = response.body.getReader();
  const deadline = setTimeout(() => controller.abort(), headerTimeout);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
      size += value.length;
      if (size > errorLimit) return null;
      chunks.push(value);
    }
  } catch { return null; }
  finally { clearTimeout(deadline); void reader.cancel().catch(() => {}); }
}

async function streamBody(response: Response, res: ServerResponse, controller: AbortController): Promise<void> {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (!response.body || (mediaType !== "text/event-stream" && mediaType !== "application/json")) throw unavailable();
  res.statusCode = response.status;
  res.setHeader("content-type", mediaType);
  if (mediaType === "text/event-stream") res.setHeader("x-accel-buffering", "no");
  const reader = response.body.getReader();
  try {
    for (;;) {
      const idle = mediaType === "text/event-stream" ? setTimeout(() => controller.abort(), idleTimeout) : undefined;
      const result = await reader.read().finally(() => clearTimeout(idle));
      controller.signal.throwIfAborted();
      if (result.done) break;
      if (!res.write(result.value)) await once(res, "drain", { signal: controller.signal });
    }
    if (!res.headersSent) throw unavailable();
    res.end();
  } finally { void reader.cancel().catch(() => {}); }
}

export function handleModelBridge(req: IncomingMessage, res: ServerResponse, context: ModelBridgeContext): Promise<boolean> {
  return dispatchModelBridge(req, res, context.pool, context);
}

export function handleUnavailableModelBridge(req: IncomingMessage, res: ServerResponse, pool: Pool): Promise<boolean> {
  return dispatchModelBridge(req, res, pool);
}

async function dispatchModelBridge(req: IncomingMessage, res: ServerResponse, pool: Pool, context?: ModelBridgeContext): Promise<boolean> {
  const target = req.url ?? "/";
  if (!isModelTarget(target)) return false;
  const route = parseModelRoute(target);
  const provider = route?.provider ?? (target.includes("/anthropic/") ? "anthropic" : "openai");
  const requestId = randomUUID();
  const controller = new AbortController();
  const stop = () => controller.abort(unavailable());
  const total = setTimeout(() => { stop(); res.destroy(); if (!req.complete) req.destroy(); }, totalTimeout);
  const database = requestDatabase(pool, controller.signal);
  const onClose = () => { if (!res.writableFinished) stop(); };
  if (req.aborted || res.destroyed) stop();
  req.once("aborted", stop);
  res.once("close", onClose);
  const now = context?.now ?? Date.now;
  const start = now();
  let nativeRequestId: string | undefined;
  res.setHeader("x-momo-request-id", requestId);
  res.setHeader("cache-control", "no-store, no-transform");
  res.setHeader("x-content-type-options", "nosniff");
  try {
    if (!route) throw new PlatformError(404, "model_route_not_found", "模型接口不存在。");
    if (req.method !== "POST" || req.headers.upgrade) {
      res.setHeader("allow", "POST");
      throw new PlatformError(405, "model_method_not_allowed", "模型接口只支持 POST 请求。");
    }
    const token = singleBearer(req, provider);
    if(route.subjectRoute.kind==="cloudHome"){
      const headers=new Headers();for(const name of Object.keys(req.headers))headers.set(name,"");
      if(hasCloudAuthorityHeader(headers))throw new PlatformError(400,"invalid_billing_metadata","模型请求不能指定授权主体。");
    }
    const authorization = await resolveModelSubject(database, token, route.subjectRoute).catch(error => {
      if (!context && error instanceof PlatformError && error.code === "model_assignment_missing") throw pending();
      throw error;
    });
    controller.signal.throwIfAborted();
    if (!context) throw pending();
    const body = await readBody(req, controller.signal);
    requireAssignedModel(authorization.assignment, provider, readModel(body,route.subjectRoute.kind==="cloudHome"));
    const url = exactOrigin(context.relayOrigin) + route.upstreamPath;
    await withRuntimeKey({ pool: database, secretKey: context.secretKey, authorization, async run(key) {
      controller.signal.throwIfAborted();
      const deadline = setTimeout(stop, headerTimeout);
      const upstream = await (context.fetchImpl ?? fetch)(url, { method: "POST", body, headers: relayHeaders(req, key, provider), redirect: "error", signal: controller.signal }).finally(() => clearTimeout(deadline));
      controller.signal.throwIfAborted();
      const id = upstream.headers.get("x-oneapi-request-id");
      if (id && maxNativeRequestId.test(id)) {
        nativeRequestId = id;
        res.setHeader("x-oneapi-request-id", id);
      }
      if (!upstream.ok) throw nativeFailure(provider, upstream.status, await readNativeError(upstream, controller));
      await streamBody(upstream, res, controller);
    } });
  } catch (error) {
    if (!res.destroyed) {
      if (res.headersSent) res.destroy();
      else {
        const failure = error instanceof PlatformError ? error : unavailable();
        res.statusCode = failure.status;
        res.setHeader("content-type", "application/json");
        if (!req.complete) {
          res.setHeader("connection", "close");
          req.resume();
        }
        res.end(JSON.stringify(modelError(provider, failure)));
      }
    }
  } finally {
    stop();
    clearTimeout(total);
    req.off("aborted", stop);
    res.off("close", onClose);
    process.stdout.write(`${JSON.stringify({ event: "model_relay", requestId, ...(nativeRequestId ? { nativeRequestId } : {}), status: res.statusCode, completed: res.writableEnded, elapsedMs: Math.max(0, now() - start) })}\n`);
  }
  return true;
}
