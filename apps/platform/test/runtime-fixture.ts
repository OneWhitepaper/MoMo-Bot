import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { createServer as createSecureServer, request as requestHttps } from "node:https";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Pool } from "pg";
import type { HostedConnectReview, PlatformSession,ModelSubject } from "@momo/platform-contracts";
import { exactOrigin } from "../src/config.ts";
import type { NewApiGateway } from "../src/new-api-gateway.ts";
import { createPlatformServer } from "../src/server.ts";
import type { RuntimeProbeTransport } from "../src/runtime-probe-transport.ts";
import type { RechargeGateway } from "../src/recharge-gateway.ts";
import type { RechargeCaseGateway } from "../src/recharge-cases-gateway.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";

export interface RuntimePlatformFixture {
  pool: Pool;
  consoleOrigin: string;
  recordEvidence(entry: Record<string, unknown>): Promise<void>;
  platformOrigin: string;
  evidenceDirectory: string;
  takeOtp(email: string): string;
  login(email: string): Promise<{ cookie: string; userId: string }>;
  request(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

const exec = promisify(execFile);

export async function startRuntimePlatformFixture(options: { cloudHomePairingFetch?: typeof fetch; fleetDispatchEnabled?: boolean; consoleOrigin?: string; managementGateway?: NewApiGateway; gatewayRelayOrigin?: string; runtimeKey?: Buffer; runtimeSnapshots?: boolean; runtimeProbeTransport?: RuntimeProbeTransport; rechargeGateway?: RechargeGateway; rechargeCaseGateway?: RechargeCaseGateway; rechargeCheckoutOrigins?: ReadonlyMap<string, string>; slackTargets?: ReadonlyMap<string, string> } = {}): Promise<RuntimePlatformFixture> {
  const consoleOrigin = options.consoleOrigin ? exactOrigin(options.consoleOrigin) : undefined;
  if (consoleOrigin && !["localhost", "127.0.0.1", "[::1]"].includes(new URL(consoleOrigin).hostname)) throw new Error("Runtime fixture needs a loopback console.");
  const controller = new AbortController();
  const { signal } = controller;
  let evidenceDirectory: string | undefined;
  const appendEvidence = async (entry: Record<string, unknown>) => {
    if (evidenceDirectory) await appendFile(join(evidenceDirectory, "evidence.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  };
  let server: Server | undefined;
  let database: Awaited<ReturnType<typeof createFixtureDatabase>> | undefined;
  let containerId: string | undefined;
  let socketPort: number | undefined;
  let ending: Promise<void> | undefined;
  let ready = false;
  const stopOnInterrupt = (name: "SIGINT" | "SIGTERM") => {
    if (signal.aborted) return;
    process.exitCode = name === "SIGINT" ? 130 : 143;
    controller.abort();
    if (ready) void close().catch(error => {
      process.stderr.write(`${String(error)}\n`);
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", stopOnInterrupt);
  process.on("SIGTERM", stopOnInterrupt);

  function close(): Promise<void> {
    return ending ??= (async () => {
      const failures: string[] = [];
      const errors: unknown[] = [];
      try {
        if (server) {
          const ownedServer = server;
          try {
            await new Promise<void>((resolve, reject) => {
              ownedServer.close(error => !error || ("code" in error && error.code === "ERR_SERVER_NOT_RUNNING") ? resolve() : reject(error));
              ownedServer.closeAllConnections();
            });
          } catch (error) { failures.push(`HTTP listener PID ${process.pid}, port ${socketPort}`); errors.push(error); }
          if (socketPort !== undefined && !ownedServer.listening) await appendEvidence({ event: "server_closed", pid: process.pid, port: socketPort }).catch(error => { errors.push(error); });
        }
        if (database) {
          try {
            await database.close();
            await appendEvidence({ event: "container_removed", containerId }).catch(error => { errors.push(error); });
          } catch (error) { failures.push(`PostgreSQL fixture container ${containerId ?? "(see cleanup error for owned name)"}`); errors.push(error); }
        }
      } finally {
        process.off("SIGINT", stopOnInterrupt);
        process.off("SIGTERM", stopOnInterrupt);
      }
      if (failures.length) throw new AggregateError(errors, `Runtime fixture cleanup unconfirmed: ${failures.join("; ")}. Evidence: ${evidenceDirectory}`);
      if (errors.length) throw new AggregateError(errors, `Runtime fixture removed its resources, but cleanup evidence could not be written. Evidence: ${evidenceDirectory}`);
    })();
  }

  try {
    evidenceDirectory = await mkdtemp(join(tmpdir(), "momo-runtime-platform-"));
    await appendEvidence({ event: "fixture_starting", pid: process.pid });
    database = await createFixtureDatabase(signal);
    const { pool } = database;
    const { port } = new URL(database.databaseUrl);
    const listed = await exec("docker", ["ps", "--no-trunc", "--filter", "label=momo.fixture=platform", "--format", "{{.ID}}|{{.Ports}}"], { timeout: 10_000, signal });
    const publishedPort = `127.0.0.1:${port}->5432/tcp`;
    const matches = listed.stdout.trim().split("\n").map(line => line.split("|")).filter(([, ports]) => ports?.split(/,\s*/).includes(publishedPort));
    if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(matches[0][0])) throw new Error("Could not record the runtime fixture database container ID.");
    containerId = matches[0][0];
    await appendEvidence({ event: "container_started", containerId });
    signal.throwIfAborted();
    const config = { ...createTestConfig("http://127.0.0.1:1"), databaseUrl: database.databaseUrl, runtimeKey: options.runtimeKey ?? randomBytes(32), gatewayRelayOrigin: options.gatewayRelayOrigin, runtimeSnapshots: options.runtimeSnapshots, slackTargets: options.slackTargets,
      ...(options.rechargeCheckoutOrigins ? { rechargeCommerce: { checkoutOrigins: options.rechargeCheckoutOrigins } } : {}) };
    const mailbox = createMailbox();
    const ownedServer = createPlatformServer({ config, pool, fleetDispatchEnabled: options.fleetDispatchEnabled, cloudHomePairingFetch: options.cloudHomePairingFetch, sendMail: mailbox.sendMail, managementGateway: options.managementGateway, runtimeProbeTransport: options.runtimeProbeTransport, rechargeGateway: options.rechargeGateway, rechargeCaseGateway: options.rechargeCaseGateway });
    server = ownedServer;
    await new Promise<void>((resolve, reject) => {
      ownedServer.once("error", reject);
      ownedServer.listen(0, "127.0.0.1", () => { ownedServer.off("error", reject); resolve(); });
    });
    socketPort = (ownedServer.address() as AddressInfo).port;
    const platformOrigin = `http://127.0.0.1:${socketPort}`;
    config.origin = platformOrigin;
    Object.assign(config, { consoleOrigin: consoleOrigin ?? platformOrigin });
    config.allowedOrigins.splice(0, config.allowedOrigins.length, ...new Set([platformOrigin, consoleOrigin ?? platformOrigin]));
    await appendEvidence({ event: "server_started", pid: process.pid, port: socketPort });
    signal.throwIfAborted();
    ready = true;
    process.stdout.write(`Runtime platform fixture ${platformOrigin} (PID ${process.pid}); evidence: ${evidenceDirectory}\n`);

    async function request(path: string, init?: RequestInit): Promise<Response> {
      const url = new URL(path, platformOrigin);
      if (!path.startsWith("/") || url.origin !== platformOrigin) throw new Error("Runtime fixture requests must stay on the fixture origin.");
      const headers = new Headers(init?.headers);
      if (!path.startsWith("/api/handoff/") && !headers.has("origin")) headers.set("origin", platformOrigin);
      const response = await fetch(url, { ...init, headers, redirect: "manual" });
      await appendEvidence({ event: "http_response", status: response.status });
      return response;
    }

    function takeOtp(email: string) {
      if (!email.endsWith("@example.test")) throw new Error("Runtime fixture uses synthetic @example.test identities.");
      const index = mailbox.messages.findLastIndex(message => message.to === email);
      const otp = index < 0 ? undefined : mailbox.messages.splice(index, 1)[0].text.match(/\b\d{8}\b/)?.[0];
      if (!otp) throw new Error("Fixture OTP was not delivered to the in-memory mailbox.");
      return otp;
    }

    return { pool, platformOrigin, consoleOrigin: consoleOrigin ?? platformOrigin, evidenceDirectory, request, close, takeOtp, recordEvidence: appendEvidence, async login(email) {
      if (!email.endsWith("@example.test")) throw new Error("Runtime fixture uses synthetic @example.test identities.");
      const post = (path: string, body: unknown) => request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const sent = await post("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
      if (!sent.ok) throw new Error(`Fixture OTP send returned ${sent.status}.`);
      const signedIn = await post("/api/auth/sign-in/email-otp", { email, otp: takeOtp(email) });
      if (!signedIn.ok) throw new Error(`Fixture OTP sign-in returned ${signedIn.status}.`);
      const cookie = signedIn.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
      if (!cookie) throw new Error("Fixture sign-in did not return a session cookie.");
      const session = await request("/api/platform/v1/session", { headers: { cookie } });
      if (!session.ok) throw new Error(`Fixture session read returned ${session.status}.`);
      const { user } = await session.json() as PlatformSession;
      await appendEvidence({ event: "login_verified", userId: user.id });
      return { cookie, userId: user.id };
    } };
  } catch (error) {
    try { await close(); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], `Runtime fixture startup and cleanup failed. Evidence: ${evidenceDirectory}`); }
    if (signal.aborted && error instanceof Error && error.name === "AbortError") throw signal.reason;
    throw error;
  }
}

export function fixtureJson(body: unknown, headers?: Record<string, string>): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) };
}

export async function fixtureAccountWorkspace(fixture: RuntimePlatformFixture, cookie: string, name = "Fixture workspace") {
  const organization = await fixture.request("/api/platform/v1/organizations", fixtureJson({ name: `${name} organization` }, { cookie }));
  if (organization.status !== 201) throw new Error(`Fixture organization creation: ${organization.status}.`);
  const { organization: { id: organizationId } } = await organization.json() as { organization: { id: string } };
  const response = await fixture.request("/api/platform/v1/workspaces", fixtureJson({ organizationId, name, slug: `fixture-${randomBytes(4).toString("hex")}` }, { cookie }));
  if (response.status !== 201) throw new Error(`Fixture workspace creation: ${response.status}.`);
  return (await response.json() as { workspace: { id: string; slug: string; name: string; organizationId: string } }).workspace;
}

export async function workspaceOperator(fixture: Pick<RuntimePlatformFixture, "pool" | "recordEvidence">) {
  const home = await mkdtemp(join(tmpdir(), "momo-workspace-operator-"));
  const databaseFile = join(home, "database-url");
  const connection = fixture.pool.options.connectionString;
  if (!connection || new URL(connection).hostname !== "127.0.0.1") throw new Error("Fixture database expected.");
  await writeFile(databaseFile, connection, { mode: 0o600 });
  const run = async (command: string, workspace: string, ...args: string[]) => exec(process.execPath,
    ["--experimental-strip-types", fileURLToPath(new URL("../scripts/runtime-access.ts", import.meta.url)), command,
      "--database-url-file", databaseFile, "--workspace", workspace, ...args], { env: { PATH: process.env.PATH }, timeout: 10_000 });
  return { home, run, close: async () => {
    await rm(home, { recursive: true, force: true });
    await fixture.recordEvidence({ event: "operator_home_removed", home });
  } };
}

export async function launchFixtureHostedRuntime(fixture: RuntimePlatformFixture, workspace: { id: string; slug: string }, operator: Awaited<ReturnType<typeof workspaceOperator>>, label = "runtime") {
  const keyPath = join(operator.home, `${label}-key.pem`), certPath = join(operator.home, `${label}-cert.pem`);
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { timeout: 10_000 });
  const cert = await readFile(certPath);
  const expected = { workspace: workspace.id, slug: workspace.slug, bindingId: "", ready: true };
  let token = "";
  let currentCallback: ((url: URL) => Promise<boolean>) | undefined;
  const server = createSecureServer({ key: await readFile(keyPath), cert }, (req, res) => {
    const url = new URL(req.url ?? "/", "https://127.0.0.1");
    res.setHeader("cache-control", "no-store");
    res.setHeader("referrer-policy", "no-referrer");
    if (url.pathname === "/api/health/hosted" && token && req.headers.authorization === `Bearer ${token}`) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(expected));
    } else if (url.pathname === "/api/auth/hosted/callback" && currentCallback) {
      void currentCallback(url).then(ok => {
        res.writeHead(303, { location: ok ? "/accepted" : "/failed" }).end();
      }).catch(() => { res.writeHead(500).end(); });
    } else if (url.pathname === "/accepted") res.end("Fixture workspace connected.");
    else if (url.pathname === "/favicon.ico") res.writeHead(204).end();
    else res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const { port } = server.address() as AddressInfo;
  const origin = `https://127.0.0.1:${port}`;
  const close = async () => {
    await new Promise<void>((resolve, reject) => { server.close(error => error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve()); server.closeAllConnections(); });
    await fixture.recordEvidence({ event: "runtime_listener_closed", pid: process.pid, port });
  };
  try {
    await fixture.recordEvidence({ event: "runtime_listener_started", pid: process.pid, port });
    const tokenPath = join(operator.home, `${label}-token`);
    await operator.run("bind", workspace.id, "--origin", origin, "--token-file", tokenPath);
    if (((await stat(tokenPath)).mode & 0o777) !== 0o600) throw new Error("Fixture runtime token did not have mode 0600.");
    token = (await readFile(tokenPath, "utf8")).trim();
    const binding = await fixture.pool.query<{ id: string }>("SELECT id FROM momo_runtime_bindings WHERE workspace_id = $1 AND revoked_at IS NULL", [workspace.id]);
    expected.bindingId = binding.rows[0].id;
    return { origin, bindingId: expected.bindingId, token, close,
      onCallback: (handler: typeof currentCallback) => { currentCallback = handler; },
      async markRunning() {
        const readiness = await new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
          const req = requestHttps(`${origin}/api/health/hosted`, { ca: cert, headers: { authorization: `Bearer ${token}` } }, response => {
            let data = "";
            response.setEncoding("utf8").on("data", chunk => { data += chunk; });
            response.once("error", reject);
            response.once("end", () => { try { resolve({ status: response.statusCode, body: JSON.parse(data) }); } catch (error) { reject(error); } });
          });
          req.setTimeout(5_000, () => { req.destroy(new Error("Fixture readiness timed out.")); });
          req.once("error", reject).end();
        });
        if (readiness.status !== 200 || JSON.stringify(readiness.body) !== JSON.stringify(expected)) throw new Error("Synthetic runtime readiness mismatch.");
        const changed = await fixture.pool.query(`UPDATE momo_workspaces w SET status = 'running'
          WHERE w.id = $1 AND w.slug = $2 AND w.status IN ('registered','provisioning') AND EXISTS (
            SELECT 1 FROM momo_runtime_bindings b WHERE b.workspace_id = w.id AND b.id = $3 AND b.origin = $4 AND b.revoked_at IS NULL
          )`, [workspace.id, workspace.slug, expected.bindingId, origin]);
        if (changed.rowCount !== 1) throw new Error("Fixture workspace state changed unexpectedly.");
        await fixture.recordEvidence({ event: "synthetic_runtime_readiness", status: readiness.status, workspace: workspace.id, bindingId: expected.bindingId });
      },
    };
  } catch (error) { await close(); throw error; }
}

