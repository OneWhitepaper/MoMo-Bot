import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export async function verifiedManagementBinary(value = process.env.MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY): Promise<string> {
  assert.ok(value && isAbsolute(value), "Set MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY to the absolute approved native fixture binary");
  assert.equal(createHash("sha256").update(await readFile(value)).digest("hex"), binarySha, "Unapproved native fixture binary digest");
  return value;
}
export async function directoryDigest(root: string): Promise<string> {
  const entries: Array<[string, string]> = [];
  const visit = async (directory: string, prefix: string) => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = prefix + entry.name, path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path, name + "/");
      else if (entry.isFile()) entries.push([name, createHash("sha256").update(await readFile(path)).digest("hex")]);
      else throw new Error("Fixture input must be an ordinary file or directory");
    }
  };
  await visit(root, "");
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}
export interface FixtureInputBinding { version: 1; producerDigest: string; buildDigest: string; binaryDigest: string }
async function fixtureInputBinding(buildDirectory: string): Promise<FixtureInputBinding> {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const directories = ["apps/platform/src", "apps/platform/test", "apps/platform/migrations", "packages/platform-contracts/src", "server", "shared"];
  const paths = [...directories, "electron/managed-desktop.mjs", "scripts/platform-runtime/fixture.ts", "scripts/platform-runtime/desktop-flow.mjs", "scripts/platform-runtime/browser-qa.mjs", "scripts/platform-gateway/management-fixture.mjs", "scripts/platform-gateway/management-fixture.d.mts", "scripts/platform-gateway/upstream.mjs", "package.json", "pnpm-lock.yaml"];
  const inputs = [];
  for (const path of paths) {
    const value = directories.includes(path)
      ? await directoryDigest(join(root, path)) : createHash("sha256").update(await readFile(join(root, path))).digest("hex");
    inputs.push([path, value]);
  }
  return { version: 1, producerDigest: createHash("sha256").update(JSON.stringify(inputs)).digest("hex"), buildDigest: await directoryDigest(buildDirectory), binaryDigest: binarySha };
}
const binarySha = "42a08219aeaabaa297e455adb9138383a778e16fa21ec610956da384562b3203";
const catalog = { anthropic: ["claude-3-5-sonnet-20241022"], openai: ["gpt-4o"], openrouter: ["gpt-4o"] };
const credentialPattern = /\b(?:omd_|omg_|omb_install_|omb_workspace_|momo_runtime_|sk-)[A-Za-z0-9_.-]{20,}/;
export function assertPublic(value: unknown) {
  assert.equal(credentialPattern.test(JSON.stringify(value)), false, "Fixture evidence must not contain credentials");
}
export interface RuntimeFixtureMetadata {
  version: 1; platformOrigin: string; consoleOrigin: string; runtimeOrigin: string; mailboxUrl: string; evidenceDirectory: string; ownerId: string; inputBinding: FixtureInputBinding;
}
export function validateMetadata(value: unknown): RuntimeFixtureMetadata {
  assert.ok(value && typeof value === "object");
  const metadata = value as RuntimeFixtureMetadata;
  assert.equal(metadata.version, 1);
  assert.match(metadata.ownerId, /^[a-f0-9-]{36}$/);
  assert.ok(isAbsolute(metadata.evidenceDirectory));
  for (const field of ["platformOrigin", "consoleOrigin", "runtimeOrigin", "mailboxUrl"] as const) {
    const url = new URL(metadata[field]);
    assert.equal(url.protocol, "http:"); assert.equal(url.hostname, "127.0.0.1");
    assert.equal(url.username + url.password + url.search + url.hash, "");
    if (field !== "mailboxUrl") assert.equal(url.pathname, "/");
  }
  assert.equal(metadata.inputBinding?.version, 1);
  for (const digest of [metadata.inputBinding.producerDigest, metadata.inputBinding.buildDigest, metadata.inputBinding.binaryDigest]) assert.match(digest, /^[a-f0-9]{64}$/);
  assertPublic(metadata);
  return metadata;
}
async function listen(server: Server) {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function closeServer(server: Server) {
  await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
}
async function body(request: import("node:http").IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of request) { bytes += chunk.length; assert.ok(bytes <= 131_072); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function platformChild() {
  const init = await new Promise<any>(resolve => process.once("message", resolve));
  const startupFailed = async (cleanupConfirmed: boolean) => {
    await writeFile(init.startupErrorFile, JSON.stringify({ pid: process.pid, preReady: true, cleanupConfirmed, failure: cleanupConfirmed ? "platform-startup-failed" : "platform-startup-cleanup-unconfirmed" }, null, 2), { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      if (!process.send) { reject(new Error("Owned platform IPC unavailable")); return; }
      process.send({ type: "startup-error", cleanupConfirmed }, error => error ? reject(error) : resolve());
    });
    process.disconnect?.(); process.exitCode = 1;
  };
  const { startRuntimePlatformFixture } = await import("../../apps/platform/test/runtime-fixture.ts");
  const { createNewApiGateway } = await import("../../apps/platform/src/new-api-gateway.ts");
  const { setModelAssignment } = await import("../../apps/platform/src/model-access.ts");
  const gateway = createNewApiGateway({ origin: init.managementOrigin, serviceCredential: init.serviceCredential });
  const runtimeKey = randomBytes(32);
  const fixture = await startRuntimePlatformFixture({ consoleOrigin: init.consoleOrigin, managementGateway: gateway, gatewayRelayOrigin: init.relayOrigin, runtimeKey }).catch(async error => { await startupFailed(!(error instanceof AggregateError)); return null; });
  if (!fixture) return;
  try {
    const acquired = { platformOrigin: fixture.platformOrigin, platformEvidence: fixture.evidenceDirectory, databasePort: Number(new URL(fixture.pool.options.connectionString!).port), pid: process.pid };
    await writeFile(init.acquisitionFile, JSON.stringify(acquired, null, 2), { mode: 0o600 });
    process.send?.({ type: "acquired", info: acquired });
    if (init.failAt === "platform-seed") throw new Error("Isolated platform seed failure control");
    const owner = await fixture.login("desktop-owner@example.test");
    const steward = await fixture.login("desktop-steward@example.test");
    const headers = { "content-type": "application/json", cookie: owner.cookie };
    const organizations: Array<{ id: string; name: string; accountId: string }> = [];
    for (const name of ["第一组织", "设备验证组织"]) {
      const response = await fixture.request("/api/platform/v1/organizations", { method: "POST", headers, body: JSON.stringify({ name }) });
      assert.equal(response.status, 201);
      const { organization } = await response.json() as { organization: { id: string } };
      await fixture.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'owner')", [organization.id, steward.userId]);
      await setModelAssignment(fixture.pool, { organizationId: organization.id }, { catalog, credentialQuota: "500000", credentialTtlSeconds: 300 });
      const accountId = (await fixture.pool.query<{ id: string }>("SELECT id FROM momo_billing_accounts WHERE organization_id=$1", [organization.id])).rows[0].id;
      const wallet = await gateway.createAccount(randomUUID(), accountId);
      await fixture.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [accountId, wallet.walletId]);
      organizations.push({ id: organization.id, name, accountId });
    }
    const installation = await fixture.request("/api/platform/v1/installations", { method: "POST", headers, body: JSON.stringify({ clientInstanceId: randomUUID(), name: "个人验证设备", platform: "darwin", appVersion: "1.2.3" }) });
    assert.equal(installation.status, 201);
    const personal = await installation.json() as { credential: string; installation: { id: string } };
    const publicInfo = { ...acquired, organizations, ownerEmail: "desktop-owner@example.test" };
    process.send?.({ type: "ready", info: publicInfo });
    process.on("message", async (message: any) => {
      const { id, action, input = {} } = message;
      try {
        let result: any;
        const team = organizations[1];
        if (action === "info") result = publicInfo;
        else if (action === "otp") result = { otp: fixture.takeOtp(input.email) };
        else if (action === "expire-code") {
          const expired = await fixture.pool.query("UPDATE momo_desktop_enrollments SET created_at=now()-interval '601 seconds',expires_at=now()-interval '1 second' WHERE user_code_hash=$1", [createHmac("sha256", runtimeKey).update(`desktop-enrollment-user-code\0${input.code}`).digest("hex")]); assert.equal(expired.rowCount, 1); result = { expired: true };
        } else if (action === "expire-session") {
          await fixture.pool.query('UPDATE "session" SET "expiresAt"=now()-interval \'1 second\' WHERE "userId"=$1', [owner.userId]); result = { expired: true };
        } else if (action === "assignment") {
          await setModelAssignment(fixture.pool, { organizationId: team.id }, { catalog: input.withdraw ? { anthropic: [], openai: [], openrouter: [] } : catalog, credentialQuota: "500000", credentialTtlSeconds: 300 }); result = { changed: true };
        } else if (action === "member") {
          const response = await fixture.request(`/api/platform/v1/organizations/${team.id}/members/${owner.userId}`, { method: input.remove ? "DELETE" : "PATCH", headers: { "content-type": "application/json", cookie: steward.cookie }, ...(input.remove ? {} : { body: JSON.stringify({ role: input.role ?? "admin" }) }) });
          result = { status: response.status }; await response.body?.cancel();
        } else if (action === "restore-member") {
          await fixture.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'owner') ON CONFLICT(organization_id,user_id) DO UPDATE SET role='owner'", [team.id, owner.userId]); result = { restored: true };
        } else if (action === "revoke") {
          const response = await fixture.request(`/api/platform/v1/desktop-devices/${input.deviceId}?organizationId=${team.id}`, { method: "DELETE", headers: { cookie: steward.cookie } }); result = { status: response.status }; await response.body?.cancel();
        } else if (action === "boundaries") {
          Object.assign(owner, await fixture.login("desktop-owner@example.test"));
          const statuses: Record<string, number> = {};
          for (const [name, token, path] of [["account-on-model", null, "/api/desktop/gateway/openai/v1/responses"], ["installation-on-session", personal.credential, "/api/desktop/session"], ["installation-on-model", personal.credential, "/api/desktop/gateway/openai/v1/responses"]]) {
            const response = await fixture.request(path!, { method: path!.endsWith("responses") ? "POST" : "GET", headers: { ...(token ? { authorization: `Bearer ${token}` } : { cookie: owner.cookie }), "content-type": "application/json" }, ...(path!.endsWith("responses") ? { body: JSON.stringify({ model: "gpt-4o", input: "synthetic" }) } : {}) });
            statuses[name!] = response.status; await response.body?.cancel(); assert.equal(response.status, 401);
          }
          const rotated = await fixture.request(`/api/platform/v1/installations/${personal.installation.id}/credentials/rotate`, { method: "POST", headers: { ...headers, cookie: owner.cookie } });
          assert.equal(rotated.status, 200);
          const fresh = await rotated.json() as { credential: string };
          const previous = await fixture.request("/api/platform/v1/installations/self", { headers: { authorization: `Bearer ${personal.credential}` } });
          assert.equal(previous.status, 401); await previous.body?.cancel();
          const replacement = await fixture.request("/api/platform/v1/installations/self", { headers: { authorization: `Bearer ${fresh.credential}` } });
          assert.equal(replacement.status, 200); await replacement.body?.cancel();
          result = { statuses, installationRotationStatus: rotated.status, oldInstallationRejected: true, replacementInstallationAccepted: true };
        } else if (action === "ledger") {
          result = (await fixture.pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename ~ '(billing|gateway|quota|ledger|wallet|debit|usage)' AND tablename ~ '^[a-z_]+$' ORDER BY tablename")).rows;
          result = Object.fromEntries(await Promise.all(result.map(async ({ tablename }: { tablename: string }) => [tablename, (await fixture.pool.query(`SELECT to_jsonb(row) AS value FROM "${tablename}" row ORDER BY to_jsonb(row)::text`)).rows])));
        } else if (action === "close") { await fixture.close(); process.send?.({ id, result: { closed: true } }); process.disconnect?.(); return; }
        else throw new Error("Unknown owned fixture action");
        if (action !== "otp") assertPublic(result);
        process.send?.({ id, result });
      } catch (error) { process.send?.({ id, error: action === "close" ? "Owned platform close was not confirmed" : error instanceof Error ? error.message : "Owned fixture action failed" }); }
    });
  } catch {
    let cleanupConfirmed = true;
    try { await fixture.close(); } catch { cleanupConfirmed = false; }
    await startupFailed(cleanupConfirmed);
  }
}

