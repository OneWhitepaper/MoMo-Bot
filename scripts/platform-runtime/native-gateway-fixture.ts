import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import type { IncomingMessage, ServerResponse } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { transaction } from "../../apps/platform/src/database.ts";
import { handleModelBridge } from "../../apps/platform/src/model-bridge.ts";
import { resolveModelSubject, setModelAssignment } from "../../apps/platform/src/model-access.ts";
import { createNewApiGateway } from "../../apps/platform/src/new-api-gateway.ts";
import type { GatewayUsage } from "../../apps/platform/src/new-api-gateway.ts";
import { ensureWorkspaceModelBearer, readWorkspaceModelBearer, withRuntimeKey } from "../../apps/platform/src/runtime-credentials.ts";
import { bindWorkspaceRuntime, replaceWorkspaceEntitlementSource } from "../../apps/platform/src/workspace-access.ts";
import { fixtureAccountWorkspace, startRuntimePlatformFixture } from "../../apps/platform/test/runtime-fixture.ts";
import { createManagementGatewayFixture } from "../platform-gateway/management-fixture.mjs";
// @ts-expect-error Native fixture support also runs as standalone JavaScript in the release container.
import { chat, responses, messages, gpt, claude, markers, payload, events, readResult, nextToolTurn, cacheUsage, observeRequest } from "../platform-gateway/upstream.mjs";

const exec = promisify(execFile);
const binary = "/tmp/momo-gw-fixture.eeWDtR/new-api-fixture-full";
const binarySha = "42a08219aeaabaa297e455adb9138383a778e16fa21ec610956da384562b3203";
const nativePaths = { messages: "/v1/messages", responses: "/v1/responses", chat: "/v1/chat/completions" } as const;
const bridgePaths = { messages: `/anthropic${nativePaths.messages}`, responses: `/openai${nativePaths.responses}`, chat: `/openrouter${nativePaths.chat}` };
type Protocol = keyof typeof nativePaths;
type Mode = "pause-after-first-frame" | "abort" | "tool-cycle" | "long-context" | "native-failover" | "suite";
const seed = "1000000";

