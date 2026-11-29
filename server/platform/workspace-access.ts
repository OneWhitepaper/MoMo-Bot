import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isLoopbackHost, isProxied, parseCookies, requestSource, serializeSessionCookie } from "../request-auth.ts";
import { cookieMaxAgeSeconds, type Scope, type SessionRecord } from "../sessions.ts";
import type { MoMoWorkspaceAccessOptions, WorkspaceAccess } from "./workspace-access-contract.ts";
import { createHandoffClient, isHandoffSecret, WORKSPACE_SIGN_IN_REQUIRED, WORKSPACE_SIGN_IN_UNAVAILABLE, type AccessFailure } from "./handoff-client.ts";
import { hostedWorkspaceConfiguration } from "./runtime-config.ts";

export interface InternalWorkspaceAccess extends WorkspaceAccess {
  consolePortalSession(grantDigest: string): SessionRecord | null;
  authorizePortalSession(session: SessionRecord): Promise<AccessFailure | null>;
}

type Pending = { cookie: string; verifier: string; source: string; expiresAt: number; returnPath: string };
const PENDING_TTL_MS = 10 * 60_000;
const SIGN_IN_REQUIRED: AccessFailure = { status: 401, error: WORKSPACE_SIGN_IN_REQUIRED };
const UNAVAILABLE: AccessFailure = { status: 503, error: WORKSPACE_SIGN_IN_UNAVAILABLE };

function returnPath(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  let decoded: string;
  try { decoded = decodeURIComponent(value); } catch { return "/"; }
  if (decoded.startsWith("//") || /[\\\p{Cc}]/u.test(decoded)) return "/";
  const parsed = URL.parse(value, "https://workspace.invalid");
  return parsed?.origin === "https://workspace.invalid" ? `${parsed.pathname}${parsed.search}${parsed.hash}` : "/";
}

function json(res: ServerResponse, status: number, error: string): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
  res.end(JSON.stringify({ error }));
}
function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, "cache-control": "no-store", "referrer-policy": "no-referrer" }).end();
}
function cookieValue(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== "string") return undefined;
  if (header.split(";").filter(part => part.trim().startsWith(`${name}=`)).length !== 1) return undefined;
  return parseCookies(header).get(name);
}

