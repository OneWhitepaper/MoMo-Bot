import assert from "node:assert/strict";
import { execFile, fork, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request as requestHttp, type Server } from "node:http";
import { createServer, request as requestHttps } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { consoleFixture } from "../../apps/console/test/console-fixture.ts";
import { createPlatformServer } from "../../apps/platform/src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "../../apps/platform/test/fixture.ts";
import { listenOidcIssuers } from "../../apps/platform/test/oidc-issuer.ts";
import { workspaceOperator } from "../../apps/platform/test/runtime-fixture.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { freePortBlock } from "../../server/testing/ports.ts";

const exec = promisify(execFile);
const api = "/api/platform/v1";
const memberEmail = "oidc-member@example.test", ownerEmail = "oidc-owner@example.test";
const hashId = (value: string) => createHash("sha256").update(value).digest("hex");
const evidence = await mkdtemp(join(tmpdir(), "momo-oidc-fixture-"));
const home = join(evidence, "home");
await mkdir(home, { mode: 0o700 });
const lifecycle: Record<string, unknown>[] = [];
const record = async (entry: Record<string, unknown>) => {
  lifecycle.push(entry);
  await writeFile(join(evidence, "resources.json"), JSON.stringify(lifecycle, null, 2), { mode: 0o600 });
};
const stopping = new AbortController();
const cleanup: { name: string; stop(): Promise<void> }[] = [];
let stage = "initialization";
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stopping.abort(new Error(signal)));