export function fixtureHandoffStart(fixture: RuntimePlatformFixture, workspaceId: string) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const path = `/connect?${new URLSearchParams({ workspace: workspaceId, state, code_challenge: challenge, code_challenge_method: "S256" })}`;
  return { path, state, verifier,
    consume: (code: string, overrides: Record<string, unknown> = {}, headers?: Record<string, string>) => fixture.request("/api/handoff/consume", fixtureJson({ workspace: workspaceId, code, verifier, ...overrides }, headers)),
  };
}

export async function requestFixtureHandoff(fixture: RuntimePlatformFixture, workspaceId: string) {
  const flow = fixtureHandoffStart(fixture, workspaceId);
  const entered = await fixture.request(flow.path);
  if (entered.status !== 302) throw new Error(`Fixture workspace connect returned ${entered.status}.`);
  const destination = new URL(entered.headers.get("location") ?? "");
  const requestId = destination.searchParams.get("request");
  if (!requestId || destination.origin !== fixture.consoleOrigin || destination.pathname !== "/connect" || destination.searchParams.size !== 1) throw new Error("Unexpected fixture console redirect.");
  const endpoint = `/api/platform/v1/hosted-connect/${requestId}`;
  await fixture.recordEvidence({ event: "connect_redirect_verified", status: entered.status, pathname: destination.pathname });
  return { ...flow, requestId, endpoint, destination: destination.href };
}

