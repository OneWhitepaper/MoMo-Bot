import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HOSTED_CONTRACT_ERROR } from "../hosted-contract.ts";
import { parseCookies } from "../request-auth.ts";
import { SessionRegistry, type Scope, type SessionRecord } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import type { InternalWorkspaceAccess } from "./workspace-access.ts";

const UUID = "1fcfcf08-9399-4e6e-bf75-6bd373306ac1";
const HOST = "workspace.example.test";
const EMAIL = "member@example.test";
const GRANT = randomBytes(32).toString("base64url");
const CODE = randomBytes(32).toString("base64url");
const ENV = {
  MOMO_PLATFORM_ORIGIN: "https://platform.example.test", MOMO_PUBLIC_ORIGIN: `https://${HOST}`,
  MOMO_WORKSPACE_SLUG: "fixture", MOMO_WORKSPACE_ID: UUID, MOMO_WORKSPACE_MEMBERSHIP: "portal",
};
type Reply = { status: number; headers: IncomingHttpHeaders; body: string };
type WireCall = { url: string; init: RequestInit; body: Record<string, unknown> };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function scenario(options: { env?: NodeJS.ProcessEnv; localScopes?: readonly Scope[] | null; fixedNow?: number; recheckMs?: number } = {}) {
  const module: typeof import("./workspace-access.ts") | null = await import(new URL("./workspace-access.ts", import.meta.url).href).catch(() => null);
  expect(module?.createWorkspaceAccess, "independent hosted sign-in adapter").toBeTypeOf("function");
  const home = mkdtempSync(join(tmpdir(), "momo-workspace-access-"));
  const env = { ...ENV, ...options.env };
  let now = options.fixedNow ?? Date.now(), available = true;
  let localScopes = options.localScopes === undefined ? ["admin", "client"] as readonly Scope[] : options.localScopes;
  const sessions = new SessionRegistry({ file: join(home, "sessions.json"), now: () => now,
    portalMembership: env.MOMO_WORKSPACE_MEMBERSHIP === "portal", emailScopes: () => localScopes, recheckMs: options.recheckMs });
  const closed: string[] = [], calls: WireCall[] = [];
  sessions.onSessionRevoked(id => closed.push(id));
  let respond: (call: WireCall) => Promise<Response> = async () => Response.json({ contractVersion: 1, email: EMAIL, role: "admin", grant: GRANT });
  const adapter: InternalWorkspaceAccess = module!.createWorkspaceAccess({ sessions, cookieName: "momo_fixture", env,
    now: () => now, available: () => available, closeSessionStreams: id => closed.push(id),
    fetchImpl: async (url, init) => {
      if (!init) throw new Error("Missing backchannel request");
      const call = { url: String(url), init, body: JSON.parse(String(init.body)) };
      calls.push(call); return respond(call);
    },
  });
  const server = createServer((req, res) => { void (async () => {
    const url = new URL(req.url!, "https://workspace.example.test");
    if (await adapter.handlePublic(req, res, url)) return;
    const token = parseCookies(req.headers.cookie).get("momo_fixture");
    const record = sessions.authenticate(token);
    if (url.pathname === "/") { res.end("static fixture"); return; }
    if (!record) { res.writeHead(401).end(); return; }
    const failure = await adapter.authorize(req, { kind: "session", session: record, via: "cookie", scopes: record.scopes });
    if (failure) { res.writeHead(failure.status, { "content-type": "application/json" }).end(JSON.stringify({ error: failure.error })); return; }
    if (url.pathname === "/admin" && !record.scopes.includes("admin")) { res.writeHead(403).end(); return; }
    res.end(JSON.stringify({ id: record.id, scopes: record.scopes }));
  })().catch(() => { res.writeHead(500).end(); }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
    sessions.close(); await removeTempDir(home);
    if (options.fixedNow !== undefined) console.info(JSON.stringify({ cachedMembershipFixtureCleanup: { home, port, homeRemoved: !existsSync(home), listenerClosed: !server.listening } }));
  });
  const call = (path: string, headers: Record<string, string> = {}, method = "GET") => new Promise<Reply>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method, headers: Object.fromEntries(Object.entries({ host: HOST, "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.1", ...headers }).filter(([, value]) => value !== "")) }, res => {
      let body = ""; res.setEncoding("utf8").on("data", chunk => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    req.on("error", reject); req.end();
  });
  const start = async (suffix = "", headers: Record<string, string> = {}) => {
    const reply = await call(`/api/auth/hosted/start${suffix}`, headers);
    const location = reply.headers.location ? new URL(reply.headers.location) : null;
    const cookie = reply.headers["set-cookie"]?.[0]?.split(";", 1)[0] ?? "";
    return { reply, location, cookie, callback: `/api/auth/hosted/callback?state=${location?.searchParams.get("state")}&code=${CODE}` };
  };
  const signIn = async () => {
    const began = await start(); expect(began.reply.status).toBe(302);
    const reply = await call(began.callback, { cookie: began.cookie }); expect(reply.status).toBe(302);
    const cookie = reply.headers["set-cookie"]!.find(value => value.startsWith("momo_fixture="))!.split(";", 1)[0];
    const session = sessions.authenticate(cookie.slice(cookie.indexOf("=") + 1))!;
    expect(session).not.toBeNull(); return { cookie, session, reply };
  };
  return { adapter, sessions, calls, closed, call, start, signIn,
    reply: (next: typeof respond) => { respond = next; }, unavailable: (value: boolean) => { available = !value; },
    advance: (ms: number) => { now += ms; }, allow: (scopes: readonly Scope[] | null) => { localScopes = scopes; sessions.membershipChanged(); },
    authorize: (session: SessionRecord) => adapter.authorizePortalSession(session),
  };
}