export async function runUtility() {
  const port = (process as unknown as { parentPort: { on(event: string, handler: (event: { data: any }) => void): void; postMessage(message: unknown): void } }).parentPort;
  assert.ok(port);
  const { ProviderRegistry } = await import("../../server/harness/registry.ts");
  const { ManagedDesktopProviders, companyInstanceId, companyInstanceConfigs } = await import("../../server/managed-desktop.ts");
  const { makeFakeDriver } = await import("../../server/testing/fake-driver.ts");
  const { saveConfig, DATA_DIR } = await import("../../server/config.ts");
  const { portableWorkspaceConfig, excludedWorkspaceAuthPath } = await import("../../server/workspace-backup-policy.ts");
  const results = new Map<string, unknown>();
  let requestMode: string | undefined;
  let connection: Parameters<typeof companyInstanceConfigs>[0] | null = null;
  const drivers = ["claudeAgent", "codex", "openai-compat"].map(kind => {
    const fake = makeFakeDriver({ kind }); const original = fake.driver.create;
    fake.driver.create = async input => {
      const instance = await original(input);
      if (input.instanceId === "personal" || input.instanceId === "local") return instance;
      const environment = input.environment ?? {};
      const config = input.config as any;
      const url = kind === "claudeAgent" ? `${environment.ANTHROPIC_BASE_URL}/v1/messages` : `${kind === "codex" ? config.managed.url : config.url}/${kind === "codex" ? "responses" : "chat/completions"}`;
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/api\/desktop\/gateway\/(anthropic\/v1\/messages|openai\/v1\/responses|openrouter\/v1\/chat\/completions)$/);
      if (kind === "codex") assert.ok(environment.CODEX_HOME?.startsWith(DATA_DIR));
      if (kind === "claudeAgent") assert.ok(config.configDir.startsWith(DATA_DIR));
      return { ...instance, adapter: { ...instance.adapter, sendTurn: async turn => {
        const started = performance.now();
        const abort = new AbortController();
        const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${environment.OPENMAUSBOT_COMPANY_API_KEY ?? environment.ANTHROPIC_API_KEY}`, ...(kind === "claudeAgent" ? { "anthropic-version": "2023-06-01" } : {}) }, body: turn.text, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(25_000)]) }).catch(() => { throw new Error("Company model unavailable (network)"); });
        const reader = response.body!.getReader();
        const first = await reader.read();
        const firstFrameMs = Math.round(performance.now() - started);
        let text = Buffer.from(first.value ?? []).toString("utf8");
        if (requestMode === "pause") port.postMessage({ type: "acceptance:first-frame" });
        if (requestMode === "stop") abort.abort();
        else if (requestMode === "disconnect") await reader.cancel();
        else for (;;) { const chunk = await reader.read(); if (chunk.done) break; text += Buffer.from(chunk.value).toString("utf8"); }
        assertPublic(text);
        if (!response.ok) throw new Error(`Company model unavailable (${response.status}:${JSON.parse(text).error?.code ?? "unknown"})`);
        const turnId = response.headers.get("x-momo-request-id")!;
        const result = { status: response.status, nativeRequestId: response.headers.get("x-oneapi-request-id"), requestId: turnId, text, firstFrameMs, cancelled: requestMode === "stop" || requestMode === "disconnect", elapsedMs: Math.round(performance.now() - started), requestBytes: Buffer.byteLength(turn.text) };
        results.set(turnId, result);
        return { turnId };
      } } };
    };
    return fake.driver;
  });
  const registry = new ProviderRegistry(drivers, { npmAvailable: () => false });
  await registry.load({ personal: { driver: "claudeAgent" }, local: { driver: "openai-compat" } });
  const personal = registry.get("personal"), local = registry.get("local");
  const manager = new ManagedDesktopProviders({ registry, dataDirectory: DATA_DIR });
  saveConfig({ instances: { personal: { driver: "claudeAgent" }, local: { driver: "openai-compat" } } }, { replaceInstances: true });
  const savedConfig = await readFile(join(DATA_DIR, "config.json"), "utf8");
  port.on("message", event => { void (async () => {
    const message = event.data;
    try {
      if (message.type === "openmausbot:managed-desktop") { await manager.apply(message.connection); connection = message.connection; }
      else if (message.type === "openmausbot:managed-desktop-identity") { if (message.identity) await manager.migrateIdentity(message.identity); }
      else if (message.type === "openmausbot:managed-desktop-policy") { assert.equal(message.policy, null); }
      else if (message.type === "acceptance:probe") {
        requestMode = message.mode;
        assert.ok(connection); const id = companyInstanceId(connection, message.provider);
        const instance = registry.get(id); assert.ok(instance, "Company provider unavailable");
        const turn = await instance.adapter.sendTurn({ threadId: randomUUID(), text: JSON.stringify(message.body), model: message.body.model, cwd: DATA_DIR });
        port.postMessage({ type: "acceptance:result", requestId: message.requestId, result: results.get(turn.turnId) }); return;
      } else if (message.type === "acceptance:backup") {
        const { createWorkspaceBackupSnapshot, stageWorkspaceBackup, removeWorkspaceBackupJob } = await import("../../server/workspace-backup.ts");
        const password = randomBytes(32).toString("base64url");
        const backup = await createWorkspaceBackupSnapshot(DATA_DIR, { password, appVersion: "1.2.3" });
        let stagedId: string | undefined;
        try {
          const staged = await stageWorkspaceBackup(DATA_DIR, backup.path, { password, currentAppVersion: "1.2.3" }); stagedId = staged.id;
          const manifest = JSON.parse(await readFile(join(DATA_DIR, ".backups", staged.id, "staged", "manifest.json"), "utf8")) as { entries: Array<{ path: string; type: string }> };
          assert.equal(manifest.entries.some(entry => entry.path.startsWith("providers/")), false);
          for (const entry of manifest.entries.filter(entry => entry.type === "file")) assertPublic(await readFile(join(DATA_DIR, ".backups", staged.id, "staged", "data", entry.path), "utf8"));
          port.postMessage({ type: "acceptance:result", requestId: message.requestId, result: { actualEncryptedBackupCreatedAndStaged: true, entries: manifest.entries.map(entry => entry.path), providerHomesAbsent: true, plaintextSecretAbsent: true } }); return;
        } finally { if (stagedId) removeWorkspaceBackupJob(DATA_DIR, stagedId); removeWorkspaceBackupJob(DATA_DIR, backup.id); }
      } else if (message.type === "acceptance:inspect") {
        const config = await readFile(join(DATA_DIR, "config.json"), "utf8"); assert.equal(config, savedConfig);
        const backup = portableWorkspaceConfig(JSON.parse(config)); assertPublic(backup);
        const described = await registry.describe(); assertPublic(described);
        const ids = registry.instances().map(instance => instance.instanceId);
        assert.equal(registry.get("personal"), personal); assert.equal(registry.get("local"), local);
        await personal!.adapter.sendTurn({ threadId: "outage-personal", text: "synthetic personal", model: "claudeAgent-1" });
        await local!.adapter.sendTurn({ threadId: "outage-local", text: "synthetic local", model: "openai-compat-1" });
        const scopedHomes = connection ? Object.values(companyInstanceConfigs(connection, join(DATA_DIR, "providers", "company"))).filter(value => value.driver !== "openai-compat").length : 0;
        assert.equal(excludedWorkspaceAuthPath("providers/company/synthetic/claude/config.json"), true);
        port.postMessage({ type: "acceptance:result", requestId: message.requestId, result: { ids, personalAndLocalRetained: true, personalAndLocalTurns: 2, configUnchanged: true, portableBackupHasNoSecret: true, providerHomesExcludedFromBackup: true, registryHasNoSecret: true, scopedHomes, modelsReady: manager.modelsReady() } }); return;
      } else if (message.type === "acceptance:close") { await manager.close(); await registry.disposeAll(); port.postMessage({ type: "acceptance:result", requestId: message.requestId, result: { closed: true } }); process.exit(0); }
      else throw new Error("Unknown private utility message");
      port.postMessage({ type: "openmausbot:managed-desktop-result", requestId: message.requestId, ok: true });
    } catch (error) {
      const text = error instanceof Error ? error.message : "Utility request failed"; assertPublic(text);
      port.postMessage(message.type.startsWith("acceptance:") ? { type: "acceptance:result", requestId: message.requestId, error: text } : { type: "openmausbot:managed-desktop-result", requestId: message.requestId, ok: false });
    }
  })(); });
  port.postMessage({ type: "acceptance:ready", pid: process.pid, dataDirectory: DATA_DIR });
}

type CleanupFailure = "initialization-cleanup-unconfirmed" | "initialization-failed" | "platform-close-unconfirmed" | "platform-stop-unconfirmed" | "platform-exit-failed" | "platform-pre-ready-cleanup-unconfirmed" | "cleanup-action-failed" | "dependency-evidence-failed" | "home-removal-failed" | "resource-evidence-failed";
class OwnedCleanupError extends Error {
  readonly failure: CleanupFailure;
  constructor(failure: CleanupFailure) { super(failure); this.failure = failure; }
}
function ownedAbort(error: unknown, reason: Error): boolean {
  return error === reason || (error instanceof Error && error.cause === reason);
}

async function launch() {
  assert.deepEqual(process.argv.slice(2), ["--mode", "desktop"], "Use --mode desktop; hosted/local are separate gates");
  const binary = await verifiedManagementBinary();
  const evidenceDirectory = await mkdtemp(join(tmpdir(), "momo-a5-")); await chmod(evidenceDirectory, 0o700);
  const home = join(evidenceDirectory, "home"); await mkdir(home, { mode: 0o700 });
  const ownerId = randomUUID(); const cleanup: Array<{ resource: string; close(): Promise<unknown> }> = [];
  const resources: Record<string, unknown> = { ownerId, launcherPid: process.pid, home, evidenceDirectory, binary, binarySha };
  const startup = new AbortController();
  const shutdownReason = new Error("Owned fixture shutdown");
  let initialization: Promise<void> = Promise.resolve();
  let closing: Promise<void> | undefined;
  const record = async (entry: unknown) => { assertPublic(entry); await appendFile(join(evidenceDirectory, "events.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 }); };
  let resourceWrites = Promise.resolve();
  let resourceEvidenceFailed = false;
  const saveResources = () => {
    const value = JSON.stringify(resources, null, 2);
    const operation = resourceWrites.then(() => writeFile(join(evidenceDirectory, "resources.json"), value, { mode: 0o600 }));
    resourceWrites = operation.catch(() => { resourceEvidenceFailed = true; });
    return operation;
  };
  const stop = async () => closing ??= (async () => {
    startup.abort(shutdownReason);
    let initializationOutcome: { status: string; failure?: CleanupFailure } = { status: "fulfilled" };
    try { await initialization; }
    catch (error) {
      initializationOutcome = error instanceof AggregateError
        ? { status: "rejected", failure: "initialization-cleanup-unconfirmed" }
        : ownedAbort(error, shutdownReason) ? { status: "interrupted-cleanly" } : { status: "rejected", failure: "initialization-failed" };
    }
    await resourceWrites;
    const outcomes: Array<{ resource: string; status: "fulfilled" | "rejected"; failure?: CleanupFailure }> = [];
    for (const action of cleanup.toReversed()) {
      try { await action.close(); outcomes.push({ resource: action.resource, status: "fulfilled" }); }
      catch (error) { outcomes.push({ resource: action.resource, status: "rejected", failure: error instanceof OwnedCleanupError ? error.failure : "cleanup-action-failed" }); }
    }
    const resourceCleanupConfirmed = initializationOutcome.failure !== "initialization-cleanup-unconfirmed" && outcomes.every(outcome => outcome.status === "fulfilled");
    const dependencyEvidence = join(evidenceDirectory, "dependencies");
    const platformInfo = resources.platform as { platformEvidence?: string } | undefined;
    const nativeInfo = resources.native as { logPath?: string } | undefined;
    try {
      await mkdir(dependencyEvidence, { recursive: true, mode: 0o700 });
      for (const [name, file] of [["platform.jsonl", platformInfo?.platformEvidence && join(platformInfo.platformEvidence, "evidence.jsonl")], ["native.log", nativeInfo?.logPath]]) {
        if (!file) continue;
        try {
          const text = await readFile(file, "utf8");
          const sanitized = text.replace(/\b(?:omd_|omg_|omb_install_|omb_workspace_|momo_runtime_|sk-)[A-Za-z0-9_.-]{20,}/g, "[REDACTED]");
          assertPublic(sanitized); await writeFile(join(dependencyEvidence, name!), sanitized, { mode: 0o600 });
        } catch { outcomes.push({ resource: name!, status: "rejected", failure: "dependency-evidence-failed" }); }
      }
    } catch { outcomes.push({ resource: "dependency-evidence", status: "rejected", failure: "dependency-evidence-failed" }); }
    let homeRemoved = false;
    if (resourceCleanupConfirmed) {
      try { await rm(home, { recursive: true, force: true }); homeRemoved = true; }
      catch { outcomes.push({ resource: "home", status: "rejected", failure: "home-removal-failed" }); }
    }
    await resourceWrites;
    if (resourceEvidenceFailed) outcomes.push({ resource: "resource-evidence", status: "rejected", failure: "resource-evidence-failed" });
    const cleanupConfirmed = resourceCleanupConfirmed && homeRemoved;
    const succeeded = initializationOutcome.status !== "rejected" && cleanupConfirmed && outcomes.every(outcome => outcome.status === "fulfilled");
    const status = succeeded ? initializationOutcome.status === "interrupted-cleanly" ? "interrupted-cleanly" : "closed" : "failed";
    await writeFile(join(evidenceDirectory, "cleanup.json"), JSON.stringify({ status, cleanupConfirmed, initialization: initializationOutcome, resources, outcomes, homeRemoved, ...(!homeRemoved ? { homeRetainedForRecovery: true } : {}) }, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ event: "fixture_stopped", ownerId, status, cleanupConfirmed, evidenceDirectory }));
    if (!succeeded) throw new OwnedCleanupError(initializationOutcome.failure ?? outcomes.find(outcome => outcome.failure)?.failure ?? "cleanup-action-failed");
  })();
  process.once("SIGINT", () => { void stop().then(() => process.exit(0), () => process.exit(1)); });
  process.once("SIGTERM", () => { void stop().then(() => process.exit(0), () => process.exit(1)); });
  await saveResources();
  console.log(JSON.stringify({ event: "fixture_starting", ownerId, launcherPid: process.pid, home, evidenceDirectory }));
  const initialize = async () => {
    startup.signal.throwIfAborted();
    const consoleSocket = createServer((_, response) => response.writeHead(503).end());
    const consoleOrigin = await listen(consoleSocket); const consolePort = Number(new URL(consoleOrigin).port); await closeServer(consoleSocket);
    const { createManagementGatewayFixture } = await import("../platform-gateway/management-fixture.mjs");
    startup.signal.throwIfAborted();
    const previousTmpdir = process.env.TMPDIR;
    let native;
    try { process.env.TMPDIR = home; native = await createManagementGatewayFixture({ binary, signal: startup.signal }); }
    finally { if (previousTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTmpdir; }
    cleanup.push({ resource: "native", close: native.close });
    Object.assign(resources, { native: JSON.parse(await readFile(join(native.evidence, "fixture.json"), "utf8")), nativeEvidence: native.evidence });
    await saveResources();
    startup.signal.throwIfAborted();
    const buildDirectory = join(home, "console-output");
    await cp(fileURLToPath(new URL("../../apps/console/.output", import.meta.url)), buildDirectory, { recursive: true, dereference: true });
    const inputBinding = await fixtureInputBinding(buildDirectory);
    Object.assign(resources, { buildDirectory, inputBinding });
    await writeFile(join(evidenceDirectory, "input-binding.json"), JSON.stringify(inputBinding, null, 2), { mode: 0o600 });
    await saveResources();
    startup.signal.throwIfAborted();
    const child = fork(fileURLToPath(import.meta.url), ["--platform-child"], { cwd: home, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home }, execArgv: ["--experimental-strip-types"], stdio: ["ignore", "pipe", "pipe", "ipc"] });
    child.stdout!.on("data", chunk => { void record({ source: "platform", output: String(chunk) }); });
    child.stderr!.on("data", chunk => { void record({ source: "platform-stderr", output: String(chunk) }); });
    const exited = once(child, "exit");
    const calls = new Map<string, { resolve(value: any): void; reject(error: Error): void }>();
    let platformReady = false;
    let platformStartupCleanupConfirmed: boolean | undefined;
    const ready = new Promise<any>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        reject(new Error(`Owned platform exited before readiness (${signal ?? code})`));
        for (const pending of calls.values()) pending.reject(new Error("Owned platform child exited"));
        calls.clear();
      });
      child.on("message", (message: any) => {
        if (message.type === "acquired") { resources.platform = message.info; void saveResources().catch(() => {}); }
        else if (message.type === "startup-error") {
          platformStartupCleanupConfirmed = message.cleanupConfirmed === true;
          resources.platformStartup = { cleanupConfirmed: platformStartupCleanupConfirmed };
          reject(new Error("Owned platform startup failed"));
        }
        else if (message.type === "ready") { platformReady = true; resolve(message.info); }
        else if (calls.has(message.id)) { const pending = calls.get(message.id)!; calls.delete(message.id); if (message.error) pending.reject(new Error(message.error)); else pending.resolve(message.result); }
      });
    });
    let suspended = false;
    const rpc = async (action: string, input: unknown = {}) => {
      const id = randomUUID();
      return new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => { calls.delete(id); reject(new Error(`Platform fixture action timed out: ${action}`)); }, 40_000);
        calls.set(id, { resolve(value) { clearTimeout(timer); resolve(value); }, reject(error) { clearTimeout(timer); reject(error); } });
        child.send({ id, action, input });
      });
    };
    cleanup.push({ resource: "platform", close: async () => {
      let closeAcknowledged = false;
      let failure: CleanupFailure | undefined;
      try {
        if (suspended) { child.kill("SIGCONT"); suspended = false; }
        if (platformReady) {
          try {
            assert.ok(child.exitCode === null && child.signalCode === null);
            const result = await rpc("close"); assert.equal(result?.closed, true); closeAcknowledged = true;
          } catch { failure = "platform-close-unconfirmed"; }
        }
      } finally {
        let joined = child.exitCode !== null || child.signalCode !== null;
        try {
          if (!joined) child.kill("SIGTERM");
          if (!joined) joined = await Promise.race([exited.then(() => true, () => false), delay(30_000, false, { ref: false })]);
          if (!joined) { child.kill("SIGKILL"); joined = await Promise.race([exited.then(() => true, () => false), delay(5000, false, { ref: false })]); }
        } catch { joined = false; }
        resources.platformShutdown = { ready: platformReady, closeAcknowledged, joined, exitCode: child.exitCode, signal: child.signalCode, startupCleanupConfirmed: platformStartupCleanupConfirmed ?? null };
        if (!joined) failure ??= "platform-stop-unconfirmed";
        else if (platformReady && child.exitCode !== null && child.exitCode !== 0) failure ??= "platform-exit-failed";
        else if (!platformReady && platformStartupCleanupConfirmed !== true) failure ??= "platform-pre-ready-cleanup-unconfirmed";
      }
      if (failure) throw new OwnedCleanupError(failure);
    } });
    resources.platformPid = child.pid; await saveResources();
    child.send({ consoleOrigin, managementOrigin: native.managementOrigin, relayOrigin: native.relayOrigin, serviceCredential: native.serviceCredential, acquisitionFile: join(evidenceDirectory, "platform-acquired.json"), startupErrorFile: join(evidenceDirectory, "platform-pre-ready-error.json"), failAt: process.env.OMB_A5_FIXTURE_FAIL_AT });
    const readyDeadline = AbortSignal.any([startup.signal, AbortSignal.timeout(60_000)]);
    const info = await new Promise<any>((resolve, reject) => {
      const aborted = () => reject(readyDeadline.reason);
      readyDeadline.addEventListener("abort", aborted, { once: true });
      if (readyDeadline.aborted) aborted();
      ready.then(resolve, reject).finally(() => readyDeadline.removeEventListener("abort", aborted));
    });
    startup.signal.throwIfAborted();
    for (const organization of info.organizations) await native.fundWallet(organization.accountId);
    Object.assign(resources, { platform: info, consolePort });
    const consoleEntry = resolve(buildDirectory, "server/index.mjs");
    const consoleChild = spawn(process.execPath, [consoleEntry], { cwd: home, env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, NODE_ENV: "production", NITRO_HOST: "127.0.0.1", NITRO_PORT: String(consolePort), NUXT_PLATFORM_BASE_URL: info.platformOrigin }, stdio: ["ignore", "pipe", "pipe"] });
    const consoleExited = once(consoleChild, "exit");
    consoleChild.stdout!.on("data", chunk => { void record({ source: "console", output: String(chunk) }); });
    consoleChild.stderr!.on("data", chunk => { void record({ source: "console-stderr", output: String(chunk) }); });
    resources.consolePid = consoleChild.pid;
    cleanup.push({ resource: "console", close: async () => {
      if (consoleChild.exitCode !== null || consoleChild.signalCode !== null) return;
      consoleChild.kill("SIGTERM");
      if (!await Promise.race([consoleExited.then(() => true), delay(5000, false)])) { consoleChild.kill("SIGKILL"); await consoleExited; }
    } });
    const queue: any[] = [], pending = new Map<string, (result: unknown) => void>(); let desktopReady = false;
    const controls = createServer((request, response) => { void (async () => {
      assert.equal(request.headers.host, new URL(runtimeOrigin).host);
      const url = new URL(request.url ?? "/", runtimeOrigin);
      if (!url.pathname.startsWith(`/${ownerId}/`)) { response.writeHead(404).end(); return; }
      const action = url.pathname.slice(ownerId.length + 2);
      let result: any;
      if (request.method === "GET" && action === "desktop/next") result = queue.shift() ?? null;
      else if (request.method === "GET" && action === "desktop/ready") result = { ready: desktopReady };
      else if (request.method === "GET" && action === "info") result = info;
      else if (request.method === "GET" && action === "input-binding") {
        const current = await fixtureInputBinding(buildDirectory);
        assert.deepEqual(current, inputBinding, "Fixture producer or served build changed; restart the isolated fixture");
        result = current;
      }
      else if (request.method === "POST") {
        const input = await body(request);
        if (action === "desktop/ready") { desktopReady = true; await record({ event: "electron_ready", ...input }); result = { ready: true }; }
        else if (action === "desktop/stopped") { desktopReady = false; result = { stopped: true }; }
        else if (action === "desktop/result") { assertPublic(input); pending.get(input.id)?.(input); pending.delete(input.id); result = { accepted: true }; }
        else if (action === "desktop/call") {
          assertPublic(input); const id = randomUUID();
          result = await new Promise(resolve => { const timer = setTimeout(() => { pending.delete(id); resolve({ error: "Desktop command timed out" }); }, 90_000); pending.set(id, value => { clearTimeout(timer); resolve(value); }); queue.push({ id, ...input }); });
        } else if (action === "outage") { if (input.enabled !== suspended) { child.kill(input.enabled ? "SIGSTOP" : "SIGCONT"); suspended = input.enabled; } result = { suspended }; }
        else if (action === "usage") {
          const accountId = info.organizations[1].accountId;
          result = { usage: await gatewayUsage(native.managementOrigin, native.serviceCredential, accountId), other: await gatewayUsage(native.managementOrigin, native.serviceCredential, info.organizations[0].accountId), calls: native.upstreamCalls() };
        } else if (action === "fund") { await native.fundWallet(info.organizations[1].accountId, input.quota); result = { funded: true }; }
        else if (action === "failover") { await native.setNativeFailover(input.enabled); result = { enabled: input.enabled }; }
        else if (action === "release-streams") result = { released: native.releasePausedStreams() };
        else result = await rpc(action, input);
      } else { response.writeHead(405).end(); return; }
      if (action !== "otp") assertPublic(result);
      response.setHeader("content-type", "application/json"); response.setHeader("cache-control", "no-store"); response.end(JSON.stringify(result));
    })().catch(error => { assertPublic(String(error)); if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" }); response.end(JSON.stringify({ error: String(error) })); }); });
    const runtimeOrigin = await listen(controls); cleanup.push({ resource: "controls", close: () => closeServer(controls) });
    resources.runtimeOrigin = runtimeOrigin;
    const metadata = validateMetadata({ version: 1, platformOrigin: info.platformOrigin, consoleOrigin, runtimeOrigin, mailboxUrl: `${runtimeOrigin}/${ownerId}/otp`, evidenceDirectory, ownerId, inputBinding });
    await writeFile(join(evidenceDirectory, "fixture.json"), JSON.stringify(metadata, null, 2), { mode: 0o600 });
    await saveResources();
    const utilityEntry = `import { runUtility } from ${JSON.stringify(new URL(import.meta.url).href)}; await runUtility();\n`;
    await writeFile(join(home, "utility.mjs"), utilityEntry, { mode: 0o600 });
    for (let n = 0; n < 100; n++) { startup.signal.throwIfAborted(); try { if ((await fetch(`${consoleOrigin}/login`)).status === 200) break; } catch {} await delay(100); if (n === 99) throw new Error("Built console did not start"); }
    await record({ event: "fixture_ready", ...metadata });
    console.log(JSON.stringify({ ...metadata, fixtureJson: join(evidenceDirectory, "fixture.json") }, null, 2));
  };
  initialization = initialize();
  try { await initialization; await new Promise<void>(() => {}); }
  catch (error) { await stop(); if (!ownedAbort(error, shutdownReason)) throw new OwnedCleanupError("initialization-failed"); }
}
async function gatewayUsage(origin: string, serviceCredential: string, accountId: string) {
  const { createNewApiGateway } = await import("../../apps/platform/src/new-api-gateway.ts");
  const gateway = createNewApiGateway({ origin, serviceCredential });
  return { ...await gateway.listUsage(accountId), wallet: await gateway.readAccount(accountId) };
}
if (process.argv[2] === "--platform-child") {
  try { await platformChild(); }
  catch { console.error("Owned platform fixture startup failed"); process.exitCode = 1; process.disconnect?.(); }
}
else if (process.argv[2] === "--mode") {
  try { await launch(); }
  catch { console.error("Owned runtime fixture failed; inspect its cleanup receipt or approved binary input"); process.exitCode = 1; }
}