export async function fixtureHandoffReview(fixture: RuntimePlatformFixture, endpoint: string, cookie: string): Promise<HostedConnectReview> {
  const review = await fixture.request(endpoint, { headers: { cookie } });
  if (review.status !== 200) throw new Error(`Fixture workspace review returned ${review.status}.`);
  return review.json() as Promise<HostedConnectReview>;
}

export async function issueFixtureHandoff({ fixture, workspace, email, cookie }: {
  fixture: RuntimePlatformFixture; workspace: { id: string; slug: string }; email: string; cookie?: string;
}) {
  const operator = await workspaceOperator(fixture);
  let runtime: Awaited<ReturnType<typeof launchFixtureHostedRuntime>> | undefined;
  try {
    const account = cookie ? { cookie } : await fixture.login(email);
    const userId = (await (await fixture.request("/api/platform/v1/session", { headers: { cookie: account.cookie } })).json() as PlatformSession).user.id;
    runtime = await launchFixtureHostedRuntime(fixture, workspace, operator);
    await operator.run("member", workspace.id, "--user", userId, "--role", "member");
    await operator.run("grant", workspace.id, "--features", "hostedAccess", "--expires-at", new Date(Date.now() + 3_600_000).toISOString());
    await runtime.markRunning();
    const flow = await requestFixtureHandoff(fixture, workspace.id);
    const { reviewProof } = await fixtureHandoffReview(fixture, flow.endpoint, account.cookie);
    const approval = await fixture.request(`${flow.endpoint}/complete`, fixtureJson({ reviewProof }, { cookie: account.cookie }));
    if (approval.status !== 200) throw new Error(`Fixture workspace approval returned ${approval.status}.`);
    const callback = new URL((await approval.json() as { callback: string }).callback);
    const code = callback.searchParams.get("code");
    if (!code || callback.origin !== runtime.origin || callback.pathname !== "/api/auth/hosted/callback" || callback.searchParams.get("state") !== flow.state) {
      throw new Error("Unexpected fixture runtime callback.");
    }
    await fixture.recordEvidence({ event: "approval_callback_verified", status: approval.status, origin: callback.origin, pathname: callback.pathname });
    return { requestId: flow.requestId, consume: (overrides: Record<string, unknown> = {}) => flow.consume(code, overrides), close: async () => {
      try { await runtime!.close(); } finally { await operator.close(); }
    } };
  } catch (error) { try { await runtime?.close(); } finally { await operator.close(); } throw error; }
}