async function until<T>(check: () => Promise<T | false>, label: string): Promise<T> {
  const end = Date.now() + 12_000;
  do {
    const result = await check();
    if (result !== false) return result;
    await delay(60);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${label}.`);
}

async function redisFixture() {
  const name = `momo-a4-redis-${randomUUID()}`;
  const owner = randomUUID();
  const docker = (...argv: string[]) => exec("docker", argv, { timeout: 20_000 });
  async function inspect() {
    try { return JSON.parse((await docker("inspect", "--format", "{{json .}}", name)).stdout) as { Id: string; Name: string; Config: { Labels: Record<string, string> } }; }
    catch (error) { if (error && typeof error === "object" && "stderr" in error && /no such (object|container)/i.test(String(error.stderr))) return null; throw error; }
  }
  async function close() {
    const match = await inspect();
    if (!match) return;
    assert.equal(match.Name, `/${name}`);
    assert.equal(match.Config.Labels["momo.fixture.owner"], owner);
    assert.equal(match.Config.Labels["momo.fixture"], "a4-redis");
    await docker("rm", "--force", match.Id);
    assert.equal(await inspect(), null);
  }
  try {
    const { stdout } = await docker("run", "--detach", "--rm", "--name", name, "--label", "momo.fixture=a4-redis", "--label", `momo.fixture.owner=${owner}`, "--publish", "127.0.0.1::6379", "--tmpfs", "/data", "redis:7.4-alpine", "redis-server", "--save", "", "--appendonly", "no");
    const id = stdout.trim();
    assert.equal((await inspect())?.Id, id);
    const port = Number((await docker("port", id, "6379/tcp")).stdout.trim().match(/^127\.0\.0\.1:(\d+)$/)?.[1]);
    assert.ok(Number.isInteger(port));
    await until(async () => (await docker("exec", id, "redis-cli", "ping")).stdout.trim() === "PONG", "owned Redis");
    return { id, port, close };
  } catch (error) { await close(); throw error; }
}

async function createFixture() {
  assert.equal(createHash("sha256").update(await readFile(binary)).digest("hex"), binarySha);
  const redis = await redisFixture();
  let native: Awaited<ReturnType<typeof createManagementGatewayFixture>> | undefined;
  let platform: Awaited<ReturnType<typeof startRuntimePlatformFixture>> | undefined;
  const cleanup = async () => {
    try { await platform?.close(); }
    finally { try { await native?.close(); } finally { await redis.close(); } }
  };
  try {
    const n = native = await createManagementGatewayFixture({ binary, batchRedisPort: redis.port });
    const gateway = createNewApiGateway({ origin: n.managementOrigin, serviceCredential: n.serviceCredential });
    const secretKey = randomBytes(32);
    const p = platform = await startRuntimePlatformFixture({ managementGateway: gateway, gatewayRelayOrigin: n.relayOrigin, runtimeKey: secretKey });
    const nativeInfo = JSON.parse(await readFile(join(n.evidence, "fixture.json"), "utf8")) as { pid: number; upstreamOrigin: string };
    await p.recordEvidence({ event: "a4_owned_dependencies", redisId: redis.id, redisPort: redis.port, nativeEvidence: n.evidence, nativePid: nativeInfo.pid, relayOrigin: n.relayOrigin, managementOrigin: n.managementOrigin, upstreamOrigin: nativeInfo.upstreamOrigin, binarySha });
    return { ...p, native: n, gateway, secretKey, async close() {
      await cleanup();
      await p.recordEvidence({ event: "a4_owned_dependencies_removed", redisId: redis.id, nativePid: nativeInfo.pid });
    } };
  } catch (error) { await cleanup(); throw error; }
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;
const catalog = { anthropic: ["claude-3-5-sonnet-20241022"], openai: ["gpt-4o"], openrouter: ["gpt-4o"] };
const assignment = { catalog, credentialQuota: "500000", credentialTtlSeconds: 300 };
async function addWorkspace(f: Fixture, label: string, funded = seed) {
  const account = await f.login(`${label}@example.test`);
  const workspace = await fixtureAccountWorkspace(f, account.cookie, `Bridge ${label}`);
  const accountId = (await f.pool.query<{ id: string }>("SELECT id FROM momo_billing_accounts WHERE organization_id = $1", [workspace.organizationId])).rows[0].id;
  const wallet = await f.gateway.createAccount(randomUUID(), accountId);
  await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [accountId, wallet.walletId]);
  await f.native.fundWallet(accountId, funded);
  const actor = { kind: "operator" as const, id: "bridge-fixture" };
  const binding = await transaction(f.pool, client => bindWorkspaceRuntime(client, actor, workspace.id, "https://runtime.example.test"));
  const subject = { kind: "workspace" as const, organizationId: workspace.organizationId, workspaceId: workspace.id, bindingId: binding.bindingId };
  async function grant(next: boolean, previous: boolean) {
    const sourceId = workspace.id;
    await transaction(f.pool, async client => {
      const prior = previous ? (await client.query<{ id: string }>("SELECT id FROM momo_product_entitlement_sources WHERE workspace_id=$1 AND revoked_at IS NULL", [workspace.id])).rows[0].id : null;
      await replaceWorkspaceEntitlementSource(client, { workspaceId: workspace.id, sourceKind: "direct_operator", previousSourceId: prior, nextSource: next ? { id: sourceId, grants: [{ feature: "managedModels", expiresAt: new Date(Date.now() + 3600_000) }] } : null, actor, now: new Date() });
    });
  }
  await grant(true, false);
  await setModelAssignment(f.pool, { workspaceId: workspace.id }, assignment);
  async function issue() {
    const inputs = { pool: f.pool, gateway: f.gateway, secretKey: f.secretKey, subject };
    return until(async () => {
      const ready = await ensureWorkspaceModelBearer(inputs);
      if (ready.status !== "ready") return false;
      const bearer = await transaction(f.pool, client => readWorkspaceModelBearer(client, { subject, secretKey: f.secretKey, now: new Date() }));
      assert.equal(bearer?.bearerId, ready.bearerId);
      assert.ok(bearer);
      return bearer;
    }, "real A3 producer");
  }
  async function status(value: "registered" | "provisioning" | "running") { await f.pool.query("UPDATE momo_workspaces SET status=$1 WHERE id=$2", [value, workspace.id]); }
  return { ...workspace, accountId, walletId: wallet.walletId, account, subject, grant, issue, status };
}

type Workspace = Awaited<ReturnType<typeof addWorkspace>>;
const modelFor = (protocol: Protocol) => protocol === "messages" ? claude as string : gpt as string;
const route = (workspace: Workspace, protocol: Protocol) => `/api/gateway/${workspace.slug}${bridgePaths[protocol]}`;
const bearerHeader = (token: string) => ({ authorization: `Bearer ${token}` });

function send(f: Fixture, workspace: Workspace, protocol: Protocol, token: string, body: Record<string, unknown>, init: RequestInit = {}) {
  return fetch(f.platformOrigin + route(workspace, protocol), { method: "POST", body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(15_000), ...init, headers: { ...bearerHeader(token), "content-type": "application/json", ...(protocol === "messages" ? { "anthropic-version": "2023-06-01" } : {}), ...init.headers } });
}

async function desktopModel(f: Fixture, owner: Workspace) {
  await setModelAssignment(f.pool, { organizationId: owner.organizationId }, assignment);
  const begin = await f.request("/api/desktop/enrollment", { ...postJson({ deviceName: "Synthetic model client", platform: "darwin" }) });
  assert.equal(begin.status, 200);
  const flow = await begin.json() as { userCode: string; deviceCode: string };
  const approval = await f.request(`/api/platform/v1/desktop-enrollments/${flow.userCode}/approve`, postJson({ organizationId: owner.organizationId }, { cookie: owner.account.cookie }));
  assert.equal(approval.status, 200);
  const delivery = await f.request("/api/desktop/enrollment/token", postJson({ deviceCode: flow.deviceCode }));
  assert.equal(delivery.status, 200);
  const { accessToken } = await delivery.json() as { accessToken: string };
  const session = await f.request("/api/desktop/session", { headers: bearerHeader(accessToken) });
  assert.equal(session.status, 200);
  const { modelAccessToken } = await session.json() as { modelAccessToken: string };
  assert.ok(modelAccessToken.startsWith("omg_"));
  return modelAccessToken;
}

function postJson(body: unknown, headers: Record<string, string> = {}): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
}

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer({}, handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let closing: Promise<void> | undefined;
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close() {
    closing ??= new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    return closing;
  } };
}

async function checkRedirect(f: Fixture, path: string, token: string) {
  let redirected = 0;
  let requests = 0;
  let allowlisted = false;
  const requestBody = '{ "model": "gpt-4o", "input": "synthetic relay test" }\n';
  const firstFrame = 'event: response.created\ndata: {"type":"response.created"}\n\n';
  const destination = await listen((_, res) => { redirected++; res.end(); });
  const relay = await listen(async (req, res) => {
    requests++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    allowlisted = req.url === "/v1/responses" && req.headers["content-type"] === "application/json"
      && req.headers.accept === "text/event-stream" && req.headers.authorization?.startsWith("Bearer sk-") === true
      && ["cookie", "forwarded", "openai-organization", "x-organization-id", "x-momo-request-id", "x-forwarded-host"].every(name => !req.headers[name])
      && Buffer.concat(chunks).equals(Buffer.from(requestBody));
    if (requests === 1) res.writeHead(307, { location: destination.origin + "/unexpected" }).end();
    else res.writeHead(200, { "content-type": "text/event-stream" }).write(firstFrame);
  });
  const platform = await listen(async (req, res) => {
    if (!await handleModelBridge(req, res, { pool: f.pool, secretKey: f.secretKey, relayOrigin: relay.origin })) res.writeHead(404).end();
  });
  try {
    const init = postJson({}, {
      ...bearerHeader(token), cookie: "fixture=synthetic", forwarded: "for=198.51.100.1", "openai-organization": "fixture",
      "x-organization-id": "fixture", "x-momo-request-id": "client-controlled", "x-forwarded-host": "example.test", accept: "text/event-stream",
    });
    const send = () => fetch(platform.origin + path, { ...init, body: requestBody, signal: AbortSignal.timeout(5000) });
    const response = await send();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "gateway_unavailable");
    assert.notEqual(response.headers.get("x-momo-request-id"), "client-controlled");
    assert.equal(requests, 1);
    assert.equal(redirected, 0);
    assert.equal(allowlisted, true);
    const streamed = await send();
    assert.equal(streamed.status, 200);
    const reader = streamed.body!.getReader();
    const seen = await reader.read();
    assert.equal(new TextDecoder().decode(seen.value), firstFrame);
    await relay.close();
    await assert.rejects(reader.read());
    assert.equal(requests, 2);
    assert.equal(allowlisted, true);
    return { status: response.status, redirectRequests: requests - 1, redirected, allowlisted, bytePreserved: true, brokenStreamTerminated: true };
  } finally { try { await platform.close(); } finally { try { await relay.close(); } finally { await destination.close(); } } }
}

async function rowFor(f: Fixture, w: Workspace, id: string): Promise<GatewayUsage> {
  return until(async () => (await f.gateway.listUsage(w.accountId)).items.find(row => row.requestId === id) ?? false, "native management usage row");
}

function requestIds(response: Response) {
  const momo = response.headers.get("x-momo-request-id");
  const native = response.headers.get("x-oneapi-request-id");
  assert.match(momo ?? "", /^[0-9a-f-]{36}$/);
  assert.match(native ?? "", /^[A-Za-z0-9_-]+$/);
  assert.notEqual(momo, native);
  return { momo: momo!, native: native! };
}

async function platformLedger(f: Fixture) {
  const candidates = (await f.pool.query<{ tablename: string }>(`SELECT tablename FROM pg_tables WHERE schemaname='public'
    AND tablename ~ '(billing|gateway|quota|ledger|wallet|debit|usage)' AND tablename ~ '^[a-z_]+$' ORDER BY tablename`)).rows;
  return Object.fromEntries(await Promise.all(candidates.map(async ({ tablename }) => [tablename, (await f.pool.query(`SELECT to_jsonb(row) AS value FROM "${tablename}" row ORDER BY to_jsonb(row)::text`)).rows])));
}

function rawStatus(origin: string, path: string, headers: string[], method = "POST", body = ""): Promise<{ status: number | undefined; error?: { code?: string } }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(origin, { path, headers: ["host", new URL(origin).host, ...headers], method, timeout: 8000 }, res => {
      let bytes = "";
      res.setEncoding("utf8");
      res.on("data", value => { bytes += value; });
      res.on("error", reject);
      res.on("end", () => { try { resolve({ status: res.statusCode, ...JSON.parse(bytes) }); } catch (error) { reject(error); } });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("Fixture raw HTTP timeout.")));
    req.end(body);
  });
}

export async function exerciseBridgeAuthority() {
  const f = await createFixture();
  try {
    const a = await addWorkspace(f, "authority-a");
    const b = await addWorkspace(f, "authority-b");
    const { token } = await a.issue();
    await b.status("running");
    const path = route(a, "responses");
    const body = { model: modelFor("responses"), input: "synthetic" };
    const observed: Record<string, number> = {};
    async function check(name: string, response: Promise<Response>, expected: number, code?: string) {
      const reply = await response;
      assert.equal(reply.status, expected, name);
      if (code) assert.equal((await reply.json()).error.code, code, name); else await reply.body?.cancel();
      assert.ok(reply.headers.has("x-momo-request-id"), name);
      assert.equal(reply.headers.has("x-oneapi-request-id"), false, name);
      observed[name] = reply.status;
    }
    const denied = (name: string) => check(name, send(f, a, "responses", token, body), 401, "invalid_model_bearer");
    await denied("registered");
    await a.status("provisioning");
    await denied("provisioning");
    await a.status("running");
    await check("wrong-tenant-slug", send(f, b, "responses", token, body), 401, "invalid_model_bearer");
    const desktopToken = await desktopModel(f, b);
    const desktopPath = "/api/desktop/gateway/openai/v1/responses";
    await check("desktop-on-workspace", send(f, a, "responses", desktopToken, body), 401, "invalid_model_bearer");
    await check("workspace-on-desktop", fetch(f.platformOrigin + desktopPath, postJson(body, bearerHeader(token))), 401, "invalid_model_bearer");
    await check("cookie-only", fetch(f.platformOrigin + path, { method: "POST", headers: { cookie: a.account.cookie }, body: JSON.stringify(body) }), 401, "invalid_model_bearer");
    await check("wrong-method", fetch(f.platformOrigin + path, { headers: bearerHeader(token) }), 405, "model_method_not_allowed");
    await check("resource-id", fetch(f.platformOrigin + path + "/123", { method: "POST" }), 404, "model_route_not_found");
    await check("query-tail", fetch(f.platformOrigin + path + "?q=1", { method: "POST" }), 404, "model_route_not_found");
    await check("unknown-model", send(f, a, "responses", token, { ...body, model: "unknown" }), 403, "model_not_allowed");
    await check("billing-metadata", send(f, a, "responses", token, { ...body, metadata: { billing_account_id: b.accountId } }), 400, "invalid_billing_metadata");
    await check("encoding", send(f, a, "responses", token, body, { headers: { "content-encoding": "gzip" } }), 415, "identity_required");
    for (const [name, target, headers, expected] of [
      ["encoded-slash", path.replace("/v1/responses", "/v1%2fresponses"), [], 404],
      ["encoded-dot", path.replace("/v1/responses", "/v1/%2e/responses"), [], 404],
      ["double-bearer", path, ["authorization", `Bearer ${token}`, "authorization", `Bearer ${token}`], 401],
      ["body-limit", path, ["authorization", `Bearer ${token}`, "content-type", "application/json", "content-length", String(32 * 1024 * 1024 + 1)], 413],
    ] as const) {
      const raw = await rawStatus(f.platformOrigin, target, [...headers]);
      assert.equal(raw.status, expected, name);
      observed[name] = raw.status;
    }
    const ambiguous = '{"model":"unknown","m\\u006fdel":"gpt-4o","input":"synthetic"}';
    await check("duplicate-model", fetch(f.platformOrigin + path, { ...postJson({}, bearerHeader(token)), body: ambiguous }), 400, "invalid_json");
    const redirect = await checkRedirect(f, path, token);
    const issued = await a.issue();
    async function withExpiredCutoff(table: "momo_model_bearers" | "momo_runtime_credentials", id: string, name: string) {
      const old = (await f.pool.query<{ authority_expires_at: Date }>(`SELECT authority_expires_at FROM ${table} WHERE id=$1`, [id])).rows[0].authority_expires_at;
      await f.pool.query(`UPDATE ${table} SET authority_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [id]);
      try { await denied(name); }
      finally { await f.pool.query(`UPDATE ${table} SET authority_expires_at=$2 WHERE id=$1`, [id, old]); }
    }
    await withExpiredCutoff("momo_model_bearers", issued.bearerId, "expired-bearer-authority");
    await withExpiredCutoff("momo_runtime_credentials", issued.credentialId, "expired-native-authority");
    await a.grant(false, true);
    await denied("revoked-entitlement");
    await a.grant(true, false);
    await denied("retained-after-regrant");
    assert.equal(f.native.upstreamCalls().length, 0);
    assert.equal((await f.gateway.listUsage(a.accountId)).items.length, 0);
    assert.equal((await f.gateway.listUsage(b.accountId)).items.length, 0);
    await f.recordEvidence({ event: "a4_authority", observed, redirect });
  } finally { await f.close(); }
}

