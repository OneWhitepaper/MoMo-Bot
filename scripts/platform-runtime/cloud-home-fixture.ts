import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { addAbortListener, once } from "node:events";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request as plainRequest, type Server } from "node:http";
import { createServer as createTlsServer, request as secureRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { getCACertificates, setDefaultCACertificates, type TLSSocket } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createManagementGatewayFixture } from "../platform-gateway/management-fixture.mjs";
import { createNewApiGateway } from "../../apps/platform/src/new-api-gateway.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "../../apps/platform/test/fixture.ts";
import { createPlatformServer } from "../../apps/platform/src/server.ts";
import { registerCloudHome, setCloudHomeAssignment } from "../../apps/platform/src/cloud-home-machines.ts";
import { verificationServerArgs, verificationServerEnvironment } from "../control-omb.ts";
import { spawnWithSecrets } from "../../server/cloud-home-start.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { waitForExit } from "../../server/testing/cleanup.ts";
import { cloudPidAbsent, cloudPortClosed } from "./cloud-home-cleanup.ts";
import { createCloudHomeLifecycle } from "./cloud-home-lifecycle.ts";

export const cloudGatewaySha256 = "42a08219aeaabaa297e455adb9138383a778e16fa21ec610956da384562b3203";
const root = fileURLToPath(new URL("../../", import.meta.url));
const execute = promisify(execFile);
const catalog = { anthropic: ["claude-3-5-sonnet-20241022"], openai: ["gpt-4o"], openrouter: ["gpt-4o"] };
const assignment = { catalog, credentialQuota: "500000", credentialTtlSeconds: 300 };
const secretPattern = /\b(?:mch_|mchm_|omb_sess_|omd_|omg_|momo_runtime_|sk-)[A-Za-z0-9_-]{20,}/u;
export function cloudPublic(value: unknown): void { assert.equal(secretPattern.test(JSON.stringify(value)), false, "Cloud evidence contains a credential"); }
export function cloudSanitizeLog(value: string, secrets: readonly string[]): string {
  return secrets.reduce((text, secret) => text.replaceAll(secret, "[fixture credential]"), value)
    .replace(new RegExp(secretPattern.source, "gu"), "[fixture credential]").replace(/#code=[A-Za-z0-9_-]+/gu, "#code=[fixture pairing]")
    .replace(/(\[omb-turn\][^\n]*?\btext=)("(?:\\.|[^"\\])*")/gu, (whole, prefix: string, encoded: string) =>
      ["fixture-hello", "fixture-member", "fixture-offline-control"].includes(JSON.parse(encoded)) ? whole : `${prefix}"[fixture prompt]"`);
}
export async function cloudUntil<T>(run: () => Promise<T | false>, label: string, timeout = 20_000, signal?: AbortSignal): Promise<T> {
  const deadline = Date.now() + timeout;
  do { signal?.throwIfAborted(); const value = await run(); signal?.throwIfAborted(); if (value !== false) return value; await delay(100, undefined, { signal }); } while (Date.now() < deadline);
  throw new Error(`Cloud fixture timed out: ${label}`);
}
export async function verifyCloudFixtureInputs(input: { gatewayBinary: string; evidenceDirectory: string }): Promise<void> {
  assert.ok(isAbsolute(input.gatewayBinary) && isAbsolute(input.evidenceDirectory), "Absolute fixture paths required");
  try { await lstat(input.evidenceDirectory); throw new Error("Evidence must be a new directory"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  for (let path = dirname(input.evidenceDirectory); path !== dirname(path); path = dirname(path)) {
    if (["/tmp", "/var"].includes(path)) continue;
    assert.equal((await lstat(path)).isSymbolicLink(), false, "Evidence must not traverse a symlink");
  }
  const binary = await lstat(input.gatewayBinary);
  assert.ok(binary.isFile() && !binary.isSymbolicLink(), "Native binary must be a regular file");
  assert.equal(createHash("sha256").update(await readFile(input.gatewayBinary)).digest("hex"), cloudGatewaySha256, "Unaccepted native gateway digest");
}
export interface CloudModelRelay {
  path: string;
  momoRequestId: string;
  nativeRequestId: string;
  tlsProtocol: string;
  loopback: { localPort: number; peerPort: number };
}
export interface CloudHomeManifest {
  version: 1; fixtureKind: "momo.cloud-home"; owner: string; pid: number; evidenceDirectory: string; privateDirectory: string;
  gatewaySha256: string; consoleOrigin: string; platformOrigin: string; controlOrigin: string; homeOrigin: string; teamOrigin: string;
  caFile: string; active: boolean; [key: string]: unknown;
}
export function validateCloudHomeManifest(value: unknown): CloudHomeManifest {
  assert.ok(value && typeof value === "object"); const m = value as CloudHomeManifest;
  assert.equal(m.version, 1); assert.equal(m.fixtureKind, "momo.cloud-home"); assert.equal(m.active, true);
  assert.match(m.owner, /^[a-f0-9-]{36}$/u); assert.ok(Number.isSafeInteger(m.pid) && m.pid > 1);
  assert.equal(m.gatewaySha256, cloudGatewaySha256);
  for (const path of [m.evidenceDirectory, m.privateDirectory, m.caFile]) assert.ok(isAbsolute(path));
  const platform = new URL(m.platformOrigin), control = new URL(m.controlOrigin);
  assert.equal(platform.protocol, "https:"); assert.equal(platform.hostname, "127.0.0.1");
  assert.equal(control.protocol, "http:"); assert.equal(control.hostname, "127.0.0.1");
  for (const raw of [m.consoleOrigin, m.homeOrigin, m.teamOrigin]) {
    const url = new URL(raw); assert.equal(url.protocol, "https:"); assert.match(url.hostname, /^[a-z0-9-]+\.homes\.example\.test$/u); assert.equal(url.port, platform.port);
    assert.equal(url.username + url.password + url.search + url.hash, ""); assert.equal(url.pathname, "/");
  }
  for (const url of [platform, control]) { assert.equal(url.pathname, "/"); assert.equal(url.username + url.password + url.search + url.hash, ""); assert.ok(Number(url.port) > 1024); }
  cloudPublic(m); return m;
}
const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
async function listen(server: Server): Promise<number> { server.listen(0, "127.0.0.1"); await once(server, "listening"); return (server.address() as AddressInfo).port; }
async function closeServer(server: Server): Promise<void> { await new Promise<void>((done, fail) => { server.close(error => error ? fail(error) : done()); server.closeAllConnections(); }); }
export async function startCloudHomeFixture(input: { gatewayBinary: string; evidenceDirectory: string; signal?: AbortSignal }) {
  input.signal?.throwIfAborted();
  await verifyCloudFixtureInputs(input);
  input.signal?.throwIfAborted();
  const evidence = input.evidenceDirectory, owner = randomUUID();
  await mkdir(evidence, { mode: 0o700 });
  const privateDirectory = await mkdtemp(join(await realpath(tmpdir()), "momo-cloud-private-"));
  const listeners: number[] = [], childPids: number[] = [], secrets: string[] = [];
  let manifest: CloudHomeManifest | undefined, acceptanceFinished = false;
  const requests: Record<string, unknown>[] = [];
  const modelRelays = new Map<string, CloudModelRelay>();
  const originalCa = getCACertificates("default");
  const writeEvidence = async (file: string, value: unknown) => { cloudPublic(value); const text = JSON.stringify(value, null, 2) + "\n";
    for (const secret of secrets) assert.equal(text.includes(secret), false, "Cloud evidence contains an owned credential");
    await writeFile(join(evidence, file), text, { mode: 0o600 }); };
  const sanitize = (value: string) => cloudSanitizeLog(value, secrets);
  const lifecycle = createCloudHomeLifecycle(input.signal, async errors => {
      setDefaultCACertificates(originalCa);
      try { await rm(privateDirectory, { recursive: true, force: true }); } catch (error) { errors.push(error); }
      const closed = await Promise.all(listeners.map(async port => ({ port, closed: await cloudPortClosed(port) })));
      const processes = childPids.map(pid => ({ pid, stopped: cloudPidAbsent(pid) }));
      if (closed.some(value => !value.closed) || processes.some(value => !value.stopped)) errors.push(new Error("Owned fixture resource survived cleanup"));
      await writeEvidence("cleanup.json", { owner, listeners: closed, processes, privateDirectoryRemoved: !(await stat(privateDirectory).catch(() => false)), errors: errors.map(error => sanitize(String(error))) });
      const resultPath = join(evidence, "protocol-results.json");
      const result = await readFile(resultPath, "utf8").then(value => JSON.parse(value)).catch(() => null);
      if (result) await writeEvidence("protocol-results.json", { ...result, cleanupPending: false, cleanupConfirmed: errors.length === 0,
        complete: acceptanceFinished && result.reachedEnd === true && result.diagnosticCoreOnly === false && result.diagnosticDeliveryOnly === false && result.missing.length === 0 && errors.length === 0 });
      if (manifest) await writeEvidence("manifest.json", { ...manifest, active: false });
      if (errors.length) throw new AggregateError(errors, "Cloud fixture cleanup unconfirmed");
  });
  const { signal, close, registerCleanup } = lifecycle;
  const requestSignal = (timeout: number, caller?: AbortSignal | null) => AbortSignal.any([signal, AbortSignal.timeout(timeout), ...(caller ? [caller] : [])]);
  const listenOwned = async (server: Server) => {
    signal.throwIfAborted();
    const port = await listen(server);
    registerCleanup(() => closeServer(server)); listeners.push(port);
    return port;
  };
  async function initialize() {
    await chmod(privateDirectory, 0o700);
    signal.throwIfAborted();
    await execute("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=MoMo Cloud fixture CA", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:*.homes.example.test", "-keyout", join(privateDirectory, "key.pem"), "-out", join(privateDirectory, "ca.pem")], { timeout: 10_000 });
    const ca = await readFile(join(privateDirectory, "ca.pem")), key = await readFile(join(privateDirectory, "key.pem"));
    setDefaultCACertificates([...originalCa, ca.toString()]);
    const targets = new Map<string, { origin: string; cloud?: boolean }>();
    let platformDown = false, relayDown = false;
    const edge = createTlsServer({ key, cert: ca }, (request, response) => {
      if (request.method === "GET" && request.url === `/_momo-fixture/${owner}/identity`) {
        request.resume(); response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ owner, pid: process.pid, fixtureKind: "momo.cloud-home" })); return;
      }
      const target = targets.get(request.headers.host ?? "");
      if (!target || (platformDown && request.headers.host?.startsWith("127.0.0.1:"))) { request.resume(); response.writeHead(503).end(); return; }
      const destination = new URL(target.origin);
      const linuxRelay = request.headers.host === new URL(linuxPlatformOrigin).host;
      const headers = { ...request.headers }; delete headers["forwarded"]; delete headers["x-forwarded-for"]; delete headers["x-forwarded-proto"];
      if (target.cloud) { headers["x-forwarded-for"] = "203.0.113.9"; headers["x-forwarded-proto"] = "https"; }
      const call = plainRequest({ hostname: "127.0.0.1", port: destination.port, method: request.method, path: request.url, headers }, incoming => {
        const path = request.url ?? "", socket = request.socket as TLSSocket;
        const momoRequestId = incoming.headers["x-momo-request-id"], nativeRequestId = incoming.headers["x-oneapi-request-id"];
        if (linuxRelay && request.method === "POST"
          && /^\/api\/cloud\/momo\/v1\/gateway\/fixture-(?:home|team)\/(?:openai\/v1\/responses|openrouter\/v1\/chat\/completions|anthropic\/v1\/messages)$/u.test(path)
          && incoming.statusCode === 200 && incoming.headers["content-type"] === "text/event-stream"
          && typeof momoRequestId === "string" && /^[0-9a-f-]{36}$/u.test(momoRequestId)
          && typeof nativeRequestId === "string" && /^[A-Za-z0-9_-]{1,96}$/u.test(nativeRequestId)
          && socket.localAddress === "127.0.0.1" && socket.remoteAddress === "127.0.0.1" && socket.localPort && socket.remotePort) {
          const tlsProtocol = socket.getProtocol();
          if (tlsProtocol === "TLSv1.2" || tlsProtocol === "TLSv1.3") {
            modelRelays.set(momoRequestId, { path, momoRequestId, nativeRequestId, tlsProtocol, loopback: { localPort: socket.localPort, peerPort: socket.remotePort } });
            response.once("close", () => { modelRelays.delete(momoRequestId); });
          }
        }
        const outgoing = linuxRelay ? { ...incoming.headers, connection: "close" } : incoming.headers;
        response.writeHead(incoming.statusCode ?? 502, outgoing); incoming.pipe(response);
        incoming.on("error", () => response.destroy());
      });
      response.on("close", () => { if (!response.writableFinished) call.destroy(); }); call.on("error", () => { if (!response.headersSent) response.writeHead(503).end(); else response.destroy(); }); request.pipe(call);
    });
    const edgePort = await listenOwned(edge);
    const platformOrigin = `https://127.0.0.1:${edgePort}`, consoleOrigin = `https://console.homes.example.test:${edgePort}`;
    const tlsFetch = (async (value: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof value === "string" ? value : value instanceof URL ? value.href : value.url);
      assert.equal(url.protocol, "https:"); assert.equal(url.port, String(edgePort)); assert.ok(targets.has(url.host), "Unknown TLS fixture authority");
      return new Promise<Response>((done, fail) => {
        const call = secureRequest(url, { hostname: "127.0.0.1", servername: url.hostname, ca, method: init?.method ?? "GET", headers: { ...Object.fromEntries(new Headers(init?.headers)), host: url.host }, signal: requestSignal(20_000, init?.signal) }, incoming => {
          const headers = new Headers(); for (const [name, values] of Object.entries(incoming.headers)) if (values !== undefined) for (const entry of Array.isArray(values) ? values : [values]) headers.append(name, entry);
          requests.push({ surface: url.hostname, path: url.pathname, method: init?.method ?? "GET", status: incoming.statusCode });
          done(new Response([204, 304].includes(incoming.statusCode ?? 0) ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status: incoming.statusCode, headers }));
        }); call.on("error", fail); call.end(init?.body);
      });
    }) as typeof fetch;
    signal.throwIfAborted();
    const native = await createManagementGatewayFixture({ binary: input.gatewayBinary }); registerCleanup(() => native.close());
    const nativeInfo = JSON.parse(await readFile(join(native.evidence, "fixture.json"), "utf8")); childPids.push(nativeInfo.pid); listeners.push(Number(new URL(native.managementOrigin).port), Number(new URL(native.relayOrigin).port), Number(new URL(nativeInfo.upstreamOrigin).port));
    secrets.push(native.serviceCredential);
    const relay = createServer((request, response) => {
      if (relayDown) { request.resume(); response.writeHead(503, { "content-type": "application/json" }).end('{"error":{"message":"fixture unavailable"}}'); return; }
      const call = plainRequest(native.relayOrigin + request.url, { method: request.method, headers: request.headers }, incoming => { response.writeHead(incoming.statusCode ?? 502, incoming.headers); incoming.pipe(response); incoming.on("error", () => response.destroy()); });
      call.on("error", () => response.destroy()); response.on("close", () => { if (!response.writableFinished) call.destroy(); }); request.pipe(call);
    });
    const relayPort = await listenOwned(relay);
    signal.throwIfAborted();
    const database = await createFixtureDatabase(); registerCleanup(() => database.close());
    signal.throwIfAborted();
    const pool = database.pool, gateway = createNewApiGateway({ origin: native.managementOrigin, serviceCredential: native.serviceCredential }), runtimeKey = randomBytes(32);
    const mailbox = createMailbox(), config = { ...createTestConfig(platformOrigin), databaseUrl: database.databaseUrl, consoleOrigin, allowedOrigins: [platformOrigin, consoleOrigin], runtimeKey, gatewayRelayOrigin: `http://127.0.0.1:${relayPort}` };
    let working: Promise<unknown> | undefined, workerPaused = false, workerFailure: unknown;
    const platform = createPlatformServer({ config, pool, sendMail: mailbox.sendMail, managementGateway: gateway, cloudHomePairingFetch: tlsFetch,
      startRuntimeJobs(worker) {
        const timer = setInterval(() => {
          if (!signal.aborted && !workerPaused) working ??= worker.runOnce().catch(error => { workerFailure = error; }).finally(() => { working = undefined; });
        }, 150);
        return () => clearInterval(timer);
      },
    });
    const platformPort = await listenOwned(platform); targets.set(`127.0.0.1:${edgePort}`, { origin: `http://127.0.0.1:${platformPort}` });
    registerCleanup(async () => { workerPaused = true; await working; });
    const linuxPlatformOrigin = `https://relay-${owner}.homes.example.test:${edgePort}`; targets.set(new URL(linuxPlatformOrigin).host, { origin: `http://127.0.0.1:${platformPort}` });
    const accountRequest = async (path: string, init: RequestInit = {}) => {
      assert.ok(path.startsWith("/api/")); const headers = new Headers(init.headers); if (!headers.has("origin")) headers.set("origin", consoleOrigin);
      const response = await fetch(platformOrigin + path, { ...init, headers, redirect: "manual", signal: requestSignal(15_000, init.signal) });
      requests.push({ surface: "platform", path, method: init.method ?? "GET", status: response.status }); return response;
    };
    function takeOtp(email: string) { assert.ok(["home-owner@example.test", "team-member@example.test", "cloud-outsider@example.test"].includes(email)); const index = mailbox.messages.findLastIndex(value => value.to === email); assert.ok(index >= 0); const code = mailbox.messages.splice(index, 1)[0].text.match(/\b\d{8}\b/u)?.[0]; assert.ok(code); return code; }
    async function login(email: string) {
      assert.equal((await accountRequest("/api/auth/email-otp/send-verification-otp", json({ email, type: "sign-in" }))).status, 200);
      const response = await accountRequest("/api/auth/sign-in/email-otp", json({ email, otp: takeOtp(email) })); assert.equal(response.status, 200);
      const cookie = response.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; "); assert.ok(cookie); secrets.push(cookie);
      const session = await accountRequest("/api/platform/v1/session", { headers: { cookie } }); assert.equal(session.status, 200);
      const userId = (await session.json()).user.id as string; return { email, cookie, userId };
    }
    const ownerAccount = await login("home-owner@example.test"), member = await login("team-member@example.test"), outsider = await login("cloud-outsider@example.test");
    const orgResponse = await accountRequest("/api/platform/v1/organizations", json({ name: "Cloud fixture team" }, { cookie: ownerAccount.cookie })); assert.equal(orgResponse.status, 201);
    const organizationId = (await orgResponse.json()).organization.id as string;
    await pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [organizationId, member.userId]);
    signal.throwIfAborted();
    async function addHome(role: "home" | "team") {
      signal.throwIfAborted();
      const machineId = `fixture-${role}`, publicOrigin = `https://${role}.homes.example.test:${edgePort}`, bootstrapSecret = randomBytes(32).toString("base64url");
      let machineToken = `mch_${randomBytes(32).toString("base64url")}`;
      secrets.push(machineToken, bootstrapSecret);
      const identity = { machineId, role, publicOrigin, teamId: role === "team" ? "fixture-team" : null };
      await registerCloudHome(pool, { machineId, publicOrigin, machineToken, bootstrapSecret, ...(role === "home" ? { role, ownerUserId: ownerAccount.userId } : { role, organizationId, teamId: identity.teamId! }) }, runtimeKey, { zone: "homes.example.test" });
      const row = (await pool.query("SELECT binding_id,billing_account_id FROM momo_cloud_homes WHERE machine_id=$1", [machineId])).rows[0];
      const wallet = await gateway.createAccount(randomUUID(), row.billing_account_id);
      await pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [row.billing_account_id, wallet.walletId]); await native.fundWallet(row.billing_account_id, "1000000");
      await setCloudHomeAssignment(pool, { machineId, expectedGeneration: 1, expectedModelEpoch: 1, assignment }, gateway);
      const dataDirectory = join(privateDirectory, role); await mkdir(join(dataDirectory, "tmp"), { recursive: true, mode: 0o700 });
      const port = await freePortBlock([0, 1]); listeners.push(port, port + 1);
      const bin = join(privateDirectory, "bin"); await mkdir(bin, { recursive: true });
      for (const [name, source] of [["codex", "fake-codex-app-server.ts"], ["claude", "fake-claude-cli.ts"]]) {
        await writeFile(join(bin, name), `#!${process.execPath}\nimport ${JSON.stringify(join(root, "server/testing", source))};\n`, { mode: 0o700 });
      }
      await writeFile(join(dataDirectory, "config.json"), JSON.stringify({ features: { smartSetupChoices: false }, instances: {} }), { mode: 0o600 });
      let child: ChildProcess | undefined, log = "";
      const start = () => lifecycle.run(async () => {
        const env = { ...verificationServerEnvironment({}, join(dataDirectory, "providers", "fixture-home"), port), OMB_DATA_DIR: dataDirectory, PATH: `${bin}:${dirname(process.execPath)}`, NODE_EXTRA_CA_CERTS: join(privateDirectory, "ca.pem"),
          OMB_CLOUD_ROLE: role, OMB_CLOUD_MACHINE_ID: machineId, OMB_CLOUD_ADMIN_URL: platformOrigin, OMB_PUBLIC_URL: publicOrigin,
          MOMO_CLOUD_HOME_PLATFORM_ORIGIN: platformOrigin, MOMO_CLOUD_HOME_CONSOLE_ORIGIN: consoleOrigin, OMB_CLOUD_SECRETS_FD: "3",
          OMB_HOSTED_MODEL_URL: `${platformOrigin}/forbidden-hosted`, OMB_HOSTED_MODEL_TOKEN: "obsolete-fixture-hosted-token", OMB_HOSTED_MODELS: "invalid-hosted-catalog",
          ...(role === "team" ? { OMB_CLOUD_TEAM_ID: identity.teamId!, OMB_CLOUD_TEAM_NAME: "Cloud fixture team" } : {}),
          FAKE_CODEX_MODEL_PROBE: join(root, "scripts/platform-runtime/cloud-home-model-probe.mjs"), FAKE_CLAUDE_MODEL_PROBE: join(root, "scripts/platform-runtime/cloud-home-model-probe.mjs"),
          MOMO_FIXTURE_PLATFORM_ORIGIN: platformOrigin, FAKE_CLAUDE_DUMP: "", OMB_WARM_SUMMARY: "0", OMB_STATIC_DIR: join(root, "dist") };
        const permit = `data:text/javascript,${encodeURIComponent(`const fetch0=globalThis.fetch;globalThis.fetch=(input,init)=>{const u=new URL(typeof input==='string'?input:input.url??input);return u.origin===${JSON.stringify(platformOrigin)}||u.hostname==='127.0.0.1'?fetch0(input,init):Promise.resolve(new Response('fixture offline',{status:503}));};`)}`;
        for (const path of Object.values(env)) if (typeof path === "string" && path.startsWith(dataDirectory + "/providers/fixture-home")) await mkdir(path, { recursive: true, mode: 0o700 });
        signal.throwIfAborted();
        child = spawnWithSecrets(process.execPath, ["--import", permit, ...verificationServerArgs(env)], env, { MOMO_CLOUD_HOME_MACHINE_TOKEN: machineToken, OMB_CLOUD_BOOTSTRAP_SECRET: bootstrapSecret }, undefined, true);
        assert.ok(child.pid); childPids.push(child.pid); child.stdout?.on("data", value => { log += value; }); child.stderr?.on("data", value => { log += value; });
        await cloudUntil(async () => { if (child!.exitCode !== null || child!.signalCode !== null) throw new Error(`Cloud runtime exited: ${sanitize(log)}`); try { return (await (await fetch(`http://127.0.0.1:${port}/api/health`, { signal: requestSignal(1000) })).json()).pid === child!.pid; } catch { return false; } }, `${role} exact runtime PID`, 30_000, signal);
      });
      const stop = async () => { if (child && child.exitCode === null && child.signalCode === null) await waitForExit(child, { signal: "SIGTERM" }); };
      registerCleanup(async () => { await stop(); await writeFile(join(evidence, `${role}-runtime.log`), sanitize(log), { mode: 0o600 }); });
      targets.set(new URL(publicOrigin).host, { origin: `http://127.0.0.1:${port}`, cloud: true });
      await start();
      const call = async (path: string, init: RequestInit = {}) => { const response = await tlsFetch(publicOrigin + path, init); requests.push({ surface: role, path: path.split("?")[0], method: init.method ?? "GET", status: response.status }); return response; };
      const self = async () => { const response = await accountRequest("/api/cloud/momo/v1/self", json(identity, { authorization: `Bearer ${machineToken}` })); assert.equal(response.status, 200); const lease = await response.json(); if (lease.models.token) secrets.push(lease.models.token); return lease; };
      return { role, identity, machineId, get machineToken() { return machineToken; }, replaceMachineToken(value: string) { machineToken = value; secrets.push(value); }, bootstrapSecret, bindingId: row.binding_id as string, accountId: row.billing_account_id as string, walletId: wallet.walletId,
        dataDirectory, port, call, self, start, stop, publicOrigin, pid: () => child?.pid };
    }
    const home = await addHome("home"), team = await addHome("team");
    for (const value of [home, team]) await cloudUntil(async () => (await value.self()).models.status === "ready", `${value.role} native credential ready`, 20_000, signal);
    const consoleDirectory = join(privateDirectory, "console"); await cp(join(root, "apps/console/.output"), consoleDirectory, { recursive: true, verbatimSymlinks: true });
    const consolePort = await freePortBlock([0]);
    signal.throwIfAborted();
    const consoleChild = spawn(process.execPath, [join(consoleDirectory, "server/index.mjs")], { env: { PATH: dirname(process.execPath), HOME: privateDirectory, NITRO_HOST: "127.0.0.1", NITRO_PORT: String(consolePort), NUXT_PLATFORM_BASE_URL: `http://127.0.0.1:${platformPort}` }, stdio: ["ignore", "pipe", "pipe"] });
    assert.ok(consoleChild.pid); childPids.push(consoleChild.pid); listeners.push(consolePort); let consoleLog = ""; consoleChild.stdout.on("data", value => { consoleLog += value; }); consoleChild.stderr.on("data", value => { consoleLog += value; });
    registerCleanup(async () => { if (consoleChild.exitCode === null && consoleChild.signalCode === null) await waitForExit(consoleChild, { signal: "SIGTERM" }); await writeFile(join(evidence, "console.log"), sanitize(consoleLog), { mode: 0o600 }); });
    targets.set(new URL(consoleOrigin).host, { origin: `http://127.0.0.1:${consolePort}` });
    await cloudUntil(async () => { if (consoleChild.exitCode !== null || consoleChild.signalCode !== null) throw new Error("Built console exited"); try { return (await tlsFetch(consoleOrigin + "/login")).status === 200; } catch { return false; } }, "built console", 20_000, signal);
    const controls = createServer(async (request, response) => {
      try {
        signal.throwIfAborted();
        assert.equal(request.headers.host, `127.0.0.1:${(controls.address() as AddressInfo).port}`);
        assert.ok(request.url?.startsWith(`/${owner}/`)); const action = request.url!.slice(owner.length + 2);
        let body = ""; for await (const chunk of request) { body += chunk; assert.ok(body.length < 4096); }
        const value = body ? JSON.parse(body) : {}; let result: unknown;
        if (action === "identity" && request.method === "GET") result = { owner, pid: process.pid, fixtureKind: "momo.cloud-home" };
        else if (action === "otp" && request.method === "POST") result = { otp: takeOtp(value.email) };
        else throw new Error("Unknown owned fixture control");
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(result));
      } catch { response.writeHead(400).end(); }
    });
    const controlPort = await listenOwned(controls);
    manifest = { version: 1, fixtureKind: "momo.cloud-home", owner, pid: process.pid, evidenceDirectory: evidence, privateDirectory, gatewaySha256: cloudGatewaySha256,
      consoleOrigin, platformOrigin, linuxPlatformOrigin, controlOrigin: `http://127.0.0.1:${controlPort}`, homeOrigin: home.publicOrigin, teamOrigin: team.publicOrigin, caFile: join(privateDirectory, "ca.pem"), active: true,
      runtimePids: { home: home.pid(), team: team.pid() }, nativePid: nativeInfo.pid, nativeEvidence: native.evidence };
    validateCloudHomeManifest(manifest); await writeEvidence("manifest.json", manifest);
    signal.throwIfAborted();
    const fixture = { signal, manifest, manifestPath: join(evidence, "manifest.json"), privateDirectory, evidence, pool, native, gateway, runtimeKey, assignment, owner: ownerAccount, member, outsider, organizationId, home, team,
      accountRequest, tlsFetch, requests, writeEvidence, secrets,
      activeModelRelays: (path: string) => [...modelRelays.values()].filter(value => value.path === path),
      async pauseWorker() { workerPaused = true; await working; if (workerFailure) throw workerFailure; },
      resumeWorker() { workerPaused = false; },
      registerCleanup,
      trackProcess(pid: number) { childPids.push(pid); },
      targetRuntime(home: { publicOrigin: string }, port: number) { assert.ok(Number.isInteger(port) && port > 1024); targets.set(new URL(home.publicOrigin).host, { origin: `http://127.0.0.1:${port}`, cloud: true }); },
      setPlatformDown: (value: boolean) => { platformDown = value; }, setRelayDown: (value: boolean) => { relayDown = value; }, close };
    let acceptanceStarted = false;
    return { ...fixture, runAcceptance: () => lifecycle.run(async () => {
      assert.equal(acceptanceStarted, false, "Cloud fixture acceptance already started"); acceptanceStarted = true;
      const { runCloudHomeAcceptance } = await import("./cloud-home-acceptance.ts");
      signal.throwIfAborted();
      try { await runCloudHomeAcceptance(fixture); }
      finally {
        await writeFile(join(evidence, "requests.ndjson"), requests.map(value => { cloudPublic(value); return JSON.stringify(value); }).join("\n") + "\n", { mode: 0o600 });
      }
      signal.throwIfAborted();
      acceptanceFinished = true;
    }) };
  }
  try { return await lifecycle.run(initialize); }
  catch (error) { try { await close(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], "Cloud startup and cleanup failed"); } throw error; }
}
export type CloudHomeFixture = Awaited<ReturnType<typeof startCloudHomeFixture>>;

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void (async () => {
  const args = process.argv.slice(2), allowed = new Set(["--gateway-binary", "--evidence-dir", "--qualify"]); const values = new Map<string, string>(); let qualify = false;
  for (let at = 0; at < args.length; at++) { const key = args[at]; assert.ok(allowed.has(key) && !values.has(key)); if (key === "--qualify") qualify = true; else { assert.ok(args[at + 1] && !args[at + 1].startsWith("--")); values.set(key, args[++at]); } }
  const controller = new AbortController();
  const stop = () => controller.abort();
  for (const event of ["SIGINT", "SIGTERM"] as const) process.on(event, stop);
  try {
  const fixture = await startCloudHomeFixture({ gatewayBinary: values.get("--gateway-binary") ?? "", evidenceDirectory: values.get("--evidence-dir") ?? "", signal: controller.signal });
  process.stdout.write(`Cloud fixture manifest: ${fixture.manifestPath}\n`);
  let failure: unknown;
  try { if (qualify) await fixture.runAcceptance(); else await new Promise<void>(done => { addAbortListener(fixture.signal, () => done()); }); }
  catch (error) { failure = error; }
  try { await fixture.close(); } catch (error) { failure = failure ? new AggregateError([failure, error], "Cloud acceptance and cleanup failed") : error; }
  if (failure) throw failure;
  } finally { for (const event of ["SIGINT", "SIGTERM"] as const) process.off(event, stop); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
