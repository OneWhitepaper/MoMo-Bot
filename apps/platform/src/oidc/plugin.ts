import { createHash } from "node:crypto";
import { APIError, createAuthEndpoint, getAuthoritativeSessionFromCtx } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import type { Pool } from "pg";
import { oidcReturnPath, oidcStartInput } from "@momo/platform-contracts";
import type { PlatformConfig } from "../config.ts";
import { PlatformError } from "../errors.ts";
import type { createOidcClient } from "./client.ts";
import { beginOidcFlow, consumeOidcFlow } from "./flow.ts";
import { effectiveProvider, finishOidcIdentity, oidcDenied, readFreshOtp, type OtpProof } from "./repository.ts";
import { assertCurrentOidcSessionOrDelete, readOidcSessionScope } from "./session-access.ts";

export interface MomoOidcDependencies {
  pool: Pool;
  config: PlatformConfig;
  client: ReturnType<typeof createOidcClient>;
}

const callbackPath = "/api/auth/momo-oidc/callback";
const invalidCallback = () => new APIError("BAD_REQUEST", { code: "oidc_invalid_callback", message: "登录请求无效，请重新发起登录。" });
const cookieName = (state: string) => `momo_oidc_${createHash("sha256").update(state).digest("hex")}`;

function browserCookie(header: string, name: string): string | null {
  const values = header.split(";").map(part => part.trim()).filter(part => part.slice(0, part.indexOf("=")) === name);
  if (values.length !== 1) return null;
  const value = values[0].slice(name.length + 1);
  return /^[A-Za-z0-9_-]{43}$/u.test(value) ? value : null;
}

function hasAccountCookie(header: string, name: string): boolean {
  return header.split(";").some(part => part.trim().split("=", 1)[0] === name);
}

function endpointError(error: unknown): never {
  if (error instanceof APIError) throw error;
  if (error instanceof PlatformError) {
    const status = error.status === 401 ? "UNAUTHORIZED" : error.status === 403 ? "FORBIDDEN" : error.status === 429 ? "TOO_MANY_REQUESTS" : error.status === 400 ? "BAD_REQUEST" : "SERVICE_UNAVAILABLE";
    throw new APIError(status, { code: error.code, message: error.message });
  }
  throw new APIError("SERVICE_UNAVAILABLE", { code: "oidc_unavailable", message: "企业登录暂时不可用。" });
}

