import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { waitForExit } from "../../../server/testing/cleanup.ts";
import type { PlatformSession } from "@momo/platform-contracts";
import type { OidcProvider } from "../src/oidc/config.ts";
import { createPlatformServer } from "../src/server.ts";
import { readOidcSessionScope } from "../src/oidc/session-access.ts";
import { transaction } from "../src/database.ts";
import { bindWorkspaceRuntime, replaceWorkspaceEntitlementSource, setWorkspaceMember } from "../src/workspace-access.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";
import { listenOidcIssuer } from "./oidc-issuer.ts";

const prefix = "/api/platform/v1";
const startPath = "/api/auth/momo-oidc/start";
const fixtureEmail = "user@fixture.example";

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

function withHost(target: URL, host: string | string[], headers: Record<string, string>) {
  return new Promise<number | undefined>((resolve, reject) => {
    const rawHeaders = [...Object.entries(headers).flat(), ...(Array.isArray(host) ? host : [host]).flatMap(value => ["Host", value])];
    const req = httpRequest(target, { headers: rawHeaders }, res => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject).end();
  });
}

class BrowserCookies {
  private cookies = new Map<string, { value: string; path: string; host: string; secure: boolean; expires: number }>();

  read(response: Response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(/;\s*/u);
      const index = pair.indexOf("=");
      const name = pair.slice(0, index);
      const path = attributes.find(attr => attr.toLowerCase().startsWith("path="))?.slice(5) ?? "/";
      const host = new URL(response.url).hostname;
      const maxAge = attributes.find(attr => attr.toLowerCase().startsWith("max-age="))?.slice(8);
      const expires = maxAge === undefined ? Infinity : Date.now() + Number(maxAge) * 1000;
      const key = `${host}\0${name}\0${path}`;
      if (expires <= Date.now()) this.cookies.delete(key);
      else this.cookies.set(key, { value: pair, path, host, secure: attributes.some(attr => /^secure$/iu.test(attr)), expires });
    }
  }

  header(path: string) {
    const url = new URL(path, "http://127.0.0.1");
    return [...this.cookies.values()].filter(cookie => cookie.host === url.hostname && (!cookie.secure || url.protocol === "https:") && cookie.expires > Date.now() &&
      (cookie.path === "/" || cookie.path === url.pathname || url.pathname.startsWith(`${cookie.path}/`))).map(cookie => cookie.value).join("; ");
  }
}

