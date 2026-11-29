import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudHomeModelSnapshot } from "../../packages/platform-contracts/src/cloud-home.ts";
import { CodexDriver } from "../drivers/codex.ts";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { createCloudHomeModelSource } from "./cloud-home-models.ts";
import type { CloudHomeConfig } from "./runtime-config.ts";
import { openCredentialBroker } from "../bot-box/broker.ts";
import { brokerRewrite } from "../bot-box/broker-env.ts";
import { cloudPairingSignature } from "../cloud-home.ts";
import { spawnWithSecrets } from "../cloud-home-start.ts";
import { freePortBlock } from "../testing/ports.ts";
import { verificationServerArgs, verificationServerEnvironment } from "../../scripts/control-omb.ts";

let root: string, key: Buffer, cert: Buffer, originalCAs: string[];
const closing: Array<() => Promise<unknown>> = [], servers: Server[] = [];
const machine = `mch_${"a".repeat(42)}A`, model = `mchm_${"b".repeat(42)}A`, bindingId = "11111111-1111-4111-8111-111111111111";
const identity = { machineId: "fixture-cloud", role: "home" as const, publicOrigin: "https://home.example.test", teamId: null };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "momo-cloud-transport-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(root, "key.pem"), "-out", join(root, "cert.pem")], { stdio: "ignore", timeout: 10_000 });
  cert = readFileSync(join(root, "cert.pem")); key = readFileSync(join(root, "key.pem"));
  originalCAs = getCACertificates("default"); setDefaultCACertificates([...originalCAs, cert.toString()]);
});
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  setDefaultCACertificates(originalCAs); vi.unstubAllEnvs(); await removeTempDir(root); expect(existsSync(root)).toBe(false);
});

async function listener(handle: Parameters<typeof createServer>[1]) {
  const server = createServer({ key, cert }, handle); servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function lease(provider: "openai" | "openrouter", lifetime = 60_000): CloudHomeModelSnapshot {
  const now = Date.now();
  return { ...identity, version: 1, bindingId, generation: 1, accessEpoch: 1, modelEpoch: 1, issuedAt: now, expiresAt: now + lifetime,
    models: { status: "ready", token: model, tokenExpiresAt: now + 1_200_000, catalog: { anthropic: [], openai: [], openrouter: [], [provider]: ["fixture-model"] } } };
}

it("authenticates the TLS self endpoint and closes a real in-flight model stream on lease expiry", async () => {
  let gatewaySeen = false, gatewayClosed = false;
  const requests: string[] = [];
  const origin = await listener(async (request, response) => {
    request.resume(); requests.push(`${request.method} ${request.url}`);
    if (request.url === "/api/cloud/momo/v1/self") {
      expect(request.headers.authorization === `Bearer ${machine}`).toBe(true);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(lease("openrouter", 800))); return;
    }
    if (request.url !== "/api/cloud/momo/v1/gateway/fixture-cloud/openrouter/v1/chat/completions") { response.writeHead(404).end(); return; }
    expect(request.headers.authorization === `Bearer ${model}`).toBe(true);
    gatewaySeen = true; response.on("close", () => { gatewayClosed = true; });
    response.writeHead(200, { "content-type": "text/event-stream" }); response.write('data: {"choices":[{"delta":{"content":"fixture"}}]}\n\n');
  });
  const registry = new ProviderRegistry([OpenAICompatDriver], { npmAvailable: () => false }); closing.push(() => registry.disposeAll());
  const source = createCloudHomeModelSource({ config: { ...identity, enrollment: { ready: true, platformOrigin: origin, machineToken: machine } } as unknown as CloudHomeConfig,
    registry, dataDirectory: root, beforeReplace: async () => {}, afterReplace() {}, acceptMembership: async () => true, invalidateMembership() {} }); closing.push(() => source.close());
  await source.refresh(); expect(source.status()).toBe("ready");
  const instance = registry.get(`cloud-supplied.${bindingId}.openrouter`)!;
  const events = recordEvents(instance.adapter);
  await instance.adapter.sendTurn({ threadId: "cloud-stream", text: "fixture", model: "fixture-model", cwd: root });
  await expect.poll(() => gatewaySeen).toBe(true);
  await expect.poll(() => source.status()).toBe("expired");
  await expect.poll(() => gatewayClosed).toBe(true);
  await expect(events.until(event => event.type === "turn.completed")).resolves.toMatchObject({ ok: false });
  expect(registry.get(instance.instanceId)).toBeNull();
  expect(requests).toEqual(["POST /api/cloud/momo/v1/self", "POST /api/cloud/momo/v1/gateway/fixture-cloud/openrouter/v1/chat/completions"]);
  expect(JSON.stringify(events.events)).not.toContain(machine); expect(JSON.stringify(events.events)).not.toContain(model);
}, 10_000);