export async function exerciseBridgeDeadline(phase: "authorization" | "key-acquisition" | "pool-acquisition" | "stream", expire: () => void) {
  const f = await createFixture();
  let holder: Parameters<typeof readWorkspaceModelBearer>[0] | undefined;
  let gateRelease: (() => void) | undefined;
  let endpoint: Awaited<ReturnType<typeof listen>> | undefined;
  let handled: Promise<boolean> | undefined;
  let incoming: IncomingMessage | undefined;
  let outgoing: ServerResponse | undefined;
  let releasedLate = false;
  let lateReleases = 0;
  let latePid: number | undefined;
  const leases: { backend: number; releases: number; destroyed: boolean }[] = [];
  try {
    const a = await addWorkspace(f, `deadline-${phase}`);
    const { token } = await a.issue();
    await a.status("running");
    async function track(client: Parameters<typeof readWorkspaceModelBearer>[0]) {
      const backend = (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const observed = { backend, releases: 0, destroyed: false };
      leases.push(observed);
      return new Proxy(client, { get(lease, key) {
        if (key === "release") return (destroy: boolean) => {
          observed.releases++;
          observed.destroyed = destroy === true;
          if (phase === "pool-acquisition") { releasedLate = observed.destroyed; lateReleases++; latePid = backend; }
          lease.release(destroy);
        };
        const value = Reflect.get(lease, key);
        return typeof value === "function" ? value.bind(lease) : value;
      } });
    }
    let pool = new Proxy(f.pool, { get(target, property) {
      if (property === "connect") return async () => track(await target.connect());
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    let acquireStarted = false;
    if (phase === "pool-acquisition") {
      const gate = new Promise<void>(resolve => { gateRelease = resolve; });
      pool = new Proxy(f.pool, { get(target, property) {
        if (property === "connect") return async () => {
          acquireStarted = true;
          await gate;
          return track(await target.connect());
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    } else if (phase !== "stream") {
      holder = await f.pool.connect();
      await holder.query("BEGIN");
      if (phase === "authorization") await holder.query("LOCK TABLE momo_model_bearers IN ACCESS EXCLUSIVE MODE");
      else await holder.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [a.organizationId]);
    }
    endpoint = await listen((req, res) => {
      incoming = req;
      outgoing = res;
      handled = handleModelBridge(req, res, { pool, relayOrigin: f.native.relayOrigin, secretKey: f.secretKey });
    });
    await f.recordEvidence({ event: "a4_deadline_listener", phase, origin: endpoint.origin, pid: process.pid });
    const body = phase === "stream" ? payload(responses, { stream: true, cancelled: true }) : payload(responses);
    const reply = fetch(endpoint.origin + route(a, "responses"), { ...postJson(body, bearerHeader(token)), signal: AbortSignal.timeout(8000) })
      .then(response => ({ response, error: null }), error => ({ response: null, error }));
    let pendingPid: number | undefined;
    let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    if (phase === "pool-acquisition") await until(async () => acquireStarted, "blocked pool acquisition");
    else if (phase === "stream") {
      const result = await reply;
      assert.ok(result.response);
      assert.equal(result.response.status, 200);
      streamReader = result.response.body!.getReader();
      assert.ok((await streamReader.read()).value?.length);
      assert.equal((await f.pool.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND state='idle in transaction'")).rowCount, 0);
    } else {
      pendingPid = await until(async () => {
        const prefix = phase === "authorization" ? "WITH identity AS" : "SELECT id FROM momo_organizations WHERE id = ANY";
        const result = await f.pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND left(query,length($1::text))=$1", [prefix]);
        assert.ok(result.rows.length <= 1);
        return result.rows[0]?.pid ?? false;
      }, "real PostgreSQL lock wait");
    }
    await until(async () => incoming?.complete === true, "completed incoming HTTP request");
    const expiredAt = performance.now();
    const socket = outgoing!.socket!;
    expire();
    assert.equal(outgoing?.destroyed || outgoing?.writableEnded, true, "Expiry closes the response before pending SQL or a stream completes");
    const responseCloseMs = Math.round(performance.now() - expiredAt);
    const bytesAtExpiry = socket.bytesWritten;
    await until(async () => handled ? Promise.race([handled.then(() => true), delay(30, false)]) : false, "deadline handler completion");
    const handlerCompleteMs = Math.round(performance.now() - expiredAt);
    if (phase === "pool-acquisition") {
      gateRelease!();
      await until(async () => releasedLate, "late acquired lease destroyed exactly once");
      assert.equal(lateReleases, 1);
      pendingPid = latePid;
    }
    if (pendingPid) await until(async () => (await f.pool.query("SELECT pid FROM pg_stat_activity WHERE pid=$1", [pendingPid])).rowCount === 0, "cancelled PostgreSQL backend removed while the fixture lock is still held");
    const backendGoneMs = pendingPid ? Math.round(performance.now() - expiredAt) : undefined;
    let holderStillBlocks = false;
    if (holder) {
      const contender = await f.pool.connect();
      try {
        await contender.query("BEGIN");
        await assert.rejects(phase === "authorization" ? contender.query("LOCK TABLE momo_model_bearers IN ACCESS SHARE MODE NOWAIT") : contender.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE NOWAIT", [a.organizationId]), { code: "55P03" });
        holderStillBlocks = true;
      } finally { try { await contender.query("ROLLBACK"); } finally { contender.release(); } }
    }
    if (streamReader) {
      await assert.rejects(streamReader.read());
      await until(async () => f.native.upstreamCalls().at(-1)?.closed === true, "deadline abort reaches native provider");
      assert.equal(f.native.upstreamCalls().at(-1)?.finished, false);
    } else {
      const result = await reply;
      assert.ok(result.error);
      assert.equal(f.native.upstreamCalls().length, 0);
    }
    assert.ok(leases.every(lease => lease.releases === 1));
    assert.equal(socket.bytesWritten, bytesAtExpiry);
    await f.recordEvidence({ event: "a4_deadline", phase, requestComplete: incoming!.complete, responseDestroyed: outgoing!.destroyed, responseEnded: outgoing!.writableEnded, responseCloseMs, handlerCompleteMs, backendGoneMs, holderStillBlocks, lateResponseBytes: socket.bytesWritten - bytesAtExpiry, handlerCompleted: true, leases, ...(pendingPid ? { cancelledBackend: pendingPid } : {}), lateLeaseDestroyed: releasedLate, upstreamAttempts: f.native.upstreamCalls().length });
  } finally {
    gateRelease?.();
    if (holder) { try { await holder.query("ROLLBACK"); } finally { holder.release(); } }
    await endpoint?.close();
    await handled;
    await f.close();
  }
}

export async function exerciseModelBridge({ protocol, fixtureMode }: { protocol: Protocol; fixtureMode: Mode }) {
  const f = await createFixture();
  try {
    const a = await addWorkspace(f, "stream-a");
    const b = await addWorkspace(f, "stream-b");
    const { token } = await a.issue();
    await a.status("running");
    const ledger = await platformLedger(f);
    const path = nativePaths[protocol];
    assert.equal(path, { messages, responses, chat }[protocol]);
    const makeBody = (options: Record<string, boolean> = {}) => payload(path, { stream: true, ...options }) as Record<string, unknown>;
    const markerBody = (marker: string) => ({ ...makeBody(), [protocol === "responses" ? "input" : "messages"]: [{ role: "user", content: marker }] });
    let firstFrameBeforeRelease = false;
    let nativeFailovers = 0;
    let providerNegativeControls = 0;
    const nativeRequestIds = new Set<string>();
    const settled: GatewayUsage[] = [];
    async function complete(body: Record<string, unknown>, withTools = false, testCache = false, parked = false, control?: { expected: Record<string, unknown>; name: string }) {
      const started = performance.now();
      const response = await send(f, a, protocol, token, body);
      assert.equal(response.status, 200, `native protocol ${protocol} returned ${response.status}`);
      const ids = requestIds(response);
      nativeRequestIds.add(ids.native);
      assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
      const reader = response.body!.getReader();
      const first = await reader.read();
      assert.ok(first.value?.length);
      const firstFrameAtMs = Math.round(performance.now() - started);
      const beforeRelease = f.native.upstreamCalls().length > 0 && !f.native.upstreamCalls().at(-1)!.finished;
      if (parked) {
        assert.equal(beforeRelease, true, 'First frame must arrive while the upstream is explicitly parked');
        assert.equal(f.native.releasePausedStreams(), 1);
      }
      const decoder = new TextDecoder();
      let text = decoder.decode(first.value, { stream: true });
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        text += decoder.decode(next.value, { stream: true });
      }
      text += decoder.decode();
      assert.ok(events(text).length > 1);
      readResult(path, text, true, withTools);
      const row = await rowFor(f, a, ids.native);
      assert.equal(row.model, modelFor(protocol));
      assert.ok(BigInt(row.quota) > 0n);
      settled.push(row);
      const cachedTokens = testCache ? cacheUsage(path, text) : undefined;
      const observed = f.native.upstreamCalls().at(-1)!;
      const expected = observeRequest(path, control?.expected ?? body);
      assert.equal(observed.path, path);
      assert.equal(observed.channel, "backup");
      assert.equal(observed.semantic.truncated, false);
      if (control) {
        assert.throws(() => assert.deepEqual(observed.semantic, expected), { code: "ERR_ASSERTION" });
        providerNegativeControls++;
        await f.recordEvidence({ event: "a4_provider_negative_control", protocol, control: control.name, ids, status: response.status, expected, observed: observed.semantic });
      } else assert.deepEqual(observed.semantic, expected, "Complete protocol-specific content must arrive at the real fake-provider socket");
      await f.recordEvidence({ event: "a4_completed", fixtureMode, protocol, ids, firstFrameAtMs, completeAtMs: Math.round(performance.now() - started), beforeRelease, cachedTokens, usage: row, requestBytes: Buffer.byteLength(JSON.stringify(body)), semantic: observed.semantic });
      if (testCache) assert.equal(cachedTokens, 4, `native ${protocol} cache usage`);
      return { text, beforeRelease, ids, semantic: observed.semantic };
    }
    const enabled = (mode: Mode) => fixtureMode === mode || fixtureMode === "suite";
    if (enabled("pause-after-first-frame")) firstFrameBeforeRelease = (await complete(markerBody(markers.pause), false, false, true)).beforeRelease;
    if (enabled("tool-cycle")) {
      let body = makeBody({ tools: true });
      for (let i = 0; i < 2; i++) {
        const { text, semantic } = await complete(body, true);
        assert.equal(semantic.turns.flatMap(turn => turn.blocks).filter(block => block.kind === "result").length, i);
        body = { ...body, ...nextToolTurn(path, body, text, `synthetic tool output ${i + 1}`) };
      }
      delete body.tools;
      const { semantic } = await complete(body);
      const exchanges = semantic.turns.flatMap(turn => turn.blocks).filter(block => block.kind === "call" || block.kind === "result");
      assert.deepEqual(exchanges.map(block => block.kind), ["call", "result", "call", "result"]);
      const calls = exchanges.filter(block => block.kind === "call");
      const results = exchanges.filter(block => block.kind === "result");
      assert.deepEqual(results.map(block => block.callId), calls.map(block => protocol === "responses" ? block.callId : block.id));
      assert.notDeepEqual(results[0].callId, results[1].callId);
      assert.notDeepEqual(results[0].value, results[1].value);
      if (fixtureMode === "suite") {
        for (const name of ["missing-tool-result", "mismatched-tool-result"] as const) {
          const broken = structuredClone(body);
          const turns = broken[protocol === "responses" ? "input" : "messages"] as Record<string, unknown>[];
          if (name === "missing-tool-result") turns.pop();
          else if (protocol === "responses") turns.at(-1)!.call_id = "call_missing_fixture";
          else if (protocol === "chat") turns.at(-1)!.tool_call_id = "call_missing_fixture";
          else (turns.at(-1)!.content as Record<string, unknown>[])[0].tool_use_id = "toolu_missing_fixture";
          await complete(broken, false, false, false, { expected: body, name });
        }
      }
    }
    if (enabled("long-context")) {
      const body = makeBody({ long: true });
      assert.ok(Buffer.byteLength(JSON.stringify(body)) > 65_536);
      const { semantic } = await complete(body);
      assert.equal(semantic.turnCount, 35);
      assert.ok(semantic.turns.flatMap(turn => turn.blocks).filter(block => block.kind === "text").reduce((sum, block) => sum + block.value!.bytes, 0) > 65_536);
      if (fixtureMode === "suite") {
        const broken = structuredClone(body);
        const turns = broken[protocol === "responses" ? "input" : "messages"] as Record<string, unknown>[];
        turns[1].content = "synthetic historical turn 0 truncated";
        await complete(broken, false, false, false, { expected: body, name: "truncated-history" });
      }
    }
    if (fixtureMode === "suite") await complete(markerBody(markers.cache), false, true);
    if (enabled("abort")) {
      for (const stopMode of ["stop", "disconnect"] as const) {
        const stop = new AbortController();
        let ids: ReturnType<typeof requestIds>;
        if (stopMode === "stop") {
          const response = await send(f, a, protocol, token, markerBody(markers.cancel), { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8000)]) });
          assert.equal(response.status, 200);
          ids = requestIds(response);
          const reader = response.body!.getReader();
          assert.ok((await reader.read()).value?.length);
          stop.abort();
        } else {
          ids = await new Promise((resolve, reject) => {
            const req = httpRequest(f.platformOrigin + route(a, protocol), { method: "POST", headers: { ...bearerHeader(token), "content-type": "application/json" }, timeout: 8000 }, response => {
              response.once("data", () => {
                const momo = response.headers["x-momo-request-id"], native = response.headers["x-oneapi-request-id"];
                req.destroy();
                if (typeof momo !== "string" || typeof native !== "string") reject(new Error("Missing native request identities."));
                else resolve({ momo, native });
              });
              response.once("error", reject);
            });
            req.once("error", reject);
            req.once("timeout", () => req.destroy(new Error("Raw model connection timed out.")));
            req.end(JSON.stringify(markerBody(markers.cancel)));
          });
        }
        const disconnectedAt = performance.now();
        nativeRequestIds.add(ids.native);
        await until(async () => f.native.upstreamCalls().at(-1)?.closed === true, `${protocol} ${stopMode} reaches provider`);
        assert.equal(f.native.upstreamCalls().at(-1)?.finished, false);
        const usage = await rowFor(f, a, ids.native);
        settled.push(usage);
        await f.recordEvidence({ event: "a4_cancellation", protocol, stopMode, ids, upstreamClosed: true, closeMs: Math.round(performance.now() - disconnectedAt), usage });
      }
    }
    if (enabled("native-failover")) {
      const before = f.native.upstreamCalls().length;
      const previousRows = (await f.gateway.listUsage(a.accountId)).items.length;
      await f.native.setNativeFailover(true);
      try {
        const { ids } = await complete(markerBody(markers.failover));
        const attempts = f.native.upstreamCalls().slice(before);
        assert.deepEqual(attempts.map(({ channel, status }) => ({ channel, status })), [{ channel: "primary", status: 503 }, { channel: "backup", status: 200 }]);
        assert.ok(attempts.every(call => call.path === path && call.model === modelFor(protocol) && call.finished));
        const rows = (await f.gateway.listUsage(a.accountId)).items;
        assert.equal(rows.length, previousRows + 1);
        assert.equal(rows.filter(row => row.requestId === ids.native).length, 1);
        nativeFailovers++;
        await f.recordEvidence({ event: "a4_native_failover", protocol, ids, attempts, settlementRows: rows.length - previousRows });
      } finally { await f.native.setNativeFailover(false); }
    }
    if (fixtureMode === "suite") {
      const other = await b.issue();
      await b.status("running");
      await f.native.fundWallet(b.accountId, "0");
      const before = f.native.upstreamCalls().length;
      const rejected = await send(f, b, protocol, other.token, makeBody());
      const ids = requestIds(rejected);
      nativeRequestIds.add(ids.native);
      const failure = await rejected.json() as { error: { code: string } };
      await f.recordEvidence({ event: "a4_native_exhausted", protocol, ids, status: rejected.status, code: failure.error.code });
      if (rejected.status !== 402) {
        const authorization = await resolveModelSubject(f.pool, other.token, { kind: "workspace", slug: b.slug });
        await withRuntimeKey({ pool: f.pool, secretKey: f.secretKey, authorization, async run(key) {
          const diagnostic = await fetch(f.native.relayOrigin + path, postJson(makeBody(), protocol === "messages" ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : bearerHeader(key)));
          const { error } = await diagnostic.json() as { error: { type?: string; code?: string; message?: string } };
          await f.recordEvidence({ event: "a4_native_exhausted_diagnostic", protocol, status: diagnostic.status, type: error.type, code: error.code, quotaMessage: /(?:insufficient|quota|余额|额度)/i.test(error.message ?? "") });
        } });
      }
      assert.equal(rejected.status, 402);
      assert.equal(failure.error.code, "insufficient_quota");
      assert.equal(f.native.upstreamCalls().length, before);
      assert.equal((await f.gateway.readAccount(b.accountId)).quota, "0");
      await f.native.fundWallet(b.accountId, seed);
      await a.grant(false, true);
      const revoked = await send(f, a, protocol, token, makeBody());
      assert.equal(revoked.status, 401);
      assert.equal(revoked.headers.has("x-oneapi-request-id"), false);
      assert.equal((await revoked.json()).error.code, "invalid_model_bearer");
      assert.equal(f.native.upstreamCalls().length, before);
      await f.recordEvidence({ event: "a4_revoked", protocol, status: revoked.status });
    }
    const nativeSettlementRows = (await f.gateway.listUsage(a.accountId)).items.length;
    const gatewayRequests = nativeRequestIds.size;
    const upstreamAttempts = f.native.upstreamCalls().length;
    assert.equal(nativeSettlementRows, settled.length);
    assert.equal(new Set(settled.map(row => row.requestId)).size, nativeSettlementRows);
    assert.equal((await f.gateway.listUsage(b.accountId)).items.length, 0);
    assert.equal((await f.gateway.readAccount(b.accountId)).quota, seed);
    const wallet = await f.gateway.readAccount(a.accountId);
    const charged = settled.reduce((sum, row) => sum + BigInt(row.quota), 0n);
    assert.equal(BigInt(seed) - BigInt(wallet.quota), charged);
    const platformDebits = Object.entries(await platformLedger(f)).filter(([table, data]) => JSON.stringify(data) !== JSON.stringify(ledger[table])).length;
    await f.recordEvidence({ event: "a4_reconciled", fixtureMode, protocol, firstFrameBeforeRelease, gatewayRequests, upstreamAttempts, nativeFailovers, providerNegativeControls, nativeSettlementRows, platformDebits, charged: charged.toString(), otherWalletRows: 0 });
    return { firstFrameBeforeRelease, gatewayRequests, upstreamAttempts, nativeFailovers, providerNegativeControls, nativeSettlementRows, platformDebits };

  } finally { await f.close(); }
}