const digest = (grant: string) => createHash("sha256").update(grant).digest("hex");

describe("independent hosted workspace access", () => {
  it("does not let a session cookie inherit local owner navigation privilege", async () => {
    const run = await scenario(); const { cookie } = await run.signIn();
    expect((await run.call("/", { cookie, host: "127.0.0.1", "x-forwarded-for": "", "x-forwarded-proto": "" })).status).toBe(403);
  });
  it("treats HTTP version mismatches as recoverable contract faults without retrying", async () => {
    const run = await scenario(); const { session } = await run.signIn(); const before = run.calls.length;
    run.reply(async () => Response.json({ error: { code: "HOSTED_CONTRACT_MISMATCH", message: "private" } }, { status: 409 }));
    expect(await run.authorize(session)).toEqual({ status: 503, error: HOSTED_CONTRACT_ERROR });
    expect(run.sessions.isLive(session.id)).toBe(true); expect(run.calls.length).toBe(before + 1);
  });
  it("creates independent bounded secrets and sends the stable UUID in the public PKCE contract", async () => {
    const run = await scenario();
    const a = await run.start(), b = await run.start();
    expect(a.reply.status).toBe(302);
    expect(a.location!.origin).toBe("https://platform.example.test");
    expect(a.location!.pathname).toBe("/connect");
    expect(a.location!.searchParams.get("workspace")).toBe(UUID);
    expect(a.location!.searchParams.get("code_challenge_method")).toBe("S256");
    for (const key of ["state", "code_challenge"]) {
      expect(a.location!.searchParams.get(key)).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(a.location!.searchParams.get(key)).not.toBe(b.location!.searchParams.get(key));
    }
    expect(a.cookie).not.toBe(b.cookie);
    expect(a.reply.headers["set-cookie"]![0]).toMatch(/^__Host-.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);
    expect(a.reply.headers["set-cookie"]![0]).not.toContain("Domain=");
    const done = await run.call(a.callback, { cookie: a.cookie });
    expect(done.status).toBe(302);
    const call = run.calls[0];
    expect(call.url).toBe("https://platform.example.test/api/handoff/consume");
    expect(call.body).toMatchObject({ contractVersion: 1, workspace: UUID, code: CODE });
    expect(createHash("sha256").update(String(call.body.verifier)).digest("base64url")).toBe(a.location!.searchParams.get("code_challenge"));
    expect(call.body.verifier).not.toBe(a.location!.searchParams.get("state"));
    expect(call.body.verifier).not.toBe(a.cookie.split("=")[1]);
    expect(call.init).toMatchObject({ redirect: "error", credentials: "omit", method: "POST" });
    const headers = new Headers(call.init.headers);
    for (const header of ["cookie", "authorization", "origin"]) expect(headers.has(header)).toBe(false);
  });

  it.each([1, undefined])("accepts explicit/legacy v1 reply %s and checks each request", async version => {
    const run = await scenario();
    run.reply(async () => Response.json({ ...(version === undefined ? {} : { contractVersion: version }), email: EMAIL, role: "admin", grant: GRANT }));
    const { session, cookie } = await run.signIn();
    expect(session.scopes).toEqual(["admin", "client"]);
    expect((await run.call("/private", { cookie })).status).toBe(200);
    expect(run.calls.at(-1)!.body).toEqual({ contractVersion: 1, workspace: UUID, grant: GRANT });
    expect(run.calls.at(-1)!.url).toBe("https://platform.example.test/api/handoff/check");
    expect(JSON.stringify(run.sessions.list())).not.toContain(GRANT);
  });

  it("issues only client scope to members and never promotes an issued credential", async () => {
    const run = await scenario();
    run.reply(async () => Response.json({ contractVersion: 1, email: EMAIL, role: "member", grant: GRANT }));
    const { session } = await run.signIn(); expect(session.scopes).toEqual(["client"]);
    run.reply(async () => Response.json({ contractVersion: 1, email: EMAIL, role: "admin", grant: GRANT }));
    expect(await run.authorize(session)).toBeNull(); expect(session.scopes).toEqual(["client"]);
  });

  it.each([null, "1", 2, 0, {}, [1]])("preserves sessions and closes streams for unsupported reply version %j", async version => {
    const run = await scenario(); const { session } = await run.signIn(); const before = run.calls.length;
    run.reply(async () => Response.json({ contractVersion: version, email: EMAIL, role: "admin", grant: GRANT }));
    expect(await run.authorize(session)).toEqual({ status: 503, error: HOSTED_CONTRACT_ERROR });
    expect(run.sessions.isLive(session.id)).toBe(true); expect(run.closed).toContain(session.id);
    expect(run.calls.length).toBe(before + 1);
  });

  it.each([null, "1", 2])("never mints a session on consume version mismatch %j", async version => {
    const run = await scenario(); const flow = await run.start();
    run.reply(async () => Response.json({ contractVersion: version, email: EMAIL, role: "admin", grant: GRANT }));
    const reply = await run.call(flow.callback, { cookie: flow.cookie });
    expect(reply.status).toBe(503); expect(reply.body).toContain(HOSTED_CONTRACT_ERROR);
    expect(run.sessions.list()).toEqual([]); expect(run.calls).toHaveLength(1);
  });

  it.each(["cookie", "state", "host", "origin", "expired", "duplicate", "bad-code"])("rejects a %s callback without contacting platform", async kind => {
    const run = await scenario(); const flow = await run.start();
    let path = flow.callback; const headers: Record<string, string> = { cookie: flow.cookie };
    if (kind === "cookie") headers.cookie += "wrong";
    if (kind === "state") path = path.replace("state=", "state=wrong");
    if (kind === "host") headers.host = "attacker.example.test";
    if (kind === "origin") headers.origin = "https://attacker.example.test";
    if (kind === "expired") run.advance(600_000);
    if (kind === "duplicate") path += "&code=" + CODE;
    if (kind === "bad-code") path = path.replace(CODE, "short");
    expect((await run.call(path, headers)).status).toBeGreaterThanOrEqual(400);
    expect(run.calls).toEqual([]); expect(run.sessions.list()).toEqual([]);
  });

  it("spends local state before the consume await so concurrent callbacks cannot replay it", async () => {
    const run = await scenario(); const flow = await run.start();
    let release!: (value: Response) => void;
    run.reply(() => new Promise<Response>(resolve => { release = resolve; }));
    const first = run.call(flow.callback, { cookie: flow.cookie });
    await expect.poll(() => run.calls.length).toBe(1);
    expect((await run.call(flow.callback, { cookie: flow.cookie })).status).toBe(401);
    release(Response.json({ contractVersion: 1, email: EMAIL, role: "admin", grant: GRANT }));
    expect((await first).status).toBe(302);
    expect((await run.call(flow.callback, { cookie: flow.cookie })).status).toBe(401);
    expect(run.calls).toHaveLength(1); expect(run.sessions.list()).toHaveLength(1);
  });

  it.each(["https://attacker.example.test/", "//attacker.example.test", "/\\attacker.example.test", "/%2f%2fattacker.example.test", "/%0aevil"])("uses a safe return path instead of %s", async next => {
    const run = await scenario(); const flow = await run.start(`?next=${encodeURIComponent(next)}`);
    const reply = await run.call(flow.callback, { cookie: flow.cookie }); expect(reply.headers.location).toBe("/");
  });
  it("retains an own-site relative return path after successful sign-in", async () => {
    const run = await scenario(); const flow = await run.start("?next=%2Fsettings%3Ftab%3Dpeople%23team");
    expect((await run.call(flow.callback, { cookie: flow.cookie })).headers.location).toBe("/settings?tab=people#team");
  });

  it("caps pending starts per source without evicting another pending callback", async () => {
    const run = await scenario(); const first = await run.start();
    for (let i = 1; i < 10; i++) expect((await run.start()).reply.status).toBe(302);
    expect((await run.start()).reply.status).toBe(429);
    expect((await run.call(first.callback, { cookie: first.cookie })).status).toBe(302);
    expect((await run.start()).reply.status).toBe(302);
  });
  it("caps total pending starts without evicting other sources", async () => {
    const run = await scenario(); let first: Awaited<ReturnType<typeof run.start>> | undefined;
    for (let i = 0; i < 1_000; i++) {
      const started = await run.start("", { "x-forwarded-for": `203.0.${Math.floor(i / 200)}.${i % 200 + 1}` });
      expect(started.reply.status).toBe(302); first ??= started;
    }
    expect((await run.start("", { "x-forwarded-for": "198.51.100.9" })).reply.status).toBe(429);
    expect((await run.call(first!.callback, { cookie: first!.cookie })).status).toBe(302);
  }, 15_000);

  it.each([
    { MOMO_WORKSPACE_ID: undefined }, { MOMO_WORKSPACE_ID: "fixture" },
    { MOMO_PLATFORM_ORIGIN: "http://platform.example.test" }, { MOMO_WORKSPACE_SLUG: undefined },
  ])("fails closed without usable platform identity %j", async env => {
    const run = await scenario({ env });
    const reply = await run.call("/api/auth/hosted/start"); expect(reply.status).toBe(503);
    expect(reply.headers.location).toBeUndefined(); expect(reply.headers["set-cookie"]).toBeUndefined(); expect(run.calls).toEqual([]);
  });

  it("rejects forged Host and Origin on start before setting a cookie", async () => {
    const run = await scenario();
    for (const headers of [{ host: "attacker.example.test" }, { origin: "https://attacker.example.test" }, { host: "workspace.example.test:443" }] as Array<Record<string, string>>) {
      const reply = await run.call("/api/auth/hosted/start", headers); expect(reply.status).toBe(403); expect(reply.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("withdraws current authority while preserving recoverable sessions", async () => {
    const run = await scenario(); const { session } = await run.signIn();
    run.unavailable(true); expect(await run.authorize(session)).toMatchObject({ status: 503 });
    expect(run.sessions.isLive(session.id)).toBe(true); expect(run.closed).toContain(session.id);
    expect((await run.start()).reply.status).toBe(503); run.unavailable(false); expect(await run.authorize(session)).toBeNull();
  });
  it("closes streams on an outage and accepts the same session after recovery", async () => {
    const run = await scenario(); const { session } = await run.signIn();
    run.reply(async () => { throw new Error("provider-private-diagnostic"); });
    const failure = await run.authorize(session); expect(failure?.status).toBe(503); expect(failure?.error).not.toContain("provider-private");
    expect(run.closed).toContain(session.id); expect(run.sessions.isLive(session.id)).toBe(true);
    run.reply(async () => Response.json({ contractVersion: 1, email: EMAIL, role: "admin", grant: GRANT }));
    expect(await run.authorize(session)).toBeNull();
  });
  it("preserves a session when an error response explicitly advertises an unsupported contract", async () => {
    const run = await scenario(); const { session } = await run.signIn();
    run.reply(async () => Response.json({ contractVersion: 2, error: "invalid" }, { status: 401 }));
    expect(await run.authorize(session)).toEqual({ status: 503, error: HOSTED_CONTRACT_ERROR });
    expect(run.sessions.isLive(session.id)).toBe(true);
  });
  it.each([401, 403])("revokes the session on remote status %i", async status => {
    const run = await scenario(); const { session } = await run.signIn();
    run.reply(async () => Response.json({ message: "secret remote failure" }, { status }));
    expect(await run.authorize(session)).toMatchObject({ status }); expect(run.sessions.isLive(session.id)).toBe(false); expect(run.closed).toContain(session.id);
  });
  it.each([
    { email: "other@example.test" }, { grant: randomBytes(32).toString("base64url") }, { role: "member" },
  ])("revokes mismatched or narrowed identity %j", async patch => {
    const run = await scenario(); const { session } = await run.signIn();
    run.reply(async () => Response.json({ contractVersion: 1, email: EMAIL, role: "admin", grant: GRANT, ...patch }));
    expect(await run.authorize(session)).toMatchObject({ status: 401 }); expect(run.sessions.isLive(session.id)).toBe(false);
  });
  it.each([
    { role: "owner" }, { email: "malformed" }, { grant: "g".repeat(42) + "B" }, { grant: null },
  ])("preserves sessions but denies malformed replies %j", async patch => {
    const run = await scenario(); const { session } = await run.signIn();
    run.reply(async () => Response.json({ contractVersion: 1, email: EMAIL, role: "admin", grant: GRANT, ...patch }));
    expect(await run.authorize(session)).toMatchObject({ status: 503 }); expect(run.sessions.isLive(session.id)).toBe(true); expect(run.closed).toContain(session.id);
  });
  it("limits the entire backchannel response including a streaming body to 16 KiB", async () => {
    const run = await scenario(); const flow = await run.start();
    run.reply(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ contractVersion: 1, email: EMAIL, role: "admin", grant: GRANT, padding: "p".repeat(16_384) }))); controller.close(); } }), { headers: { "content-type": "application/json" } }));
    expect((await run.call(flow.callback, { cookie: flow.cookie })).status).toBe(503); expect(run.sessions.list()).toEqual([]);
  });
  it("bounds a stalled response body by the five second deadline", async () => {
    const run = await scenario(); const flow = await run.start();
    run.reply(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{")); } }), { headers: { "content-type": "application/json" } }));
    const start = performance.now(); expect((await run.call(flow.callback, { cookie: flow.cookie })).status).toBe(503);
    expect(performance.now() - start).toBeLessThan(5_500); expect(run.sessions.list()).toEqual([]);
  }, 7_000);

  it("revalidates quiet sessions and closes streams after remote demotion", async () => {
    const run = await scenario(); const { session } = await run.signIn();
    run.reply(async () => Response.json({ contractVersion: 1, email: EMAIL, role: "member", grant: GRANT }));
    await run.adapter.revalidate(); expect(run.closed).toContain(session.id); expect(run.sessions.isLive(session.id)).toBe(false);
  });
  it.each([
    { name: "absent local identity", localScopes: null },
    { name: "client-only local identity", localScopes: ["client"] as readonly Scope[] },
  ])("rejects initially $name before exposing a portal admin session inside the membership cache", async ({ name, localScopes }) => {
    const run = await scenario({ env: { MOMO_WORKSPACE_MEMBERSHIP: "local" }, localScopes,
      recheckMs: 1_000, fixedNow: 1_795_219_200_000 });
    const flow = await run.start(); expect(flow.reply.status).toBe(302);
    const callback = await run.call(flow.callback, { cookie: flow.cookie });
    const cookie = callback.headers["set-cookie"]?.find(value => value.startsWith("momo_fixture="))?.split(";", 1)[0];
    const privateReply = await run.call("/private", { cookie: cookie ?? "" });
    const adminReply = await run.call("/admin", { cookie: cookie ?? "" });
    const liveSessions = run.sessions.list();
    console.info(JSON.stringify({ cachedMembershipAdmission: { name, callbackStatus: callback.status, sessionCookieIssued: Boolean(cookie),
      immediatePrivateStatus: privateReply.status, immediateAdminStatus: adminReply.status, liveScopes: liveSessions.map(session => session.scopes) } }));
    expect.soft(callback.status).toBe(403);
    expect.soft(Boolean(cookie)).toBe(false);
    expect.soft(privateReply.status).toBe(401);
    expect.soft(adminReply.status).toBe(401);
    expect.soft(liveSessions.map(session => session.scopes)).toEqual([]);
  });
  it("admits a portal admin with no local entry while the membership cache is fresh", async () => {
    const run = await scenario({ localScopes: null, recheckMs: 1_000, fixedNow: 1_795_219_200_000 });
    const { cookie, session } = await run.signIn();
    expect(session.scopes).toEqual(["admin", "client"]);
    const privateReply = await run.call("/private", { cookie });
    const adminReply = await run.call("/admin", { cookie });
    expect(privateReply.status).toBe(200); expect(adminReply.status).toBe(200);
    expect(JSON.parse(adminReply.body).scopes).toEqual(["admin", "client"]);
    console.info(JSON.stringify({ cachedPortalAdmission: { callbackStatus: 302, immediatePrivateStatus: privateReply.status, immediateAdminStatus: adminReply.status } }));
  });
  it("keeps local membership narrowing while portal membership exempts only marked sessions", async () => {
    const local = await scenario({ env: { MOMO_WORKSPACE_MEMBERSHIP: "local" } }); const signed = await local.signIn();
    local.allow(["client"]); expect(await local.authorize(signed.session)).toMatchObject({ status: 401 });
    const portal = await scenario({ localScopes: null }); const real = await portal.signIn();
    expect(await portal.authorize(real.session)).toBeNull();
    for (const input of [{ email: EMAIL }, { email: EMAIL, userId: `portal:${GRANT}` }]) {
      const fake = portal.sessions.issue({ label: "ordinary email", scopes: ["client"], ...input });
      expect(portal.sessions.authenticate(fake.token)).toBeNull();
    }
  });
  it("resolves only the exact digest of a live internally marked portal session and removes it on logout", async () => {
    const run = await scenario(); const a = await run.signIn(); const secondGrant = randomBytes(32).toString("base64url");
    run.reply(async () => Response.json({ contractVersion: 1, email: EMAIL, role: "admin", grant: secondGrant }));
    const b = await run.signIn();
    expect(run.adapter.consolePortalSession(digest(GRANT))?.id).toBe(a.session.id);
    expect(run.adapter.consolePortalSession(digest(secondGrant))?.id).toBe(b.session.id);
    for (const invalid of [GRANT, EMAIL, digest(GRANT).toUpperCase(), "0".repeat(64)]) expect(run.adapter.consolePortalSession(invalid)).toBeNull();
    run.sessions.revoke(a.session.id);
    expect(run.adapter.consolePortalSession(digest(GRANT))).toBeNull();
    expect(run.adapter.consolePortalSession(digest(secondGrant))?.id).toBe(b.session.id);
    const fake = run.sessions.issue({ label: "fake", scopes: ["client"], email: EMAIL, userId: `portal:${GRANT}` });
    expect(run.sessions.isLive(fake.session.id)).toBe(true); expect(run.adapter.consolePortalSession(digest(GRANT))).toBeNull();
    expect(await run.authorize({ ...b.session })).toMatchObject({ status: 401 });
  });
});