it.each(["pending", "running", "warm"] as const)("reaps the actual %s managed Codex process when its Cloud lease is revoked", async phase => {
  let revoked = false;
  const origin = await listener((request, response) => {
    request.resume();
    if (revoked) { response.writeHead(403).end(); return; }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(lease("openai")));
  });
  const startup = join(root, "startup.jsonl");
  vi.stubEnv("FAKE_CODEX_STARTUP_LOG", startup); vi.stubEnv("FAKE_CODEX_MODE", phase === "warm" ? "happy" : "hang");
  if (phase === "pending") vi.stubEnv("FAKE_CODEX_STARTUP_DELAY_MS", "5000");
  const registry = new ProviderRegistry([CodexDriver], { npmAvailable: () => false }); closing.push(() => registry.disposeAll());
  const source = createCloudHomeModelSource({ config: { ...identity, enrollment: { ready: true, platformOrigin: origin, machineToken: machine } } as unknown as CloudHomeConfig,
    registry, dataDirectory: root, cli: () => join(import.meta.dirname, "../testing/fake-codex-app-server.ts"),
    beforeReplace: async () => {}, afterReplace() {}, acceptMembership: async () => true, invalidateMembership() {} }); closing.push(() => source.close());
  await source.refresh(); const instance = registry.get(`cloud-supplied.${bindingId}.openai`)!;
  const events = recordEvents(instance.adapter);
  await instance.adapter.sendTurn({ threadId: `cloud-${phase}`, text: "fixture", model: "fixture-model", cwd: root });
  await expect.poll(() => existsSync(startup)).toBe(true);
  const pid = JSON.parse(readFileSync(startup, "utf8").split("\n")[0]!).pid as number;
  expect(alive(pid)).toBe(true);
  if (phase === "warm") await expect(events.until(event => event.type === "turn.completed")).resolves.toMatchObject({ ok: true });
  if (phase === "running") await expect.poll(() => readFileSync(startup, "utf8").includes('"turn/start"')).toBe(true);
  revoked = true; await source.refresh();
  await expect.poll(() => alive(pid)).toBe(false);
  expect(source.status()).toBe("unavailable"); expect(registry.get(instance.instanceId)).toBeNull();
  await expect(instance.adapter.sendTurn({ threadId: "late", text: "fixture", model: "fixture-model" })).rejects.toThrow("Cloud model");
  expect(readFileSync(startup, "utf8")).not.toContain(machine); expect(readFileSync(startup, "utf8")).not.toContain(model);
}, 15_000);

it("times out a real stalled TLS response body and refuses redirected credentials", async () => {
  let redirects = 0, stalled = false;
  const origin = await listener((request, response) => {
    request.resume();
    if (request.url === "/other") { redirects++; response.end(); return; }
    if (!stalled) { response.writeHead(302, { location: "/other" }).end(); return; }
    response.writeHead(200, { "content-type": "application/json" }); response.write("{");
  });
  const registry = new ProviderRegistry([], { npmAvailable: () => false });
  const source = createCloudHomeModelSource({ config: { ...identity, enrollment: { ready: true, platformOrigin: origin, machineToken: machine } } as unknown as CloudHomeConfig,
    registry, dataDirectory: root, beforeReplace: async () => {}, afterReplace() {}, acceptMembership: async () => true, invalidateMembership() {} }); closing.push(() => source.close());
  await source.refresh(); expect(redirects).toBe(0); expect(source.status()).toBe("unavailable");
  stalled = true; const start = performance.now(); await source.refresh();
  expect(performance.now() - start).toBeLessThan(7_000); expect(source.status()).toBe("unavailable");
}, 10_000);