export function momoOidcPlugin({ pool, config, client }: MomoOidcDependencies) {
  const oidc = config.oidc;
  if (!oidc) throw new Error("OIDC configuration is required.");
  const cookieOptions = { path: callbackPath, httpOnly: true, sameSite: "lax" as const, secure: oidc.consoleOrigin.startsWith("https:") };
  const callbackUrl = (providerId: string) => new URL(`${callbackPath}/${providerId}`, oidc.consoleOrigin);
  return {
    id: "momo-oidc",
    endpoints: {
      momoOidcStart: createAuthEndpoint("/momo-oidc/start", { method: "POST", body: oidcStartInput, requireHeaders: true }, async ctx => {
        try {
          if (ctx.headers.has("authorization")) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
          if (ctx.headers.get("origin") !== oidc.consoleOrigin) throw oidcDenied();
          if (ctx.body.intent === "login" && hasAccountCookie(ctx.headers.get("cookie") ?? "", ctx.context.authCookies.sessionToken.name)) throw oidcDenied();
          const current = await getAuthoritativeSessionFromCtx(ctx);
          let currentOtp: OtpProof | null = null;
          if (current) {
            const scope = await readOidcSessionScope(pool, config, current.session.id, current.user.id);
            if (scope || ctx.body.intent === "login" || !current.user.emailVerified) throw oidcDenied();
            currentOtp = { userId: current.user.id, sessionId: current.session.id, createdAt: current.session.createdAt };
          }
          if (ctx.body.intent === "link" && !currentOtp) throw oidcDenied();
          const started = await beginOidcFlow(pool, { config, ...ctx.body, next: oidcReturnPath(ctx.body.next, ctx.body.intent), currentOtp, source: ctx.headers.get("x-momo-client-ip") ?? "unknown" });
          const authorizationUrl = await client.prepare(started.provider, callbackUrl(started.provider.id), started.flow);
          ctx.setCookie(cookieName(started.flow.state), started.cookieValue, { ...cookieOptions, maxAge: 300 });
          return ctx.json({ authorizationUrl: authorizationUrl.href });
        } catch (error) { endpointError(error); }
      }),
      momoOidcCallback: createAuthEndpoint("/momo-oidc/callback/:providerId", { method: "GET", requireHeaders: true }, async ctx => {
        if (ctx.headers.has("authorization")) throw new APIError("UNAUTHORIZED", { code: "account_session_required", message: "请使用账号登录凭据。" });
        const origin = ctx.headers.get("origin");
        if (origin && origin !== oidc.consoleOrigin) throw new APIError("FORBIDDEN", { code: "oidc_denied", message: "企业登录未获授权。" });
        const url = new URL(ctx.request!.url);
        const provider = [...oidc.providers.values()].find(provider => provider.id === ctx.params.providerId);
        const fields = url.searchParams;
        const state = fields.get("state") ?? "";
        const hasCode = fields.has("code");
        if (!provider || url.pathname !== callbackUrl(provider.id).pathname || url.search.length > 8192 ||
          !/^[A-Za-z0-9_-]{43}$/u.test(state) || hasCode === fields.has("error")) throw invalidCallback();
        for (const [key, limit] of [["state", 43], ["code", 4096], ["error", 512], ["iss", 2048], ["error_description", 1024], ["error_uri", 2048], ["session_state", 512]] as const) {
          const values = fields.getAll(key);
          if (values.length > 1 || values.some(value => !value || value.length > limit || [...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) throw invalidCallback();
        }
        if ([...fields.keys()].some(key => !["state", "code", "error", "iss", "error_description", "error_uri", "session_state"].includes(key)) ||
          (fields.has("iss") && fields.get("iss") !== provider.issuer)) throw invalidCallback();
        const name = cookieName(state);
        const binding = browserCookie(ctx.headers.get("cookie") ?? "", name);
        if (!binding) throw invalidCallback();
        let attempt;
        try { attempt = await consumeOidcFlow(pool, { providerId: provider.id, state, browserCookie: binding, stateKey: oidc.stateKey }); }
        catch (error) { endpointError(error); }
        if (!attempt) throw invalidCallback();
        ctx.setCookie(name, "", { ...cookieOptions, maxAge: 0 });
        let location: URL;
        try {
          const current = await getAuthoritativeSessionFromCtx(ctx);
          let currentOtp: OtpProof | null = null;
          if (attempt.intent === "login") {
            if (current || hasAccountCookie(ctx.headers.get("cookie") ?? "", ctx.context.authCookies.sessionToken.name)) throw oidcDenied();
          } else {
            if (!current?.user.emailVerified || await readOidcSessionScope(pool, config, current.session.id, current.user.id)) throw oidcDenied();
            currentOtp = { userId: current.user.id, sessionId: current.session.id, createdAt: current.session.createdAt };
            if (attempt.otp?.userId !== currentOtp.userId || attempt.otp.sessionId !== currentOtp.sessionId || attempt.otp.createdAt.getTime() !== currentOtp.createdAt.getTime()) throw oidcDenied();
            const db = await pool.connect();
            try { if (!await readFreshOtp(db, currentOtp)) throw oidcDenied(); } finally { db.release(); }
          }
          const active = await effectiveProvider(pool, config, attempt.organizationId);
          if (!active || active.provider.id !== attempt.providerId || active.epoch !== attempt.epoch || active.digest !== attempt.digest || !hasCode) throw oidcDenied();
          const claims = await client.exchange(provider, callbackUrl(provider.id), url.search, attempt.flow);
          const result = await finishOidcIdentity(pool, { attempt, claims, currentOtp }, config);
          if (attempt.intent === "login") {
            const user = await ctx.context.internalAdapter.findUserById(result.userId);
            if (!user?.emailVerified) throw oidcDenied();
            const session = await ctx.context.internalAdapter.createSession(user.id, false, { oidcLinkId: result.linkId, oidcEpoch: result.epoch }, true);
            if (!session) throw new PlatformError(503, "oidc_unavailable", "企业登录暂时不可用。");
            await assertCurrentOidcSessionOrDelete(pool, config, session.id, user.id);
            await setSessionCookie(ctx, { session, user });
          }
          location = new URL(oidcReturnPath(attempt.returnPath, attempt.intent), oidc.consoleOrigin);
        } catch (error) {
          location = new URL(attempt.intent === "link" ? "/settings?section=oidc" : "/login", oidc.consoleOrigin);
          location.searchParams.set("oidc", fields.get("error") === "access_denied" ? "denied" :
            error instanceof PlatformError && error.status >= 500 ? "unavailable" : "denied");
        }
        ctx.setHeader("Location", location.href);
        ctx.setStatus(303);
        return;
      }),
    },
  };
}
