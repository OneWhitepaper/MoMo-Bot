import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket } from "ws";
import { expect, it } from "vitest";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const source = (path: string) => JSON.stringify(pathToFileURL(join(ROOT, path)).href);
type Child = { process: ChildProcess; ready: Promise<Record<string, unknown>>; rpc(op: string, payload?: Record<string, unknown>): Promise<any> };
function child(entry: string, env: NodeJS.ProcessEnv, logPath: string): Child {
  const fd = openSync(logPath, "a", 0o600);
  let process: ChildProcess;
  try { process = spawn(globalThis.process.execPath, ["--experimental-strip-types", entry], { cwd: ROOT, env, stdio: ["ignore", fd, fd, "ipc"] }); }
  finally { closeSync(fd); }
  const waiting = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  let id = 0;
  let readyResolve!: (value: Record<string, unknown>) => void, readyReject!: (error: Error) => void;
  const ready = new Promise<Record<string, unknown>>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const readyTimer = setTimeout(() => readyReject(new Error(`Fixture child startup timed out: ${logPath}`)), 45_000);
  process.on("message", (raw: unknown) => {
    const message = raw as { ready?: Record<string, unknown>; id?: number; result?: unknown; error?: string };
    if (message.ready) { clearTimeout(readyTimer); readyResolve(message.ready); return; }
    const call = message.id === undefined ? undefined : waiting.get(message.id);
    if (!call) return;
    clearTimeout(call.timer); waiting.delete(message.id!);
    if (message.error) call.reject(new Error(message.error)); else call.resolve(message.result);
  });
  process.on("exit", code => {
    clearTimeout(readyTimer); const error = new Error(`Fixture child exited (${code}): ${logPath}`); readyReject(error);
    for (const call of waiting.values()) { clearTimeout(call.timer); call.reject(error); } waiting.clear();
  });
  return { process, ready, rpc(op, payload = {}) {
    const key = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(key); reject(new Error(`Fixture RPC ${op} timed out: ${logPath}`)); }, 20_000);
      waiting.set(key, { resolve, reject, timer });
      process.send({ id: key, op, ...payload });
    });
  } };
}