export async function createRuntimeCredentialFixture() {
  const { createManagementGatewayFixture } = await import("../../../scripts/platform-gateway/management-fixture.mjs");
  const { createNewApiGateway } = await import("../src/new-api-gateway.ts");
  const { bindWorkspaceRuntime, replaceWorkspaceEntitlementSource } = await import("../src/workspace-access.ts");
  const { setModelAssignment } = await import("../src/model-access.ts");
  const { transaction } = await import("../src/database.ts");
  const { randomUUID } = await import("node:crypto");
  const binary = "/tmp/momo-gw-fixture.eeWDtR/new-api-fixture-full";
  if (createHash("sha256").update(await readFile(binary)).digest("hex") !== "42a08219aeaabaa297e455adb9138383a778e16fa21ec610956da384562b3203") throw new Error("Unaccepted management fixture binary.");
  const native = await createManagementGatewayFixture({ binary });
  let platform: RuntimePlatformFixture | undefined;
  try {
    platform = await startRuntimePlatformFixture();
    const fixture = platform;
    const owner = await fixture.login("runtime-owner@example.test");
    const workspace = await fixtureAccountWorkspace(fixture, owner.cookie, "Runtime lifecycle");
    const gateway = createNewApiGateway({ origin: native.managementOrigin, serviceCredential: native.serviceCredential });
    const accountId = (await fixture.pool.query<{ id: string }>("SELECT id FROM momo_billing_accounts WHERE organization_id = $1", [workspace.organizationId])).rows[0].id;
    const wallet = await gateway.createAccount(randomUUID(), accountId);
    await fixture.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [accountId, wallet.walletId]);
    await native.fundWallet(accountId, "1000000");
    const binding = await transaction(fixture.pool, async client => {
      const bound = await bindWorkspaceRuntime(client, { kind: "operator", id: "runtime-fixture" }, workspace.id, "https://runtime.example.test");
      await replaceWorkspaceEntitlementSource(client, { workspaceId: workspace.id, sourceKind: "direct_operator", previousSourceId: null,
        nextSource: { id: workspace.id, grants: [{ feature: "managedModels", expiresAt: new Date(Date.now() + 3_600_000) }] }, actor: { kind: "operator", id: "runtime-fixture" }, now: new Date() });
      return bound;
    });
    await setModelAssignment(fixture.pool, { workspaceId: workspace.id }, { catalog: { anthropic: [], openai: [native.modelId], openrouter: [] }, credentialQuota: "10000", credentialTtlSeconds: 300 });
    const secretKey = randomBytes(32);
    const subject = { kind: "workspace" as const, organizationId: workspace.organizationId, workspaceId: workspace.id, bindingId: binding.bindingId };
    await fixture.recordEvidence({ event: "management_fixture_owned", evidence: native.evidence, managementOrigin: native.managementOrigin, relayOrigin: native.relayOrigin });
    return { ...fixture, native, gateway, secretKey, subject, accountId, workspace, runtimeBinding: binding, async close() { try { await fixture.close(); } finally { await native.close(); } } };
  } catch (error) { try { await platform?.close(); } finally { await native.close(); } throw error; }
}