export function createWorkspaceAccess(options: MoMoWorkspaceAccessOptions): InternalWorkspaceAccess {
  const config = hostedWorkspaceConfiguration(options.env ?? process.env);
  const now = options.now ?? Date.now;
  const cookieName = `__Host-momo_handoff_${options.cookieName}`;
  const pending = new Map<string, Pending>();
  const client = config?.workspaceId ? createHandoffClient({ origin: config.admin.origin, workspaceId: config.workspaceId, fetchImpl: options.fetchImpl }) : null;
  const checks = new Map<string, Promise<AccessFailure | null>>();
  const available = () => client !== null && options.available();
  function ownRequest(req: IncomingMessage): boolean {
    return config !== null && req.headers.host === config.tenant.host &&
      (req.headers.origin === undefined || req.headers.origin === config.tenant.origin);
  }
  function live(session: SessionRecord): boolean {
    return options.sessions.record(session.id) === session && session.membershipAuthority === "portal" &&
      Boolean(session.email) && session.userId?.startsWith("portal:") === true && isHandoffSecret(session.userId.slice(7));
  }
  function rejectSession(session: SessionRecord, failure: AccessFailure): AccessFailure {
    if (failure.status === 401 || failure.status === 403) options.sessions.revoke(session.id);
    options.closeSessionStreams(session.id);
    return failure;
  }
  async function authorizePortalSession(session: SessionRecord): Promise<AccessFailure | null> {
    if (!live(session)) return SIGN_IN_REQUIRED;
    if (!available()) return rejectSession(session, UNAVAILABLE);
    const current = checks.get(session.id);
    if (current) return current;
    const check = (async (): Promise<AccessFailure | null> => {
      const grant = session.userId!.slice(7);
      const reply = await client!.check(grant);
      if (!live(session)) return SIGN_IN_REQUIRED;
      if (!available()) return rejectSession(session, UNAVAILABLE);
      if ("failure" in reply) return rejectSession(session, reply.failure);
      const scopes: readonly Scope[] = reply.identity.role === "admin" ? ["admin", "client"] : ["client"];
      if (reply.identity.email !== session.email || reply.identity.grant !== grant || session.scopes.some(scope => !scopes.includes(scope))) {
        return rejectSession(session, SIGN_IN_REQUIRED);
      }
      return null;
    })();
    checks.set(session.id, check);
    try { return await check; } finally { if (checks.get(session.id) === check) checks.delete(session.id); }
  }
  return {
    authorizePortalSession,
    consolePortalSession(grantDigest) {
      if (!/^[0-9a-f]{64}$/.test(grantDigest)) return null;
      const found = options.sessions.portalSessions().find(session => createHash("sha256").update(session.grant).digest("hex") === grantDigest);
      return found ? options.sessions.record(found.id) : null;
    },
    async authorize(req, auth) {
      if (auth.kind === "loopback") return null;
      if (!ownRequest(req)) return { status: 403, error: WORKSPACE_SIGN_IN_REQUIRED };
      return authorizePortalSession(auth.session);
    },
    async revalidate() {
      await Promise.all(options.sessions.portalSessions().map(session => {
        const record = options.sessions.record(session.id);
        return record ? authorizePortalSession(record) : null;
      }));
    },
    async handlePublic(req, res, url) {
      const path = url.pathname;
      const route = path.startsWith("/api/auth/hosted/");
      const navigation = req.method === "GET" && (path === "/" || path === "/pair");
      if (!route && !navigation) return false;
      const local = isLoopbackHost(req.headers.host) && !isProxied(req);
      if (navigation && local && !cookieValue(req, options.cookieName)) return false;
      if (!available()) { json(res, 503, UNAVAILABLE.error); return true; }
      if (!ownRequest(req)) { json(res, 403, WORKSPACE_SIGN_IN_REQUIRED); return true; }
      if (navigation) {
        const token = cookieValue(req, options.cookieName);
        const session = options.sessions.authenticate(token);
        if (!session) { redirect(res, "/api/auth/hosted/start"); return true; }
        const failure = await authorizePortalSession(session);
        if (failure) { json(res, failure.status, failure.error); return true; }
        return false;
      }
      if (req.method !== "GET") { json(res, 405, "Method not allowed."); return true; }
      if (path === "/api/auth/hosted/start") {
        const time = now();
        for (const [state, record] of pending) if (record.expiresAt <= time) pending.delete(state);
        const source = requestSource(req);
        if (pending.size >= 1_000 || [...pending.values()].filter(record => record.source === source).length >= 10) {
          json(res, 429, "Too many pending sign-in attempts. Try again later."); return true;
        }
        const state = randomBytes(32).toString("base64url"), verifier = randomBytes(32).toString("base64url"), cookie = randomBytes(32).toString("base64url");
        pending.set(state, { verifier, cookie, source, expiresAt: time + PENDING_TTL_MS, returnPath: returnPath(url.searchParams.get("next")) });
        const destination = new URL("/connect", config!.admin);
        destination.search = new URLSearchParams({ workspace: config!.workspaceId!, state,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }).toString();
        res.setHeader("set-cookie", serializeSessionCookie(cookieName, cookie, { secure: true, maxAgeSeconds: PENDING_TTL_MS / 1_000 }));
        redirect(res, destination.href); return true;
      }
      if (path !== "/api/auth/hosted/callback") { json(res, 404, "Not found."); return true; }
      const state = url.searchParams.get("state"), code = url.searchParams.get("code");
      const record = state ? pending.get(state) : undefined;
      const cookie = cookieValue(req, cookieName);
      if (!record || record.expiresAt <= now() || cookie !== record.cookie || !isHandoffSecret(code) ||
          url.searchParams.getAll("state").length !== 1 || url.searchParams.getAll("code").length !== 1) {
        json(res, 401, WORKSPACE_SIGN_IN_REQUIRED); return true;
      }
      pending.delete(state!);
      res.setHeader("set-cookie", serializeSessionCookie(cookieName, "", { secure: true, maxAgeSeconds: 0 }));
      const reply = await client!.consume(code, record.verifier);
      if (!available()) { json(res, 503, UNAVAILABLE.error); return true; }
      if ("failure" in reply) { json(res, reply.failure.status, reply.failure.error); return true; }
      const issued = options.sessions.issuePortal({ email: reply.identity.email, grant: reply.identity.grant,
        scopes: reply.identity.role === "admin" ? ["admin", "client"] : ["client"] });
      if (!config!.portalMembership) options.sessions.revalidateEmailSessions();
      if (!options.sessions.isLive(issued.session.id)) { json(res, 403, WORKSPACE_SIGN_IN_REQUIRED); return true; }
      res.setHeader("set-cookie", [serializeSessionCookie(cookieName, "", { secure: true, maxAgeSeconds: 0 }),
        serializeSessionCookie(options.cookieName, issued.token, { secure: true, maxAgeSeconds: cookieMaxAgeSeconds(issued.session, now()) })]);
      redirect(res, record.returnPath); return true;
    },
  };
}