it("uses separate platform and runtime processes for PKCE sign-in, exact logout, quiet stream revocation and outage recovery", async () => {
  const port = await freePortBlock([0, 1]);
  const home = mkdtempSync(join(tmpdir(), "momo-hosted-processes-"));
  const evidenceRoot = join(tmpdir(), "openmausbot-verification-evidence");
  mkdirSync(evidenceRoot, { recursive: true });
  const logPath = join(evidenceRoot, `hosted-processes-${port}-${process.pid}.log`);
  const receiptPath = `${logPath}.json`;
  const runtimeOrigin = `https://127.0.0.1:${port}`, platformOrigin = `https://127.0.0.1:${port + 1}`;
  const keyPath = join(home, "fixture-key.pem"), certPath = join(home, "fixture-cert.pem");
  const receipts: unknown[] = [];
  let platform: Child | undefined, runtime: Child | undefined;
  const connections: Array<() => void> = [];
  const failures: unknown[] = [];
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { stdio: "ignore", timeout: 10_000 });
    const cert = readFileSync(certPath);
    const platformEntry = join(home, "platform.mjs");
    writeFileSync(platformEntry, `
import { createServer } from "node:https";
import { readFileSync } from "node:fs";
import { startRuntimePlatformFixture, fixtureAccountWorkspace, fixtureJson, workspaceOperator } from ${source("apps/platform/test/runtime-fixture.ts")};
const fixture = await startRuntimePlatformFixture();
const operator = await workspaceOperator(fixture);
const account = await fixture.login("runtime-member@example.test");
const workspace = await fixtureAccountWorkspace(fixture, account.cookie, "Independent hosted fixture");
let outage = false;
const server = createServer({ key: readFileSync(${JSON.stringify(keyPath)}), cert: readFileSync(${JSON.stringify(certPath)}) }, async (req, res) => {
  try {
    if (outage === "stall") return;
    if (outage) { res.writeHead(503).end(); return; }
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([key, value]) => key !== "host" && typeof value === "string"));
    const reply = await fixture.request(req.url, { method: req.method, headers, body: Buffer.concat(chunks) });
    res.writeHead(reply.status, Object.fromEntries(reply.headers)); res.end(Buffer.from(await reply.arrayBuffer()));
  } catch { res.writeHead(503).end(); }
});
await new Promise(resolve => server.listen(${port + 1}, "127.0.0.1", resolve));
async function stop() { await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); await operator.close(); await fixture.close(); }
process.on("message", async message => {
  try {
    let result;
    if (message.op === "bind") {
      await operator.run("bind", workspace.id, "--origin", ${JSON.stringify(runtimeOrigin)}, "--token-file", ${JSON.stringify(join(home, "runtime-binding-token"))});
      await operator.run("member", workspace.id, "--user", account.userId, "--role", "admin");
      await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
      await fixture.pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [workspace.id]);
      result = { syntheticRuntimeBinding: true };
    } else if (message.op === "approve") {
      const connect = new URL(message.location);
      if (connect.origin !== ${JSON.stringify(platformOrigin)} || connect.pathname !== "/connect" || connect.searchParams.get("workspace") !== workspace.id) throw new Error("Unexpected runtime connect destination");
      const entered = await fixture.request(connect.pathname + connect.search);
      if (entered.status !== 302) throw new Error("Connect returned " + entered.status);
      const requestId = new URL(entered.headers.get("location")).searchParams.get("request");
      const endpoint = "/api/platform/v1/hosted-connect/" + requestId;
      const review = await fixture.request(endpoint, { headers: { cookie: account.cookie } });
      if (review.status !== 200) throw new Error("Review returned " + review.status);
      const { reviewProof } = await review.json();
      const done = await fixture.request(endpoint + "/complete", fixtureJson({ reviewProof }, { cookie: account.cookie }));
      if (done.status !== 200) throw new Error("Approval returned " + done.status);
      result = await done.json();
    } else if (message.op === "outage") { outage = message.mode; result = true;
    } else if (message.op === "role") { await operator.run("member", workspace.id, "--user", account.userId, "--role", message.role); result = true;
    } else if (message.op === "accountLive") { result = (await fixture.request("/api/platform/v1/session", { headers: { cookie: account.cookie } })).status === 200;
    } else if (message.op === "stop") { await stop(); result = { stopped: true, evidenceDirectory: fixture.evidenceDirectory, lifecycle: readFileSync(fixture.evidenceDirectory + "/evidence.jsonl", "utf8").trim().split("\\n").map(line => JSON.parse(line)) }; }
    else throw new Error("Unknown fixture operation");
    process.send({ id: message.id, result });
    if (message.op === "stop") setImmediate(() => process.exit(0));
  } catch (error) { process.send({ id: message.id, error: String(error) }); }
});
process.send({ ready: { workspace, platformOrigin: ${JSON.stringify(platformOrigin)}, evidenceDirectory: fixture.evidenceDirectory, pid: process.pid } });
`);
    const dockerHost = execFileSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { encoding: "utf8", timeout: 5_000 }).trim();
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, NODE_EXTRA_CA_CERTS: certPath, DOCKER_HOST: dockerHost };
    platform = child(platformEntry, env, logPath);
    const platformReady = await platform.ready;
    const workspace = platformReady.workspace as { id: string; slug: string };
    receipts.push({ platform: platformReady, home, logPath, runtimeOrigin });
    const runtimeEntry = join(home, "runtime.mjs");
    writeFileSync(runtimeEntry, `
import { createServer } from "node:https";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { WebSocketServer } from ${source("node_modules/ws/wrapper.mjs")};
import { SessionRegistry } from ${source("server/sessions.ts")};
import { parseCookies } from ${source("server/request-auth.ts")};
import { createWorkspaceAccess } from ${source("server/platform/workspace-access.ts")};
const sessions = new SessionRegistry({ file: ${JSON.stringify(join(home, "runtime-sessions.json"))}, portalMembership: true });
const streams = new Map(); const sockets = new Map();
function closeFor(id) { for (const res of streams.get(id) ?? []) res.end(); for (const ws of sockets.get(id) ?? []) ws.close(4001, "Workspace access changed"); }
sessions.onSessionRevoked(closeFor);
const adapter = createWorkspaceAccess({ sessions, cookieName: "momo_fixture", available: () => true,
  env: { MOMO_PLATFORM_ORIGIN: ${JSON.stringify(platformOrigin)}, MOMO_PUBLIC_ORIGIN: ${JSON.stringify(runtimeOrigin)}, MOMO_WORKSPACE_ID: ${JSON.stringify(workspace.id)}, MOMO_WORKSPACE_SLUG: ${JSON.stringify(workspace.slug)}, MOMO_WORKSPACE_MEMBERSHIP: "portal" }, closeSessionStreams: closeFor });
function record(req) { return sessions.authenticate(parseCookies(req.headers.cookie).get("momo_fixture")); }
async function authorize(req) { const session = record(req); if (!session) return { failure: { status: 401 } }; return { session, failure: await adapter.authorize(req, { kind: "session", session, via: "cookie", scopes: session.scopes }) }; }
const server = createServer({ key: readFileSync(${JSON.stringify(keyPath)}), cert: readFileSync(${JSON.stringify(certPath)}) }, async (req, res) => {
  try {
    const url = new URL(req.url, ${JSON.stringify(runtimeOrigin)});
    if (await adapter.handlePublic(req, res, url)) return;
    const { session, failure } = await authorize(req);
    if (failure) { res.writeHead(failure.status).end(); return; }
    if (url.pathname === "/events") {
      const owned = streams.get(session.id) ?? new Set(); streams.set(session.id, owned); owned.add(res);
      res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": quiet fixture\\n\\n"); res.on("close", () => owned.delete(res)); return;
    }
    if (url.pathname === "/logout" && req.method === "POST") sessions.revoke(session.id);
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ id: session.id, scopes: session.scopes }));
  } catch { res.writeHead(500).end(); }
});
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", async (req, socket, head) => {
  const { session, failure } = await authorize(req);
  if (failure) { socket.end("HTTP/1.1 " + failure.status + " Refused\\r\\nConnection: close\\r\\n\\r\\n"); return; }
  wss.handleUpgrade(req, socket, head, ws => {
    const owned = sockets.get(session.id) ?? new Set(); sockets.set(session.id, owned); owned.add(ws); ws.on("close", () => owned.delete(ws));
  });
});
let checking = null;
const timer = setInterval(() => { if (!checking) checking = adapter.revalidate().finally(() => { checking = null; }); }, 10_000);
await new Promise(resolve => server.listen(${port}, "127.0.0.1", resolve));
process.on("message", async message => {
  try {
    let result;
    if (message.op === "digest") { const session = sessions.record(message.sessionId); result = session ? createHash("sha256").update(session.userId.slice(7)).digest("hex") : null;
    } else if (message.op === "lookup") { result = adapter.consolePortalSession(message.digest)?.id ?? null;
    } else if (message.op === "live") { result = sessions.isLive(message.sessionId);
    } else if (message.op === "stop") { clearInterval(timer); if (checking) await checking; for (const id of streams.keys()) closeFor(id); for (const ws of wss.clients) ws.terminate(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); sessions.close(); result = true; }
    else throw new Error("Unknown fixture operation");
    process.send({ id: message.id, result }); if (message.op === "stop") setImmediate(() => process.exit(0));
  } catch (error) { process.send({ id: message.id, error: String(error) }); }
});
process.send({ ready: { pid: process.pid, port: ${port}, authorityInjected: true, enterpriseDirectoryPresent: false } });
`);
    runtime = child(runtimeEntry, { ...env, OMB_ENTERPRISE_DIR: join(home, "nonexistent-enterprise") }, logPath);
    receipts.push({ runtime: await runtime.ready });
    expect(platform.process.pid).not.toBe(runtime.process.pid);
    await platform.rpc("bind");
    const call = (path: string, cookie = "", method = "GET") => new Promise<{ status: number; location?: string; cookies: string[]; body: string }>((resolve, reject) => {
      const req = httpsRequest(runtimeOrigin + path, { ca: cert, method, headers: cookie ? { cookie } : {} }, res => {
        let body = ""; res.setEncoding("utf8").on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, location: res.headers.location, cookies: res.headers["set-cookie"] ?? [], body }));
      }); req.setTimeout(7_000, () => req.destroy(new Error("Owned runtime request timed out"))); req.on("error", reject); req.end();
    });
    const signIn = async () => {
      const start = await call("/api/auth/hosted/start"); expect(start.status).toBe(302);
      const { callback } = await platform!.rpc("approve", { location: start.location });
      const bound = new URL(callback); expect(bound.origin).toBe(runtimeOrigin);
      const done = await call(bound.pathname + bound.search, start.cookies[0].split(";", 1)[0]); expect(done.status).toBe(302);
      const cookie = done.cookies.find(value => value.startsWith("momo_fixture="))!.split(";", 1)[0];
      const identity = await call("/private", cookie); expect(identity.status).toBe(200);
      return { cookie, ...JSON.parse(identity.body) } as { cookie: string; id: string; scopes: string[] };
    };
    const quiet = async (cookie: string) => {
      let endSse!: () => void;
      const sseClosed = new Promise<number>(resolve => { endSse = () => resolve(performance.now()); });
      await new Promise<void>((resolve, reject) => {
        const req = httpsRequest(runtimeOrigin + "/events", { ca: cert, headers: { cookie } }, res => {
          if (res.statusCode !== 200) { reject(new Error("SSE connect status " + res.statusCode)); res.resume(); return; }
          res.on("end", endSse); res.on("close", endSse); res.once("data", () => resolve()); res.resume();
        }); req.on("error", reject); req.end(); connections.push(() => req.destroy());
      });
      const ws = new WebSocket(runtimeOrigin.replace("https:", "wss:") + "/browser", { ca: cert, headers: { cookie } });
      const wsClosed = new Promise<number>(resolve => ws.once("close", () => resolve(performance.now())));
      await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
      connections.push(() => ws.terminate());
      return { closed: Promise.all([sseClosed, wsClosed]) };
    };
    const waitQuiet = async (streams: Awaited<ReturnType<typeof quiet>>, changedAt: number, label: string) => {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const times = await Promise.race([streams.closed, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error(label + " quiet streams did not close")), 15_000); })]);
        const elapsed = times.map(time => time - changedAt); expect(Math.max(...elapsed)).toBeLessThanOrEqual(15_000);
        receipts.push({ event: label, quietSseClosedMs: elapsed[0], quietBrowserWebSocketClosedMs: elapsed[1] });
      } finally { if (deadline) clearTimeout(deadline); }
    };
    const first = await signIn(), surviving = await signIn();
    expect(first.scopes).toEqual(["admin", "client"]);
    const firstDigest = await runtime.rpc("digest", { sessionId: first.id }), secondDigest = await runtime.rpc("digest", { sessionId: surviving.id });
    expect(firstDigest).not.toBe(secondDigest);
    expect(await runtime.rpc("lookup", { digest: firstDigest })).toBe(first.id);
    expect(await runtime.rpc("lookup", { digest: secondDigest })).toBe(surviving.id);
    const logoutStreams = await quiet(first.cookie); const logoutAt = performance.now();
    expect((await call("/logout", first.cookie, "POST")).status).toBe(200);
    await waitQuiet(logoutStreams, logoutAt, "runtime_logged_out");
    expect(await runtime.rpc("lookup", { digest: firstDigest })).toBeNull();
    expect(await runtime.rpc("lookup", { digest: secondDigest })).toBe(surviving.id);
    expect(await platform.rpc("accountLive")).toBe(true);
    receipts.push({ exactDigestLogout: true, otherDigestPreserved: true, accountStillLive: true });
    const offlineStreams = await quiet(surviving.cookie); const offlineAt = performance.now();
    await platform.rpc("outage", { mode: "stall" }); await waitQuiet(offlineStreams, offlineAt, "stalled_platform_outage");
    expect(await runtime.rpc("live", { sessionId: surviving.id })).toBe(true);
    await platform.rpc("outage", { mode: true }); expect((await call("/private", surviving.cookie)).status).toBe(503);
    await platform.rpc("outage", { mode: false }); expect((await call("/private", surviving.cookie)).status).toBe(200);
    receipts.push({ outageStatus: 503, sameSessionRecovered: true });
    const demotedStreams = await quiet(surviving.cookie); const demotedAt = performance.now();
    await platform.rpc("role", { role: "member" }); await waitQuiet(demotedStreams, demotedAt, "membership_demoted");
    expect(await runtime.rpc("live", { sessionId: surviving.id })).toBe(false); expect((await call("/private", surviving.cookie)).status).toBe(401);
    const member = await signIn(); expect(member.scopes).toEqual(["client"]);
    const revokedStreams = await quiet(member.cookie); const revokedAt = performance.now();
    await platform.rpc("role", { role: "remove" }); await waitQuiet(revokedStreams, revokedAt, "membership_revoked");
    expect(await runtime.rpc("live", { sessionId: member.id })).toBe(false); expect((await call("/private", member.cookie)).status).toBe(401);
  } catch (error) { failures.push(error); } finally {
    for (const close of connections) close();
    if (runtime?.process.connected) { try { await runtime.rpc("stop"); } catch (error) { receipts.push({ runtimeStopError: String(error) }); failures.push(error); } }
    await waitForExit(runtime?.process, { graceMs: 10_000 });
    if (platform?.process.connected) { try { receipts.push({ platformCleanup: await platform.rpc("stop") }); } catch (error) { receipts.push({ platformStopError: String(error) }); failures.push(error); } }
    await waitForExit(platform?.process, { signal: platform?.process.connected ? "SIGTERM" : undefined, graceMs: 10_000 });
    await removeTempDir(home);
    if (existsSync(home)) failures.push(new Error("Owned fixture home remains: " + home));
    receipts.push({ homeRemoved: !existsSync(home), runtimeExited: runtime?.process.exitCode !== null || runtime?.process.signalCode !== null,
      platformExited: platform?.process.exitCode !== null || platform?.process.signalCode !== null });
    writeFileSync(receiptPath, JSON.stringify(receipts, null, 2));
    console.info(JSON.stringify({ hostedProcessEvidence: { logPath, receiptPath, receipts } }));
  }
  if (failures.length) throw new AggregateError(failures, "Owned hosted fixture failed; see " + receiptPath);
}, 100_000);