test("OIDC HTTP links via OTP and issues only a tenant-scoped Better Auth cookie", { timeout: 90_000 }, async t => {
  const database = await createFixtureDatabase(t.signal);
  const servers: Server[] = [];
  let closeIssuer: (() => Promise<void>) | undefined;
  let replicaProcess: ChildProcess | undefined;
  t.after(async () => {
    try {
      try { await Promise.all(servers.map(close)); }
      finally { await closeIssuer?.(); }
    } finally {
      try { await waitForExit(replicaProcess, { signal: "SIGTERM" }); }
      finally { await database.close(); }
    }
  });
  const issuer = await listenOidcIssuer();
  closeIssuer = () => issuer.close();
  const mailbox = createMailbox();
  const config = createTestConfig(issuer.callbackUrl.origin);
  config.consoleOrigin = issuer.callbackUrl.origin;
  config.trustedProxyPeers = ["127.0.0.1"];
  const proxySecret = randomBytes(32).toString("base64url");
  config.proxySecret = proxySecret;
  config.allowedOrigins.push("https://other-console.example.test");
  const providers = new Map<string, OidcProvider>();
  config.oidc = { consoleOrigin: config.origin, stateKey: randomBytes(32), providers };
  const consoleAuthority = issuer.callbackUrl.host;
  const serverOptions = { config, pool: database.pool, sendMail: mailbox.sendMail, oidcTransport: { loopbackOrigin: issuer.origin } };
  const newServer = async (options = serverOptions) => {
    const server = createPlatformServer(options);
    servers.push(server);
    return listen(server);
  };

  const primary = await newServer({ ...serverOptions, config: { ...config, oidc: undefined } });
  const request = async (path: string, options: {
    base?: string; method?: string; body?: unknown; browser?: BrowserCookies; origin?: string | null;
    headers?: Record<string, string>; source?: string; updateCookies?: boolean;
  } = {}) => {
    const headers = new Headers({ "x-momo-proxy-secret": proxySecret, "x-momo-console-authority": consoleAuthority,
      "x-momo-client-ip": options.source ?? "192.0.2.12", ...options.headers });
    const cookie = options.browser?.header(`${options.base ?? primary}${path}`);
    if (cookie) headers.set("cookie", cookie);
    if (options.origin !== null) headers.set("origin", options.origin ?? config.origin);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(`${options.base ?? primary}${path}`, { method: options.method ?? "GET", headers, redirect: "manual",
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }) });
    if (options.updateCookies !== false) options.browser?.read(response);
    return response;
  };
  const signIn = async (email: string) => {
    const browser = new BrowserCookies();
    const sent = await request("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email, type: "sign-in" }, browser });
    assert.equal(sent.status, 200);
    const otp = mailbox.messages.findLast(message => message.to === email)?.text.match(/\b[0-9]{8}\b/u)?.[0];
    assert.ok(otp);
    const response = await request("/api/auth/sign-in/email-otp", { method: "POST", body: { email, otp }, browser });
    assert.equal(response.status, 200);
    const bearer = response.headers.get("set-auth-token");
    assert.ok(bearer);
    const session = await (await request(`${prefix}/session`, { browser })).json() as PlatformSession;
    return { browser, bearer, userId: session.user.id };
  };
  const owner = await signIn(fixtureEmail);
  const secondOtp = await signIn(fixtureEmail);
  const outsider = await signIn("other@example.test");
  const createOrganization = async (name: string) => {
    const response = await request(`${prefix}/organizations`, { method: "POST", body: { name }, browser: owner.browser });
    assert.equal(response.status, 201);
    return (await response.json()).organization.id as string;
  };
  const alpha = await createOrganization("Fixture Alpha");
  const beta = await createOrganization("Fixture Beta");
  const workspace = async (organizationId: string, slug: string) => {
    const response = await request(`${prefix}/workspaces`, { method: "POST", browser: owner.browser, body: { organizationId, name: slug, slug } });
    assert.equal(response.status, 201);
    return (await response.json()).workspace.id as string;
  };
  const alphaWorkspace = await workspace(alpha, "alpha-fixture");
  const betaWorkspace = await workspace(beta, "beta-fixture");
  const provider = { ...issuer.provider, organizationId: alpha };
  providers.set(alpha, provider);
  const base = await newServer();
  const replicaWorker = fork(fileURLToPath(new URL("./server-worker.ts", import.meta.url)), [], {
    env: { PATH: process.env.PATH }, serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  replicaProcess = replicaWorker;
  assert.ok(replicaWorker.pid && replicaWorker.pid !== process.pid);
  const replica = await new Promise<string>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("OIDC fixture replica startup timed out.")), 10_000).unref();
    replicaWorker.once("error", reject);
    replicaWorker.once("exit", code => reject(new Error(`OIDC fixture replica exited (${code}).`)));
    replicaWorker.once("message", (message: { type: string; url: string }) => {
      clearTimeout(deadline);
      if (message.type !== "ready" || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(message.url)) reject(new Error("Unexpected replica response."));
      else resolve(message.url);
    });
    replicaWorker.send({ ...serverOptions, pool: undefined, sendMail: undefined, databaseUrl: database.databaseUrl });
  });
  t.diagnostic(`OIDC replica PID ${replicaWorker.pid}, ${replica}`);
  const oidc = `${prefix}/organizations/${alpha}/oidc`;
  const ownerRoute = (enabled: boolean, browser = owner.browser) => request(oidc, { base, browser, method: "PUT", body: { enabled } });
  const count = async (where = "TRUE") => (await database.pool.query<{ count: number }>(`SELECT count(*)::integer AS count FROM "session" WHERE ${where}`)).rows[0].count;
  const start = async (browser: BrowserCookies, intent: "login" | "link", source: string, next?: string) => {
    const response = await request(startPath, { base, browser, method: "POST", body: { organizationId: alpha, intent, next }, source });
    assert.equal(response.status, 200);
    const cookie = response.headers.getSetCookie();
    assert.equal(cookie.length, 1);
    assert.match(cookie[0], /; Path=\/api\/auth\/momo-oidc\/callback\b/iu);
    assert.match(cookie[0], /; HttpOnly\b/iu);
    assert.match(cookie[0], /; SameSite=Lax\b/iu);
    assert.match(cookie[0], /; Max-Age=300\b/iu);
    assert.equal(response.headers.has("set-auth-token"), false);
    assert.match(browser.header("/workspaces"), /^(?:better-auth\.session_token=\S+)?$/u);
    const url = new URL((await response.json()).authorizationUrl);
    assert.equal(url.origin, issuer.origin);
    const authorized = await fetch(url, { redirect: "manual" });
    assert.equal(authorized.status, 302);
    const callback = new URL(authorized.headers.get("location")!);
    assert.equal(callback.origin, config.origin);
    assert.equal(callback.pathname, issuer.callbackUrl.pathname);
    return callback.pathname + callback.search;
  };
  let callbackSource = 1;
  const callback = (path: string, browser: BrowserCookies, options: Parameters<typeof request>[1] = {}) =>
    request(path, { base, browser, origin: null, source: `198.51.100.${callbackSource++}`, ...options });

  await t.test("ordinary auth session refresh retains its cookies and signed bearer", async () => {
    await database.pool.query(`UPDATE "session" SET "expiresAt" = now() + interval '5 days' WHERE "userId" = $1`, [owner.userId]);
    const response = await request("/api/auth/get-session", { base, browser: secondOtp.browser });
    assert.equal(response.status, 200);
    assert.ok(response.headers.getSetCookie().some(cookie => cookie.startsWith("better-auth.session_token=")));
    assert.ok(response.headers.get("set-auth-token"));
    const payload = await response.json();
    assert.equal(payload.session.oidcLinkId, undefined);
    assert.equal(payload.session.oidcEpoch, undefined);
    assert.equal((await database.pool.query('SELECT count(*)::integer AS count FROM "session" WHERE "oidcLinkId" IS NULL AND "oidcEpoch" IS NULL')).rows[0].count, 3);
  });

  await t.test("callback admission uses one source bucket across provider paths", async () => {
    const before = issuer.counters.token;
    for (let index = 0; index < 20; index++) {
      const response = await callback(`/api/auth/momo-oidc/callback/${randomUUID()}`, new BrowserCookies(), { source: "192.0.2.200" });
      assert.equal(response.status, 400);
    }
    assert.equal((await callback(`/api/auth/momo-oidc/callback/${randomUUID()}`, new BrowserCookies(), { source: "192.0.2.200", headers: { "x-forwarded-for": "203.0.113.1" } })).status, 429);
    assert.equal(issuer.counters.token, before);
  });

  await t.test("owner approval requires direct authority, exact Origin and fresh cookie proof", async () => {
    const rawStatus = await withHost(new URL(oidc, base), "wrong.example.test", { cookie: owner.browser.header(oidc), "x-momo-console-authority": consoleAuthority });
    assert.equal(rawStatus, 403);
    assert.equal(await withHost(new URL(oidc, base), consoleAuthority, { cookie: owner.browser.header(oidc) }), 200);
    assert.equal(await withHost(new URL(oidc, base), [consoleAuthority, "wrong.example.test"], { cookie: owner.browser.header(oidc) }), 403);
    assert.equal((await request(oidc, { base, browser: outsider.browser })).status, 404);
    assert.equal((await request(oidc, { base, headers: { authorization: `Bearer ${owner.bearer}` } })).status, 401);
    assert.equal((await request(oidc, { base, browser: owner.browser, method: "PUT", body: { enabled: true }, origin: "https://other-console.example.test" })).status, 403);
    await database.pool.query(`UPDATE "session" SET "createdAt" = now() - interval '6 minutes' WHERE "userId" = $1`, [owner.userId]);
    assert.equal((await ownerRoute(true)).status, 403);
    const refreshed = await signIn(fixtureEmail);
    owner.browser = refreshed.browser;
    owner.bearer = refreshed.bearer;
    assert.equal(await count('"oidcLinkId" IS NOT NULL'), 0);
    const status = await request(oidc, { base, browser: owner.browser });
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { provider: { id: provider.id, label: provider.label, issuer: provider.issuer, enabled: false, needsApproval: true } });
    const disabledStart = await request(startPath, { base, method: "POST", body: { organizationId: alpha, intent: "login" }, source: "192.0.2.13" });
    assert.equal(disabledStart.status, 403);
    assert.equal((await ownerRoute(true)).status, 200);
    assert.equal(issuer.counters.discovery, 1);
  });

  await t.test("linking requires the original OTP session and does not issue or replace it", async () => {
    const before = await count();
    const replaced = await start(owner.browser, "link", "192.0.2.14");
    const cookies = owner.browser.header(replaced).split("; ").filter(value => !value.startsWith("better-auth.session_token="));
    cookies.push(secondOtp.browser.header("/workspaces"));
    const exchanged = issuer.counters.token;
    const denied = await request(replaced, { base, origin: null, headers: { cookie: cookies.join("; ") } });
    assert.equal(denied.status, 303);
    assert.match(denied.headers.get("location") ?? "", /\/settings\?section=oidc&oidc=denied$/u);
    assert.equal(issuer.counters.token, exchanged);
    assert.equal((await callback(replaced, owner.browser)).status, 400);
    assert.equal((await request(startPath, { base, method: "POST", body: { organizationId: alpha, intent: "link" }, headers: { authorization: `Bearer ${owner.bearer}` }, source: "192.0.2.14" })).status, 401);
    assert.equal((await request(startPath, { base, method: "GET" })).status, 404);
    assert.equal((await request(`/api/auth/momo-oidc/callback/${provider.id}`, { base, method: "POST", body: {} })).status, 404);
    const preserved = owner.browser.header("/workspaces");
    const linked = await callback(await start(owner.browser, "link", "192.0.2.14"), owner.browser);
    assert.equal(linked.status, 303);
    assert.equal(new URL(linked.headers.get("location")!, config.origin).search, "?section=oidc");
    assert.equal(linked.headers.has("set-auth-token"), false);
    assert.equal(owner.browser.header("/workspaces"), preserved);
    assert.equal(await count(), before);
    assert.deepEqual(await (await request(`${oidc}/self`, { base, browser: owner.browser })).json(), { configured: true, linked: true });
  });

  await t.test("wrong browser and malformed callbacks leave state intact; two processes spend it once", async () => {
    const browser = new BrowserCookies();
    const target = await start(browser, "login", "192.0.2.15", "//outside.example.test");
    const tokenCount = issuer.counters.token;
    assert.equal((await callback(target, new BrowserCookies())).status, 400);
    assert.equal((await callback(`${target}&state=wrong`, browser)).status, 400);
    assert.equal((await callback(target, browser, { headers: { cookie: `${browser.header(target)}; ${browser.header(target)}` }, browser: undefined })).status, 400);
    assert.equal((await callback(target, browser, { headers: { "x-momo-proxy-secret": "invalid-proof", "x-forwarded-host": consoleAuthority } })).status, 403);
    assert.equal(issuer.counters.token, tokenCount);
    const wrongOrigin = await callback(target, browser, { origin: "https://other-console.example.test" });
    assert.equal(wrongOrigin.status, 403);
    const responses = await Promise.all([callback(target, browser, { updateCookies: false }), callback(target, browser, { base: replica, updateCookies: false })]);
    assert.deepEqual(responses.map(response => response.status).sort(), [303, 400]);
    assert.equal(issuer.counters.token, tokenCount + 1);
    const success = responses.find(response => response.status === 303)!;
    assert.equal(await success.text(), "");
    assert.equal(new URL(success.headers.get("location")!, config.origin).pathname, "/workspaces");
    assert.equal(success.headers.has("set-auth-token"), false);
    assert.doesNotMatch(success.headers.get("access-control-expose-headers") ?? "", /set-auth-token/iu);
    assert.equal(success.headers.getSetCookie().length, 2);
    browser.read(success);
    assert.equal(await count('"oidcLinkId" IS NOT NULL'), 1);
    const session = await request(`${prefix}/session`, { base, browser });
    assert.equal(session.status, 200);
    const scoped = await session.json() as PlatformSession;
    assert.deepEqual(scoped.oidc, { organizationId: alpha });
    assert.deepEqual(scoped.organizations.map(org => org.id), [alpha]);
    assert.equal(scoped.user.id, owner.userId);
    const list = await request(`${prefix}/workspaces?organizationId=${alpha}`, { base, browser });
    assert.equal(list.status, 200);
    assert.equal((await list.json()).workspaces[0].id, alphaWorkspace);
    for (const path of [`/workspaces?organizationId=${beta}`, `/workspaces?organizationId=${alpha}&organizationId=${beta}`, "/billing-accounts", "/installations", "/desktop-devices", `/hosted-connect/${randomUUID()}`, `/organizations/${alpha}/oidc/self`]) {
      assert.equal((await request(`${prefix}${path}`, { base, browser })).status, 404, path.split("?")[0]);
    }
    assert.equal((await request("/api/auth/get-session", { base, browser })).status, 403);
    const copied = browser.header("/workspaces");
    const bearer = copied.slice(copied.indexOf("=") + 1);
    assert.equal((await request(`${prefix}/session`, { base, headers: { authorization: `Bearer ${bearer}` } })).status, 401);
    assert.equal((await request("/api/auth/sign-out", { base, method: "POST", body: {}, headers: { authorization: `Bearer ${bearer}` } })).status, 401);
    assert.equal((await request(`${prefix}/session`, { base, headers: { authorization: `Bearer ${owner.bearer}` } })).status, 200);
    assert.equal((await request(startPath, { base, browser, method: "POST", body: { organizationId: alpha, intent: "login" }, source: "192.0.2.15" })).status, 403);
    assert.equal((await request("/api/auth/sign-out", { base, browser, method: "POST", body: {} })).status, 200);
    assert.equal(browser.header("/workspaces"), "");
    assert.equal((await request(`${prefix}/session`, { base, headers: { cookie: copied } })).status, 401);
    assert.equal(await count('"oidcLinkId" IS NOT NULL'), 0);
  });

  await t.test("a browser account cookie cannot be replaced when its session cannot be established", async () => {
    const before = await count('"oidcLinkId" IS NOT NULL');
    const headers = { cookie: "better-auth.session_token=unavailable-session" };
    const response = await request(startPath, { base, method: "POST", body: { organizationId: alpha, intent: "login" }, headers, source: "192.0.2.201" });
    assert.equal(response.status, 403);
    const browser = new BrowserCookies();
    const path = await start(browser, "login", "192.0.2.202");
    const exchanged = issuer.counters.token;
    const callbackResponse = await request(path, { base, origin: null, headers: { cookie: `${browser.header(path)}; ${headers.cookie}` } });
    assert.equal(callbackResponse.status, 303);
    assert.equal(new URL(callbackResponse.headers.get("location")!).pathname, "/login");
    assert.equal(issuer.counters.token, exchanged);
    assert.equal(await count('"oidcLinkId" IS NOT NULL'), before);
  });

  await t.test("scoped hosted approvals retain independent workspace permissions and tenant boundaries", async () => {
    const actor = { kind: "operator", id: "oidc-http-fixture" } as const;
    for (const [workspaceId, runtimeOrigin] of [[alphaWorkspace, "https://alpha-runtime.example.test"], [betaWorkspace, "https://beta-runtime.example.test"]]) {
      await transaction(database.pool, async db => {
        await bindWorkspaceRuntime(db, actor, workspaceId, runtimeOrigin);
        await replaceWorkspaceEntitlementSource(db, { workspaceId, sourceKind: "direct_operator", previousSourceId: null,
          nextSource: { id: workspaceId, grants: [{ feature: "hostedAccess", expiresAt: new Date(Date.now() + 3_600_000) }] }, actor, now: new Date() });
        await db.query("UPDATE momo_workspaces SET status = 'running' WHERE id = $1", [workspaceId]);
      });
    }
    const connect = async (workspaceId: string, source: string) => {
      const verifier = randomBytes(32).toString("base64url");
      const state = randomBytes(32).toString("base64url");
      const query = new URLSearchParams({ workspace: workspaceId, state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
      const response = await request(`/connect?${query}`, { base, source });
      assert.equal(response.status, 302);
      const id = new URL(response.headers.get("location")!).searchParams.get("request")!;
      return { id, verifier, state, endpoint: `${prefix}/hosted-connect/${id}` };
    };
    const allowed = await connect(alphaWorkspace, "192.0.2.203");
    const outside = await connect(betaWorkspace, "192.0.2.204");
    const browser = new BrowserCookies();
    const signedIn = await callback(await start(browser, "login", "192.0.2.205", `/connect?request=${allowed.id}`), browser);
    assert.equal(signedIn.status, 303);
    assert.equal(new URL(signedIn.headers.get("location")!).search, `?request=${allowed.id}`);
    assert.equal((await request(allowed.endpoint, { base, browser })).status, 403);
    await transaction(database.pool, db => setWorkspaceMember(db, actor, alphaWorkspace, owner.userId, "member"));
    const review = await request(allowed.endpoint, { base, browser });
    assert.equal(review.status, 200);
    const payload = await review.json();
    assert.equal(payload.role, "member");
    assert.equal((await request(`${allowed.endpoint}/deny`, { base, browser, method: "POST", body: { reviewProof: payload.reviewProof } })).status, 404);
    assert.equal((await request(outside.endpoint, { base, browser })).status, 404);
    assert.equal((await request(`${outside.endpoint}/complete`, { base, browser, method: "POST", body: { reviewProof: payload.reviewProof } })).status, 404);
    assert.equal((await database.pool.query("SELECT status FROM momo_handoff_requests WHERE id = $1", [outside.id])).rows[0].status, "pending");
    assert.equal((await database.pool.query("SELECT 1 FROM momo_handoff_reviews WHERE request_id = $1", [outside.id])).rowCount, 0);
    const approved = await request(`${allowed.endpoint}/complete`, { base, browser, method: "POST", body: { reviewProof: payload.reviewProof } });
    assert.equal(approved.status, 200);
    const destination = new URL((await approved.json()).callback);
    assert.equal(destination.origin, "https://alpha-runtime.example.test");
    assert.equal(destination.searchParams.get("state"), allowed.state);
    const consume = () => request("/api/handoff/consume", { base, method: "POST", origin: null,
      body: { workspace: alphaWorkspace, code: destination.searchParams.get("code"), verifier: allowed.verifier } });
    const consumed = await consume();
    assert.equal(consumed.status, 200);
    const grant = (await consumed.json()).grant;
    assert.equal((await consume()).status, 401);
    assert.equal((await request("/api/auth/sign-out", { base, browser, method: "POST", body: {} })).status, 200);
    assert.equal((await request("/api/handoff/check", { base, method: "POST", origin: null, body: { workspace: alphaWorkspace, grant } })).status, 200);
  });

  await t.test("scope metadata fails closed and unlink deletes scoped sessions without touching OTP", async () => {
    const browser = new BrowserCookies();
    assert.equal((await callback(await start(browser, "login", "192.0.2.206"), browser)).status, 303);
    const row = (await database.pool.query<{ id: string; oidcEpoch: number }>('SELECT id, "oidcEpoch" FROM "session" WHERE "userId" = $1 AND "oidcLinkId" IS NOT NULL', [owner.userId])).rows[0];
    await assert.rejects(readOidcSessionScope(database.pool, config, randomUUID(), owner.userId), { code: "oidc_session_unavailable" });
    await assert.rejects(readOidcSessionScope(database.pool, { ...config, oidc: undefined }, row.id, owner.userId), { code: "oidc_session_unavailable" });
    await database.pool.query('UPDATE "session" SET "oidcEpoch" = "oidcEpoch" + 1 WHERE id = $1', [row.id]);
    const denied = await request(`${prefix}/session`, { base, browser });
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.code, "oidc_session_unavailable");
    await database.pool.query('UPDATE "session" SET "oidcEpoch" = $2 WHERE id = $1', [row.id, row.oidcEpoch]);
    assert.equal((await request(`${prefix}/session`, { base, browser })).status, 200);
    assert.equal((await request(`${oidc}/self`, { base, method: "DELETE", headers: { authorization: `Bearer ${owner.bearer}` } })).status, 401);
    assert.equal((await request(`${oidc}/self`, { base, method: "DELETE", browser: secondOtp.browser })).status, 403);
    const pending = await start(owner.browser, "link", "192.0.2.207");
    assert.equal((await request(`${oidc}/self`, { base, method: "DELETE", browser: owner.browser })).status, 204);
    assert.equal((await request(`${prefix}/session`, { base: replica, browser })).status, 401);
    assert.equal((await callback(pending, owner.browser)).status, 400);
    assert.equal((await request(`${prefix}/session`, { base, browser: owner.browser })).status, 200);
    assert.equal((await database.pool.query("SELECT 1 FROM momo_oidc_identities WHERE user_id = $1", [owner.userId])).rowCount, 1);
    assert.equal((await request(`${oidc}/self`, { base, method: "DELETE", browser: owner.browser })).status, 204);
    assert.equal((await callback(await start(owner.browser, "link", "192.0.2.207"), owner.browser)).status, 303);
  });

  await t.test("session issuance rechecks stored scope before returning any session cookie", async () => {
    const browser = new BrowserCookies();
    const before = await count();
    await database.pool.query(`CREATE FUNCTION fixture_oidc_epoch_race() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      UPDATE "session" SET "oidcEpoch" = "oidcEpoch" + 1 WHERE id = NEW.id; RETURN NEW; END $$`);
    await database.pool.query(`CREATE TRIGGER fixture_oidc_epoch_race AFTER INSERT ON "session"
      FOR EACH ROW WHEN (NEW."oidcLinkId" IS NOT NULL) EXECUTE FUNCTION fixture_oidc_epoch_race()`);
    try {
      const response = await callback(await start(browser, "login", "192.0.2.212"), browser);
      assert.equal(response.status, 303);
      assert.equal(new URL(response.headers.get("location")!).pathname, "/login");
      assert.equal(response.headers.getSetCookie().length, 1);
      assert.match(response.headers.getSetCookie()[0], /Max-Age=0/iu);
      assert.equal(browser.header("/workspaces"), "");
      assert.equal(await count(), before);
    } finally {
      await database.pool.query('DROP TRIGGER fixture_oidc_epoch_race ON "session"');
      await database.pool.query("DROP FUNCTION fixture_oidc_epoch_race()");
    }
  });

  await t.test("member removal deletes consent and pending links, and reinvitation cannot revive scoped sessions", async () => {
    const invite = async () => {
      assert.equal((await request(`${prefix}/organizations/${alpha}/invitations`, { base, browser: owner.browser, method: "POST", body: { email: "other@example.test", role: "member" } })).status, 201);
      const text = mailbox.messages.findLast(message => message.to === "other@example.test")!.text;
      const token = new URL(text.match(/http[^\s]+/u)![0]).searchParams.get("token");
      assert.equal((await request(`${prefix}/invitations/accept`, { base, browser: outsider.browser, method: "POST", body: { token } })).status, 200);
    };
    await invite();
    assert.equal((await request(oidc, { base, browser: outsider.browser })).status, 403);
    issuer.setNextClaimOverrides({ sub: "member-subject", email: "other@example.test" });
    assert.equal((await callback(await start(outsider.browser, "link", "192.0.2.208"), outsider.browser)).status, 303);
    issuer.setNextClaimOverrides({ sub: "member-subject" });
    const browser = new BrowserCookies();
    assert.equal((await callback(await start(browser, "login", "192.0.2.209"), browser)).status, 303);
    const pending = await start(outsider.browser, "link", "192.0.2.210");
    assert.equal((await request(`${prefix}/organizations/${alpha}/members/${outsider.userId}`, { base, browser: owner.browser, method: "DELETE" })).status, 204);
    assert.equal((await request(`${prefix}/session`, { base: replica, browser })).status, 401);
    assert.equal((await callback(pending, outsider.browser)).status, 400);
    assert.equal((await request(`${prefix}/session`, { base, browser: outsider.browser })).status, 200);
    await invite();
    const attempt = new BrowserCookies();
    issuer.setNextClaimOverrides({ sub: "member-subject" });
    const denied = await callback(await start(attempt, "login", "192.0.2.211"), attempt);
    assert.equal(new URL(denied.headers.get("location")!).pathname, "/login");
    assert.equal((await database.pool.query("SELECT 1 FROM momo_oidc_links WHERE organization_id = $1 AND user_id = $2", [alpha, outsider.userId])).rowCount, 0);
    assert.equal((await request(`${prefix}/workspaces?organizationId=${beta}`, { base, browser: owner.browser })).status, 200);
  });

  await t.test("failed exchange spends verified state and approval disable fences other replicas", async () => {
    const browser = new BrowserCookies();
    const bad = await start(browser, "login", "192.0.2.16");
    issuer.setNextSignature("invalid");
    const rejected = await callback(bad, browser);
    assert.equal(rejected.status, 303);
    assert.equal(new URL(rejected.headers.get("location")!, config.origin).pathname, "/login");
    assert.equal((await callback(bad, browser)).status, 400);
    assert.equal(await count('"oidcLinkId" IS NOT NULL'), 0);
    const linked = await callback(await start(browser, "login", "192.0.2.16"), browser);
    assert.equal(linked.status, 303);
    assert.equal((await request(`${prefix}/session`, { base: replica, browser })).status, 200);
    const pendingBrowser = new BrowserCookies();
    const pending = await start(pendingBrowser, "login", "192.0.2.16");
    assert.equal((await ownerRoute(false)).status, 200);
    assert.equal(await count('"oidcLinkId" IS NOT NULL'), 0);
    assert.equal((await request(`${prefix}/session`, { base: replica, browser })).status, 401);
    assert.equal((await callback(pending, pendingBrowser, { base: replica })).status, 400);
    assert.equal((await request(`${prefix}/session`, { base: replica, browser: owner.browser })).status, 200);
    assert.equal((await request("/api/auth/sign-out", { base: replica, browser, method: "POST", body: {} })).status, 200);
    assert.equal(browser.header("/workspaces"), "");
    assert.equal((await ownerRoute(true)).status, 200);
    const obsolete = new BrowserCookies();
    const unavailable = await callback(await start(obsolete, "login", "192.0.2.213"), obsolete);
    assert.equal(new URL(unavailable.headers.get("location")!).pathname, "/login");
    assert.equal(await count('"oidcLinkId" IS NOT NULL'), 0);
    const withoutConfiguration = await newServer({ ...serverOptions, config: { ...config, oidc: undefined } });
    assert.equal((await request(oidc, { base: withoutConfiguration, browser: owner.browser, method: "PUT", body: { enabled: false } })).status, 200);
    assert.equal((await database.pool.query("SELECT enabled FROM momo_oidc_approvals WHERE provider_id = $1", [provider.id])).rows[0].enabled, false);
  });
});