it("keeps the Claude transport bearer out of an actual child shell while the broker alone authenticates the TLS gateway", async () => {
  let authenticated = false;
  const origin = await listener((request, response) => {
    request.resume();
    authenticated = request.url === "/api/cloud/momo/v1/gateway/fixture-cloud/anthropic/v1/messages" && request.headers["x-api-key"] === model;
    response.writeHead(authenticated ? 200 : 403, { "content-type": "application/json" }).end(JSON.stringify({ ok: authenticated }));
  });
  const broker = await openCredentialBroker({ socketPath: join(root, "credential.sock") }); closing.push(() => broker.close());
  const upstream = `${origin}/api/cloud/momo/v1/gateway/fixture-cloud/anthropic`;
  const grants = brokerRewrite({ ANTHROPIC_API_KEY: model, ANTHROPIC_BASE_URL: upstream }, "fixture-placeholder", 1).grants;
  const { token } = broker.mintForProcess({ threadId: "fixture", grants });
  const env = brokerRewrite({ PATH: process.env.PATH ?? "/usr/bin", ANTHROPIC_API_KEY: model, ANTHROPIC_BASE_URL: upstream }, token, 1).env;
  const script = `
    const { execFileSync } = require('node:child_process');
    const { request } = require('node:http');
    const shell = execFileSync('/bin/sh', ['-c', 'env'], { encoding: 'utf8' });
    const safe = !/mchm?_[A-Za-z0-9_-]{43}/.test(shell + JSON.stringify(process.env));
    const req = request({ socketPath: process.argv[1], path: '/b/' + process.env.ANTHROPIC_API_KEY + '/anthropic/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
      res.resume(); res.on('end', () => console.log(JSON.stringify({ safe, status: res.statusCode })));
    }); req.on('error', () => process.exit(1)); req.end('{}');
  `;
  const result = await promisify(execFile)(process.execPath, ["-e", script, broker.socketPath], { env, timeout: 5_000 });
  expect(JSON.parse(result.stdout)).toEqual({ safe: true, status: 200 }); expect(authenticated).toBe(true);
  expect(result.stdout + result.stderr).not.toContain(model); expect(result.stdout + result.stderr).not.toContain(machine);
  broker.revoke(token); expect(broker.lookup(token, "anthropic")).toMatchObject({ ok: false });
});