async function listen(server: Server, name: string, scheme = "http") {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const { port } = server.address() as AddressInfo;
  cleanup.push({ name, async stop() {
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
    await record({ event: "listener_closed", name, port, pid: process.pid });
  } });
  await record({ event: "listener_bound", name, port, pid: process.pid });
  return `${scheme}://127.0.0.1:${port}`;
}
function forwardTo(target: URL, allow: (path: string) => boolean = () => true, keepHost = false) {
  return (incoming: import("node:http").IncomingMessage, outgoing: import("node:http").ServerResponse) => {
    const path = incoming.url?.split("?", 1)[0] ?? "";
    if (!allow(path)) { outgoing.writeHead(404).end(); return; }
    const headers = keepHost ? incoming.headers : { host: target.host,
      ...(incoming.headers["content-type"] ? { "content-type": incoming.headers["content-type"] } : {}),
      ...(incoming.headers["content-length"] ? { "content-length": incoming.headers["content-length"] } : {}),
    };
    const proxy = requestHttp({ hostname: target.hostname, port: Number(target.port), path: incoming.url, method: incoming.method,
      headers, timeout: 5_000 }, res => {
      outgoing.writeHead(res.statusCode ?? 502, res.headers); res.once("error", () => outgoing.destroy()); res.pipe(outgoing);
    });
    proxy.once("error", () => { if (outgoing.headersSent) outgoing.destroy(); else outgoing.writeHead(502).end(); });
    proxy.once("timeout", () => proxy.destroy());
    outgoing.once("close", () => { if (!outgoing.writableFinished) proxy.destroy(); });
    incoming.once("error", () => proxy.destroy()).pipe(proxy);
  };
}
const fixtureUrl = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const mailbox = createMailbox();
function takeMail(email: string, subject: RegExp, pattern: RegExp) {
  const index = mailbox.messages.findLastIndex(mail => mail.to === email && subject.test(mail.subject));
  const value = index < 0 ? undefined : mailbox.messages.splice(index, 1)[0].text.match(pattern)?.[1];
  if (!value) throw new Error("Expected fixture mail was not delivered.");
  return value;
}
const takeOtp = (email: string) => takeMail(email, /验证码/u, /\b([0-9]{8})\b/u);
function call(origin: string, path: string, method = "GET", body?: unknown, cookie?: string) {
  const target = new URL(path, origin);
  assert.equal(target.origin, origin);
  return fetch(target, { method, redirect: "manual", signal: AbortSignal.timeout(10_000), headers: {
    ...(cookie ? { cookie } : {}), origin,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
function waitForChild<T>(child: ChildProcess, type: string, timeout: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const finish = () => {
      clearTimeout(deadline);
      stopping.signal.removeEventListener("abort", aborted);
      child.off("message", message).off("exit", exited).off("error", failed);
    };
    const failed = () => { finish(); reject(new Error(`Owned ${type} process failed.`)); };
    const exited = () => failed();
    const aborted = () => failed();
    const message = (value: unknown) => {
      if ((value as { type?: string }).type !== type) return;
      finish(); resolve(value as T);
    };
    const deadline = setTimeout(failed, timeout);
    child.on("message", message).once("exit", exited).once("error", failed);
    stopping.signal.addEventListener("abort", aborted, { once: true });
    if (stopping.signal.aborted) aborted();
  });
}
function ownedChild(entry: string, env: NodeJS.ProcessEnv, name: string) {
  const child = fork(entry, [], { cwd: home, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, ...env },
    execArgv: ["--experimental-strip-types"], stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.on("error", () => {});
  cleanup.push({ name, async stop() {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 20_000 });
    if (child.pid && child.exitCode === null && child.signalCode === null) throw new Error("Owned process exit unconfirmed.");
    if (child.pid) await exited;
    await record({ event: "process_stopped", name, pid: child.pid, exitCode: child.exitCode, signal: child.signalCode });
  } });
  return child;
}

try {
  console.log(`OIDC fixture evidence: ${evidence}`);
  const database = await createFixtureDatabase(stopping.signal);
  cleanup.push({ name: "postgres", async stop() { await database.close(); await record({ event: "container_removed", id: database.containerId }); } });
  await record({ event: "container_started", id: database.containerId, port: Number(new URL(database.databaseUrl).port) });
  stage = "bootstrap accounts and organization";
  const pre = createTestConfig("http://127.0.0.1:1");
  const seed = await listen(createPlatformServer({ config: pre, pool: database.pool, sendMail: mailbox.sendMail }), "platform-seed");
  pre.origin = seed;
  pre.allowedOrigins.push(seed);
  const otp = async (email: string) => {
    const sent = await call(seed, "/api/auth/email-otp/send-verification-otp", "POST", { email, type: "sign-in" });
    assert.equal(sent.status, 200);
    const verified = await call(seed, "/api/auth/sign-in/email-otp", "POST", { email, otp: takeOtp(email) });
    assert.equal(verified.status, 200);
    const cookie = verified.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
    assert.ok(cookie);
    const session = await call(seed, `${api}/session`, "GET", undefined, cookie);
    assert.equal(session.status, 200);
    return { cookie, userId: (await session.json() as { user: { id: string } }).user.id };
  };
  const owner = await otp(ownerEmail), member = await otp(memberEmail);
  const makeOrganization = async (name: string) => {
    const result = await call(seed, `${api}/organizations`, "POST", { name }, owner.cookie);
    assert.equal(result.status, 201);
    return (await result.json() as { organization: { id: string } }).organization.id;
  };
  const alpha = await makeOrganization("OIDC fixture alpha"), beta = await makeOrganization("OIDC fixture beta");
  const invite = async (organizationId: string) => {
    const sent = await call(seed, `${api}/organizations/${organizationId}/invitations`, "POST", { email: memberEmail, role: "member" }, owner.cookie);
    assert.equal(sent.status, 201);
    const token = takeMail(memberEmail, /组织邀请/u, /[?&]token=([A-Za-z0-9_-]{43})/u);
    const joined = await call(seed, `${api}/invitations/accept`, "POST", { token }, member.cookie);
    assert.equal(joined.status, 200);
  };
  await invite(alpha);
  await invite(beta);
  const makeWorkspace = async (organizationId: string, name: string, slug: string) => {
    const result = await call(seed, `${api}/workspaces`, "POST", { organizationId, name, slug }, owner.cookie);
    assert.equal(result.status, 201);
    return (await result.json() as { workspace: { id: string; slug: string } }).workspace;
  };
  const workspace = await makeWorkspace(alpha, "Alpha acceptance workspace", "alpha-oidc-fixture");
  await makeWorkspace(beta, "Beta unrelated workspace", "beta-oidc-fixture");

  stage = "start issuer, production platform and console";
  const certificate = join(home, "fixture.crt"), privateKey = join(home, "fixture.key");
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost", "-addext",
    "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", privateKey, "-out", certificate], { timeout: 10_000 });
  await chmod(privateKey, 0o600);
  const tls = { key: await readFile(privateKey), cert: await readFile(certificate) };
  let consoleListener: ReturnType<typeof forwardTo> | undefined;
  const consoleFront = await listen(createServer(tls, (request, response) => {
    if (!consoleListener) { response.writeHead(503).end(); return; }
    consoleListener(request, response);
  }), "console-https", "https");
  const consoleOrigin = consoleFront.replace("127.0.0.1", "localhost");
  const issuers = await listenOidcIssuers([
    { consoleOrigin, email: memberEmail, prefix: "/alpha" },
    { consoleOrigin, email: memberEmail, prefix: "/beta", providerId: randomUUID(), clientId: "fixture-client-beta", clientSecret: "fixture-secret-beta" },
  ]);
  const [alphaIssuer, betaIssuer] = issuers.issuers;
  cleanup.push({ name: "issuer", async stop() { await issuers.close(); await record({ event: "listener_closed", name: "issuer", port: Number(new URL(issuers.origin).port), pid: process.pid }); } });
  await record({ event: "listener_bound", name: "issuer", port: Number(new URL(issuers.origin).port), pid: process.pid });
  const proxySecret = randomBytes(32).toString("base64url");
  const config = { ...pre, origin: consoleOrigin, allowedOrigins: [consoleOrigin], consoleOrigin, proxySecret, trustedProxyPeers: ["127.0.0.1"], oidc: {
    consoleOrigin, stateKey: randomBytes(32), providers: new Map([[alpha, { ...alphaIssuer.provider, organizationId: alpha, label: "Fixture Alpha IdP" }],
      [beta, { ...betaIssuer.provider, organizationId: beta, label: "Fixture Beta IdP" }]]),
  } };
  const platformOrigin = await listen(createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail,
    oidcTransport: { loopbackOrigin: issuers.origin } }), "platform");
  const consoleServer = await consoleFixture(platformOrigin, proxySecret, undefined, { origin: consoleOrigin });
  const consolePort = Number(new URL(consoleServer.origin).port);
  consoleListener = forwardTo(new URL(consoleServer.origin), undefined, true);
  cleanup.push({ name: "console", async stop() {
    await consoleServer.stop();
    await record({ event: "process_stopped", name: "console", pid: consoleServer.pid, port: consolePort, homeRemoved: true });
  } });
  await record({ event: "process_ready", name: "console", pid: consoleServer.pid, port: consolePort, home: consoleServer.home });

  stage = "start isolated hosted runtime and engine";
  const backchannel = createServer(tls, forwardTo(new URL(platformOrigin), path => ["/connect", "/api/handoff/consume", "/api/handoff/check"].includes(path)));
  const handoffOrigin = await listen(backchannel, "handoff", "https");
  const operator = await workspaceOperator({ pool: database.pool, recordEvidence: record });
  cleanup.push({ name: "operator", stop: operator.close });
  const runtimePort = await freePortBlock([0]);
  const runtimeOrigin = `https://127.0.0.1:${runtimePort}`;
  const tokenPath = join(operator.home, "runtime-token");
  await operator.run("bind", workspace.id, "--origin", runtimeOrigin, "--token-file", tokenPath);
  await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
  const token = (await readFile(tokenPath, "utf8")).trim();
  const binding = await database.pool.query<{ id: string }>("SELECT id FROM momo_runtime_bindings WHERE workspace_id = $1 AND revoked_at IS NULL", [workspace.id]);
  assert.equal(binding.rowCount, 1);
  const bindingId = binding.rows[0].id;
  const runtime = ownedChild(fixtureUrl("oidc-runtime-fixture.ts"), { NODE_EXTRA_CA_CERTS: certificate, TMPDIR: tmpdir() }, "runtime-adapter");
  const runtimeReady = waitForChild<{ engine: { pid: number; url: string; dataDir: string } }>(runtime, "ready", 35_000);
  runtime.send({ runtimeOrigin, platformOrigin: handoffOrigin, workspace, certificate, privateKey, bindingId, token, home });
  const { engine } = await runtimeReady;
  await record({ event: "process_ready", name: "runtime-adapter", pid: runtime.pid, port: runtimePort, engine: { pid: engine.pid, url: engine.url, home: engine.dataDir } });
  const readiness = await new Promise<{ status?: number; data: unknown }>((resolve, reject) => {
    const request = requestHttps(`${runtimeOrigin}/api/health/hosted`, { ca: tls.cert, headers: { authorization: `Bearer ${token}` }, timeout: 5_000 }, response => {
      let body = "";
      response.setEncoding("utf8").on("data", chunk => { body += chunk; });
      response.once("error", reject).once("end", () => { try { resolve({ status: response.statusCode, data: JSON.parse(body) }); } catch (error) { reject(error); } });
    });
    request.once("error", reject).once("timeout", () => request.destroy()).end();
  });
  assert.deepEqual(readiness, { status: 200, data: { workspace: workspace.id, slug: workspace.slug, bindingId, ready: true } });
  const ready = await database.pool.query(`UPDATE momo_workspaces w SET status = 'running'
    WHERE w.id = $1 AND w.slug = $2 AND w.status IN ('registered','provisioning') AND EXISTS (
      SELECT 1 FROM momo_runtime_bindings b WHERE b.workspace_id = w.id AND b.id = $3 AND b.origin = $4 AND b.revoked_at IS NULL
    )`, [workspace.id, workspace.slug, bindingId, runtimeOrigin]);
  assert.equal(ready.rowCount, 1);
  await record({ event: "synthetic_readiness_confirmed", status: readiness.status, workspace: hashId(workspace.id) });

  stage = "production browser scenario";
  const info = { version: 1, fixtureKind: "momo-oidc", consoleOrigin, platformOrigin, issuerOrigin: issuers.origin, handoffOrigin, runtimeOrigin,
    organizationIds: { alpha, beta }, callbackPaths: { alpha: alphaIssuer.callbackUrl.pathname, beta: betaIssuer.callbackUrl.pathname }, evidenceDirectory: evidence } as const;
  const receipt = join(evidence, "fixture.json");
  await writeFile(receipt, JSON.stringify(info, null, 2), { mode: 0o600 });
  const browser = ownedChild(fixtureUrl("oidc-browser-qa.mjs"), {
    OMB_VERIFY_PLAYWRIGHT: process.env.OMB_VERIFY_PLAYWRIGHT, OMB_VERIFY_BROWSER_CHROME: process.env.OMB_VERIFY_BROWSER_CHROME,
  }, "browser-qa");
  browser.on("message", (message: { type: string; id: number; action: string; kind?: string; stage?: string }) => {
    if (message.type === "stage" && /^[a-z0-9_-]{1,64}$/u.test(message.stage ?? "")) {
      console.log(`OIDC browser: ${message.stage}`);
      return;
    }
    if (message.type !== "fixture-control" || !Number.isSafeInteger(message.id)) return;
    void (async () => {
      switch (message.action) {
        case "otp": return takeOtp(message.kind === "owner" ? ownerEmail : memberEmail);
        case "cancel": alphaIssuer.cancelNextAuthorization(); return true;
        case "issuer-counts": return { alpha: { ...alphaIssuer.counters }, beta: { ...betaIssuer.counters } };
        case "expire-alpha-flow": {
          alphaIssuer.beforeNextAuthorizationRedirect(async () => {
            const expired = await database.pool.query(`UPDATE momo_oidc_flows SET created_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute'
              WHERE organization_id = $1 AND provider_id = $2 AND intent = 'login' AND expires_at > now()`, [alpha, alphaIssuer.provider.id]);
            assert.equal(expired.rowCount, 1);
          });
          return true;
        }
        case "advance-start-budget-clock": {
          const result = await database.pool.query(`UPDATE "rateLimit" SET "lastRequest" = "lastRequest" - 61000
            WHERE "key" LIKE '%|/momo-oidc/start'`);
          return (result.rowCount ?? 0) > 0;
        }
        case "workspace-grant": await operator.run("member", workspace.id, "--user", member.userId, "--role", "member"); return true;
        case "oidc-session-count": return (await database.pool.query<{ count: number }>('SELECT count(*)::integer AS count FROM "session" WHERE "oidcLinkId" IS NOT NULL')).rows[0].count;
        default: throw new Error("Unknown fixture control.");
      }
    })().then(value => { if (browser.connected) browser.send({ id: message.id, value }); }, () => { if (browser.connected) browser.send({ id: message.id, failed: true }); });
  });
  const done = waitForChild<{ passed: boolean; stage: string }>(browser, "done", 210_000);
  browser.send({ receipt, memberEmail, ownerEmail });
  const result = await done;
  assert.match(result.stage, /^[a-z0-9_-]{1,64}$/u);
  stage = result.stage;
  assert.equal(result.passed, true);
  console.log("OIDC isolated browser acceptance passed.");
} catch {
  process.exitCode = 1;
  console.error(`OIDC fixture failed at ${stage}. Safe evidence: ${evidence}`);
} finally {
  for (const item of cleanup.reverse()) {
    try { await item.stop(); } catch { process.exitCode = 1; console.error(`OIDC cleanup could not confirm ${item.name}. Evidence: ${evidence}`); }
  }
  try {
    await rm(home, { recursive: true, force: true });
    await record({ event: "home_removed", path: home });
  } catch { process.exitCode = 1; console.error(`OIDC cleanup could not confirm temporary home removal: ${home}`); }
}