export type CredentialRecoveryFault = "create-response" | "create-commit" | "deliver" | "persist-ciphertext" | "acknowledge" | "acknowledge-commit" | "expired-delivery";

type CredentialFixture=Pick<Awaited<ReturnType<typeof createRuntimeCredentialFixture>>,"pool"|"gateway"|"native"|"accountId"|"secretKey"|"recordEvidence"|"close">&{subject:ModelSubject};

export async function exerciseCredentialRecovery({ failAfter, phases,createFixture }: { failAfter: CredentialRecoveryFault; phases: string[];createFixture?:()=>Promise<CredentialFixture> }) {
  const fixture = await (createFixture??createRuntimeCredentialFixture)();
  try {
    const credentials = await import("../src/runtime-credentials.ts");
    const { createRuntimeJobWorker } = await import("../src/runtime-jobs.ts");
    let failed = false;
    const gateway: NewApiGateway = { ...fixture.gateway,
      async createKey(accountId, input) {
        if (accountId !== fixture.accountId) return fixture.gateway.createKey(accountId, input);
        phases.push("create-or-reconcile");
        const key = await fixture.gateway.createKey(accountId, input);
        if (!failed && failAfter === "create-response") {
          failed = true;
          throw new Error("Injected create response loss.");
        }
        if (!failed && failAfter === "create-commit") {
          failed = true;
          await fixture.pool.query(`CREATE FUNCTION runtime_fixture_create_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
            IF NEW.gateway_key_id IS NOT NULL AND OLD.gateway_key_id IS NULL THEN RAISE EXCEPTION 'fixture native identity commit fault'; END IF; RETURN NEW; END $$`);
          await fixture.pool.query("CREATE CONSTRAINT TRIGGER runtime_fixture_create_fault AFTER UPDATE ON momo_runtime_credentials DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION runtime_fixture_create_fault()");
        }
        return key;
      },
      async deliverKey(operation, creator) {
        if ((await fixture.gateway.readOperation(operation))?.externalAccountId !== fixture.accountId) return fixture.gateway.deliverKey(operation, creator);
        phases.push("deliver");
        if (!failed && failAfter === "expired-delivery") {
          failed = true;
          const keyId = (await fixture.gateway.readOperation(operation))!.resourceId;
          await exec("sqlite3", [join(fixture.native.evidence, "home/gateway.sqlite"), `UPDATE mo_mo_keys SET deliver_until = 0 WHERE token_id = ${keyId}`]);
        }
        const value = await fixture.gateway.deliverKey(operation, creator);
        if (!failed && failAfter === "deliver") { failed = true; throw new Error("Injected delivery response loss."); }
        if (!failed && failAfter === "persist-ciphertext") {
          failed = true;
          await fixture.pool.query(`CREATE FUNCTION runtime_fixture_persist_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
            IF NEW.sealed_key IS NOT NULL AND OLD.sealed_key IS NULL THEN RAISE EXCEPTION 'fixture ciphertext commit fault'; END IF; RETURN NEW; END $$`);
          await fixture.pool.query("CREATE CONSTRAINT TRIGGER runtime_fixture_persist_fault AFTER UPDATE ON momo_runtime_credentials DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION runtime_fixture_persist_fault()");
        }
        return value;
      },
      async acknowledgeKey(operation, creator) {
        if ((await fixture.gateway.readOperation(operation))?.externalAccountId !== fixture.accountId) return fixture.gateway.acknowledgeKey(operation, creator);
        const persisted = (await fixture.pool.query("SELECT id FROM momo_runtime_credentials WHERE operation_id = $1 AND sealed_key IS NOT NULL", [operation])).rowCount;
        if (!persisted) throw new Error("ACK preceded encrypted persistence.");
        phases.push("persist-ciphertext", "acknowledge");
        if (!failed && failAfter === "acknowledge") { failed = true; throw new Error("Injected ACK transport failure."); }
        await fixture.gateway.acknowledgeKey(operation, creator);
        if (!failed && failAfter === "acknowledge-commit") { failed = true; throw new Error("Injected ACK response loss."); }
      },
    };
    for (let attempt = 0; attempt < 12; attempt++) {
      const result = await credentials.ensureRuntimeCredential(fixture.pool, gateway, fixture.subject);
      if (result.status === "ready") {
        if (!failed) throw new Error(`Credential recovery did not reach the selected fault: ${failAfter}`);
        phases.push("ready");
        const nativeKeys = await fixture.gateway.listKeys(fixture.accountId, { limit: 100 });
        const row = (await fixture.pool.query<{ sealed_key: string; gateway_key_id: string; operation_id: string }>("SELECT sealed_key,gateway_key_id,operation_id FROM momo_runtime_credentials WHERE id=$1", [result.credentialId])).rows[0];
        const deliveryStatus = (await fixture.gateway.readOperation(row.operation_id))?.deliveryStatus;
        await fixture.recordEvidence({ event: "credential_recovery", fault: failAfter, nativeKeys: nativeKeys.items.length, activeKeys: nativeKeys.items.filter(key => key.status === "active").length, phaseCount: phases.length });
        return { status: result.status, nativeKeys: nativeKeys.items.length, activeKeys: nativeKeys.items.filter(key => key.status === "active").length,
          encrypted: row.sealed_key.length > 28 && !row.sealed_key.startsWith("sk-"), deliveryAcknowledged: deliveryStatus === "acknowledged" };
      }
      await createRuntimeJobWorker({ pool: fixture.pool, gateway, secretKey: fixture.secretKey }).runOnce();
      await fixture.pool.query("DROP TRIGGER IF EXISTS runtime_fixture_persist_fault ON momo_runtime_credentials");
      await fixture.pool.query("DROP TRIGGER IF EXISTS runtime_fixture_create_fault ON momo_runtime_credentials");
      await fixture.pool.query("UPDATE momo_runtime_jobs SET next_attempt_at = clock_timestamp() WHERE completed_at IS NULL");
    }
    const state = (await fixture.pool.query("SELECT c.status,j.kind,j.attempts,j.last_error FROM momo_runtime_credentials c JOIN momo_runtime_jobs j ON j.credential_id=c.id ORDER BY c.created_at,j.created_at")).rows;
    throw new Error(`Credential recovery did not reach ready: ${failAfter}: ${JSON.stringify(state)}`);
  } finally { await fixture.close(); }
}