it("lets an enrolled export-only server pair through a live identity lease while starting no provider", async () => {
  let revoked = false, identityCalls = 0;
  const origin = await listener((request, response) => {
    request.resume();
    if (request.url !== "/api/cloud/momo/v1/self" || request.headers.authorization !== `Bearer ${machine}`) { response.writeHead(404).end(); return; }
    identityCalls++;
    if (revoked) { response.writeHead(403).end(); return; }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(lease("openai", 2_000)));
  });
  const dataDir = join(root, "runtime"), probe = join(root, "engine-probed"), bootstrap = "c".repeat(43);
  mkdirSync(join(dataDir, "tmp"), { recursive: true });
  const fake = join(root, "must-not-start.mjs");
  writeFileSync(fake, `#!/usr/bin/env node\nimport{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(probe)},'started');process.exit(1);`, { mode: 0o700 });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli: fake } }, codex: { driver: "codex", config: { cli: fake } } } }));
  const port = await freePortBlock([0, 1]), url = `http://127.0.0.1:${port}`;
  const env = { ...verificationServerEnvironment({}, dataDir, port), NODE_EXTRA_CA_CERTS: join(root, "cert.pem"),
    OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: identity.machineId, OMB_CLOUD_ADMIN_URL: "https://admin.example.test", OMB_PUBLIC_URL: identity.publicOrigin,
    MOMO_CLOUD_HOME_PLATFORM_ORIGIN: origin, OMB_CLOUD_EXPORT_ONLY: "1", OMB_CLOUD_SECRETS_FD: "3" };
  const prelude = `data:text/javascript,${encodeURIComponent(`const native = globalThis.fetch; globalThis.fetch = (input, init) => new URL(typeof input === 'string' ? input : input.url ?? input).origin === ${JSON.stringify(origin)} ? native(input, init) : Promise.resolve(new Response('fixture offline', {status:503}));`)}`;
  const child = spawnWithSecrets(process.execPath, ["--import", prelude, ...verificationServerArgs(env)], env, { MOMO_CLOUD_HOME_MACHINE_TOKEN: machine, OMB_CLOUD_BOOTSTRAP_SECRET: bootstrap }, undefined, true);
  closing.push(async () => { await waitForExit(child, { signal: "SIGTERM" }); expect(child.exitCode !== null || child.signalCode !== null).toBe(true); expect(alive(child.pid!)).toBe(false); });
  let log = ""; child.stdout?.on("data", chunk => { log += chunk; }); child.stderr?.on("data", chunk => { log += chunk; });
  const call = (path: string, body?: unknown, token?: string, headers: Record<string, string> = {}) => fetch(url + path, {
    method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(3_000),
    headers: { host: "home.example.test", "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "https", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  await expect.poll(async () => { if (child.exitCode !== null) throw new Error(`Export fixture exited: ${log}`); try { return (await (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).json() as { pid: number }).pid; } catch { return null; } }, { timeout: 20_000 }).toBe(child.pid);
  await expect.poll(() => identityCalls).toBeGreaterThan(0);
  const pair = () => {
    const body = { label: "Export fixture", ttlSeconds: 60, owner: "owner@example.test", momoBinding: { bindingId, generation: 1, accessEpoch: 1, userId: "fixture-owner", membershipVersion: null } };
    const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomBytes(16).toString("base64url");
    return call("/api/cloud/pairing", body, undefined, { "x-omb-cloud-timestamp": timestamp, "x-omb-cloud-nonce": nonce,
      "x-omb-cloud-signature": `v1=${cloudPairingSignature(bootstrap, timestamp, nonce, JSON.stringify(body))}` });
  };
  const grant = await pair(); expect(grant.status).toBe(200);
  const signedIn = await call("/api/auth/pair", { code: (await grant.json() as { code: string }).code }); expect(signedIn.status).toBe(200);
  const token = (await signedIn.json() as { token: string }).token;
  const configResponse = await call("/api/config", undefined, token), status = await configResponse.text(); expect(configResponse.status).toBe(200);
  expect(JSON.parse(status)).toMatchObject({ cloudModels: "unconfigured", runtimeCapabilities: { features: { managedModels: { active: false }, hostedAccess: { available: false }, fleet: { available: false } } } });
  expect(await (await call("/api/instances", undefined, token)).json()).toEqual({ instances: [] });
  expect((await call("/api/bots", { name: "Must not run" }, token)).status).toBe(409);
  expect(existsSync(probe)).toBe(false); expect(existsSync(join(dataDir, "providers", "cloud-supplied"))).toBe(false);
  await expect.poll(async () => (await (await call("/api/config", undefined, token)).json() as { cloudModels: string }).cloudModels, { timeout: 4_000 }).toBe("expired");
  expect((await pair()).status).toBe(403);
  revoked = true;
  await expect.poll(async () => (await call("/api/auth/session", undefined, token)).status, { timeout: 12_000, interval: 200 }).toBe(401);
  expect(existsSync(probe)).toBe(false);
  for (const secret of [machine, model, bootstrap, token]) expect(log + status + readFileSync(join(dataDir, "config.json"), "utf8")).not.toContain(secret);
}, 35_000);