export async function createCloudModelFixture({serveGateway=true}:{serveGateway?:boolean}={}){
  const {createManagementGatewayFixture}=await import("../../../scripts/platform-gateway/management-fixture.mjs");
  const {createNewApiGateway}=await import("../src/new-api-gateway.ts");
  const {registerCloudHome,setCloudHomeAssignment}=await import("../src/cloud-home-machines.ts");
  const {cloudHomeSubject}=await import("../src/cloud-home-authority.ts");
  const {handleCloudHomeSelf}=await import("../src/cloud-home-self.ts");
  const {randomUUID}=await import("node:crypto");
  const binary="/tmp/momo-gw-fixture.eeWDtR/new-api-fixture-full";
  if(createHash("sha256").update(await readFile(binary)).digest("hex")!=="42a08219aeaabaa297e455adb9138383a778e16fa21ec610956da384562b3203")throw new Error("Unaccepted management fixture binary.");
  const native=await createManagementGatewayFixture({binary});
  let platform:RuntimePlatformFixture|undefined;
  try{
    const gateway=createNewApiGateway({origin:native.managementOrigin,serviceCredential:native.serviceCredential}),secretKey=randomBytes(32);
    const f=platform=await startRuntimePlatformFixture(serveGateway?{managementGateway:gateway,gatewayRelayOrigin:native.relayOrigin,runtimeKey:secretKey}:{});
    const owner=await f.login("cloud-personal@example.test"),member=await f.login("cloud-member@example.test");
    const organization=await f.request("/api/platform/v1/organizations",fixtureJson({name:"Cloud team"},{cookie:owner.cookie}));
    if(organization.status!==201)throw new Error("Fixture organization registration failed.");
    const organizationId=(await organization.json() as {organization:{id:string}}).organization.id;
    await f.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')",[organizationId,member.userId]);
    const assignment={catalog:{anthropic:["claude-3-5-sonnet-20241022"],openai:["gpt-4o"],openrouter:["gpt-4o"]},credentialQuota:"500000",credentialTtlSeconds:300};
    async function add(role:"home"|"team"){
      const machineId=`fixture-${role}`,machineToken=`mch_${randomBytes(32).toString("base64url")}`,bootstrapSecret=randomBytes(32).toString("base64url");
      const identity={machineId,role,publicOrigin:`https://${machineId}.homes.example.test`,teamId:role==="team"?"fixture-team":null};
      await registerCloudHome(f.pool,{machineId,role,publicOrigin:identity.publicOrigin,machineToken,bootstrapSecret,
        ...(role==="home"?{ownerUserId:owner.userId}:{organizationId,teamId:identity.teamId})},secretKey,{zone:"homes.example.test"});
      const row=(await f.pool.query("SELECT * FROM momo_cloud_homes WHERE machine_id=$1",[machineId])).rows[0];
      const wallet=await gateway.createAccount(randomUUID(),row.billing_account_id);
      await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)",[row.billing_account_id,wallet.walletId]);
      await native.fundWallet(row.billing_account_id,"1000000");
      await setCloudHomeAssignment(f.pool,{machineId,expectedGeneration:1,expectedModelEpoch:1,assignment},gateway);
      row.model_epoch=2;
      const subject=cloudHomeSubject(row);
      return {identity,machineToken,bootstrapSecret,subject,accountId:row.billing_account_id as string,walletId:wallet.walletId};
    }
    const personal=await add("home"),team=await add("team");
    await f.recordEvidence({event:"cloud_owned_dependencies",evidence:native.evidence,managementOrigin:native.managementOrigin,relayOrigin:native.relayOrigin});
    return {...f,native,gateway,secretKey,owner,member,organizationId,assignment,personal,team,
      async self(home:typeof personal,options:{gateway?:NewApiGateway;now?:()=>Date}={}){
        const init=fixtureJson(home.identity,{authorization:`Bearer ${home.machineToken}`});
        if(serveGateway && !Object.keys(options).length)return f.request("/api/cloud/momo/v1/self",init);
        return (await handleCloudHomeSelf({request:new Request(`${f.platformOrigin}/api/cloud/momo/v1/self`,init),pool:f.pool,gateway:options.gateway??gateway,secretKey,now:options.now}))!;
      },
      async close(){try{await f.close();}finally{await native.close();}},
    };
  }catch(error){try{await platform?.close();}finally{await native.close();}throw error;}
}
