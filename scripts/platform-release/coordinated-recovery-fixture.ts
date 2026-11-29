import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { DatabaseSync, backup } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAuth } from "../../apps/platform/src/auth.ts";
import { accountFor, billingAccountState, billingUsage, organizationAccount } from "../../apps/platform/src/billing-accounts.ts";
import { createBillingOperations } from "../../apps/platform/src/billing-operations.ts";
import { connectDatabase, migrate } from "../../apps/platform/src/database.ts";
import { PlatformError } from "../../apps/platform/src/errors.ts";
import { listInstallations, readInstallation, registerInstallation, revokeInstallation } from "../../apps/platform/src/installations.ts";
import { acceptInvitation, createInvitation } from "../../apps/platform/src/invitations.ts";
import { createNewApiGateway } from "../../apps/platform/src/new-api-gateway.ts";
import { changeMember, createOrganization, listMembers } from "../../apps/platform/src/organizations.ts";
import { createWorkspace, listWorkspaces } from "../../apps/platform/src/workspaces.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "../../apps/platform/test/fixture.ts";
import { freePortBlock } from "../../server/testing/ports.ts";
import { canonicalJson } from "../../shared/package-format.ts";
import { verificationServerEnvironment } from "../control-omb.ts";
import { verifyPricingFixtureBinary } from "../platform-gateway/management-fixture.mjs";
import { fakeUpstream, markers, pricingModels } from "../platform-gateway/upstream.mjs";
import { readBoundFile } from "../platform-migration/files.ts";
import { restorePrivateMaterial, sealPrivateMaterial, type PrivateMaterialScope } from "../platform-migration/private-material.ts";
import { inspectRuntimeArtifact } from "./artifact-check.ts";
import { validateBackupComponentWitnesses, type BackupComponentWitness } from "./backup-set.ts";
import { createSyntheticFleetRecovery, readFleetRecoveryRelease } from "./fleet-recovery.ts";
import { launchNativeRecovery, readNativeRecoveryState, seedNativeAdmin, ownsDatabase, noPaymentConfigured, portClosed } from "./native-wallet-restore.mjs";
import { startNpmFixtureProcess } from "./npm-runtime-process.ts";
import { assertActiveFixtureRevocations, createFixtureRevocationSigner, drainRecoveryDatabase, observeFixtureRevocations, recoveryDatabaseContents,
  replayFixtureRevocations, type FixtureRevocationSubject } from "./recovery-fixture.ts";
import { validateFixtureRevocations, type FixtureRevocationJournal, type FixtureRevocationScope } from "./recovery-revocations.ts";

const execute = promisify(execFile);
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const json = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const model = pricingModels.token;
const privateItems = ["native.session", "native.crypto", "native.management", "native.delivery", "fixture.native-admin",
  "platform.auth", "runtime.connections", "runtime.archive-password"] as const;
const restoredComponents = ["platform_database", "native_database", "runtime_state", "fleet_state", "private_material"] as const;
const privateSchemaSha256 = hash(JSON.stringify({ kind: "momo-coordinated-private-fixture", version: 1, encoding: "utf-8", items: [...privateItems].sort() }));
type NativeProcess = { receipt: { pid: number; ports: number[]; exit: unknown }; stop(): Promise<{ forced: boolean }> };
type NativeCall = { phase: string; requestId: string; status: number; completed: boolean };
type PlatformDatabase = Awaited<ReturnType<typeof createFixtureDatabase>>;
type PgArchiveReceipt = { bytes: number; sha256: string };
type WitnessValidation = ReturnType<typeof validateBackupComponentWitnesses>;
type WitnessRefusal = { changed: "platform_migration_receipt" | "workspace_archive" | "workspace_configuration" | "workspace_alerts"; validation: WitnessValidation; userStatus: number; modelStatus: number; platformAdmission: "denied" };
type BackupWitnessEvidence = { source: BackupComponentWitness[]; restored: BackupComponentWitness[]; validation: WitnessValidation;
  platformMigrationCount: number; platformMigrationSources: { sourceSha256: string; restoredSha256: string }; refusals: WitnessRefusal[] };
type RevocationReceipt = Awaited<ReturnType<typeof replayFixtureRevocations>>;
type RevocationReplayEvidence = {
  authority: FixtureRevocationScope & { kind: "signed_fixture_source"; publicKeySha256: string; payloadSha256: string; signatureSha256: string };
  stale: { reason: "checkpoint_mismatch"; admission: "closed"; userStatus: number; modelStatus: number; platformAdmission: "denied"; databaseUnchanged: true };
  first: RevocationReceipt; repeat: RevocationReceipt; repeatDatabaseUnchanged: true;
  restoredAccess: { member: number; installation: number; owner: number; unaffectedInstallation: number };
};
const workspaceBudgetUsd = 0.001;
const workspaceWarningPercent = 5;
const workspaceConfigKeys = ["profile", "language", "budgets", "billing", "rooms", "threads", "localVm", "features", "browserProfiles"] as const;
const receiptDigest = (bytes: Buffer): PgArchiveReceipt => ({ bytes: bytes.length, sha256: hash(bytes) });

function workspaceJson(data: string, path: string): Record<string, unknown> {
  const { data: bytes } = readBoundFile(join(data, path), 1024 * 1024, true);
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)); }
  catch { throw new Error(`Invalid workspace witness JSON: ${path}`); }
  assert.ok(value && typeof value === "object" && !Array.isArray(value), "Invalid workspace witness JSON");
  return value as Record<string, unknown>;
}

function workspaceSettings(data: string) {
  const config = workspaceJson(data, "config.json");
  const settings = Object.fromEntries(workspaceConfigKeys.filter(key => Object.hasOwn(config, key)).map(key => [key, config[key]]));
  if (settings.features && typeof settings.features === "object") {
    delete (settings.features as Record<string, unknown>).sharedComputers;
    if (!Object.keys(settings.features).length) delete settings.features;
  }
  return settings;
}

function workspaceAlerts(data: string) {
  const alerts = workspaceJson(data, "usage/alerts.json");
  assert.ok(typeof alerts.month === "string" && /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(alerts.month)
    && alerts.monthlyUsd === workspaceBudgetUsd && alerts.warn === true && [undefined, true].includes(alerts.cap as true | undefined),
  "Missing or invalid persisted workspace spend warning");
  return alerts;
}

async function observeWorkspaceState(data: string) {
  const usage = join(data, "usage"), months = (await readdir(usage)).filter(name => /^\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/u.test(name)).sort();
  assert.ok(months.length > 0 && months.length <= 24, "Missing or unbounded workspace usage witness");
  const files = months.map(month => [month, readBoundFile(join(usage, month), 1024 * 1024, false).digest]);
  const alerts = workspaceAlerts(data);
  assert.ok(months.includes(`${alerts.month}.jsonl`) && alerts.cap === undefined, "Spend warning does not match the fixture usage ledger");
  return { configurationSha256: hash(canonicalJson(workspaceSettings(data))), usageSha256: hash(JSON.stringify(files)), alertsSha256: hash(canonicalJson(alerts)) };
}

async function platformMigrations(client: Pick<PlatformDatabase["pool"], "query">) {
  const { rows } = await client.query<{ version: string; checksum: string }>('SELECT version,checksum FROM momo_schema_migrations ORDER BY version COLLATE "C"');
  assert.ok(rows.length > 0 && rows.length <= 256, "Missing or unbounded platform migration receipts");
  assert.ok(rows.every(row => /^\d{4}_[a-z0-9_]+\.sql$/u.test(row.version) && /^[0-9a-f]{64}$/u.test(row.checksum)), "Invalid platform migration receipt");
  return { rows, sha256: hash(JSON.stringify(rows.map(row => [row.version, row.checksum]))) };
}

async function platformMigrationSources(receipts: Awaited<ReturnType<typeof platformMigrations>>) {
  const directory = fileURLToPath(new URL("../../apps/platform/migrations/", import.meta.url));
  const versions = (await readdir(directory)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/u.test(name)).sort();
  assert.deepEqual(versions, receipts.rows.map(row => row.version));
  const sources = await Promise.all(versions.map(async version => [version, hash(await readFile(join(directory, version)))]));
  const sourceSha256 = hash(JSON.stringify(sources));
  assert.equal(sourceSha256, receipts.sha256, "Local SQL sources do not match installed migration receipts");
  return sourceSha256;
}

function observeNativeSchema(path: string) {
  const sqlite = new DatabaseSync(path, { readOnly: true });
  try {
    const schema = sqlite.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type,name").all();
    assert.ok(schema.length > 0 && schema.length <= 4096, "Missing or unbounded native schema");
    return hash(JSON.stringify(schema));
  } finally { sqlite.close(); }
}
type PgArchiveIntegrity = {
  damaged: PgArchiveReceipt & { restoreDispatches: number; destinationTableCount: number; userStatus: number; modelStatus: number; platformAdmission: "denied" };
  original: PgArchiveReceipt & { restoreDispatches: number };
};
type CoordinatedResult = Record<string, unknown> & {
  status: "passed"; setId: string; restoredComponents: typeof restoredComponents; privateMaterialReconciled: true;
  fleetStateReconciled: true; fleetHostEffectsExecuted: false; pgArchiveIntegrity: PgArchiveIntegrity; backupWitnesses: BackupWitnessEvidence;
  revocationReplay: RevocationReplayEvidence;
};

async function until<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 25_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${label}`);
}

async function listen(server: Server) {
  await new Promise<void>((yes, no) => server.once("error", no).listen(0, "127.0.0.1", yes));
  const address = server.address(); assert.ok(address && typeof address !== "string");
  return address.port;
}

class RecoveryWitnessMismatch extends Error {
  readonly validation: WitnessValidation;
  constructor(validation: WitnessValidation) {
    super(`Recovery witnesses disagree: ${validation.reasonCodes.join(", ")}`);
    this.validation = validation;
  }
}

async function close(server: Server) {
  if (!server.listening) return;
  await new Promise<void>((yes, no) => { server.close(error => error ? no(error) : yes()); server.closeAllConnections(); });
}

export async function createRecoveryAdmission() {
  let phase = "closed", active = 0, remaining = 0, runtimeOrigin = "", gatewayOrigin = "";
  let reconciling = false;
  const calls: NativeCall[] = [], denied: Array<{ phase: string; path: string }> = [], errors: string[] = [];
  const events: Array<{ at: string; phase: string; action: string; active: number }> = [];
  const record = (action: string) => events.push({ at: new Date().toISOString(), phase, action, active });
  const server = createServer(async (req, res) => {
    let admitted = false;
    try {
      const path = req.url ?? "";
      if (phase === "closed") { denied.push({ phase, path }); res.writeHead(503).end("Recovery admission is closed"); return; }
      if (path === "/model/v1/models" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: model }] })); return;
      }
      const isModel = path === "/model/v1/chat/completions" && req.method === "POST";
      const runtimeRoute = path.startsWith("/runtime/api/") && !path.includes("workspace-backup");
      if ((!isModel && !runtimeRoute) || (isModel && remaining <= 0)) { res.writeHead(404).end(); return; }
      const target = new URL(isModel ? "/v1/chat/completions" : path.slice("/runtime".length), isModel ? gatewayOrigin : runtimeOrigin);
      assert.equal(target.hostname, "127.0.0.1");
      if (isModel) remaining--;
      active++; admitted = true;
      let size = 0;
      const parts: Buffer[] = [];
      for await (const chunk of req) { size += chunk.length; assert.ok(size <= 2 * 1024 * 1024); parts.push(chunk); }
      const body = Buffer.concat(parts);
      const reply = await fetch(target, { method: req.method, redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { "content-type": "application/json", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) },
        ...(body.length ? { body } : {}) });
      const requestId = reply.headers.get("x-oneapi-request-id");
      const receipt = isModel ? { phase, requestId: requestId ?? "", status: reply.status, completed: false } : null;
      if (receipt) { assert.match(receipt.requestId, /^[A-Za-z0-9_-]{1,64}$/u); calls.push(receipt); }
      const responseBytes = Buffer.from(await reply.arrayBuffer()); assert.ok(responseBytes.length <= 8 * 1024 * 1024);
      res.writeHead(reply.status, { "content-type": reply.headers.get("content-type") ?? "application/json", ...(requestId ? { "x-oneapi-request-id": requestId } : {}) }).end(responseBytes);
      if (receipt) receipt.completed = true;
    } catch { errors.push("coordinator request failed"); if (!res.headersSent) res.writeHead(502); res.end(); }
    finally { if (admitted) active--; }
  });
  const port = await listen(server);
  const assertClosed = () => { assert.equal(phase, "closed"); assert.equal(active, 0); };
  const open = (next: "source" | "restored") => { assertClosed(); assert.ok(runtimeOrigin && gatewayOrigin); phase = next; remaining = 1; record("opened"); };
  return { port, origin: `http://127.0.0.1:${port}`, calls, denied, errors, events,
    bindRuntime(origin: string) { assert.equal(phase, "closed"); assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/u); runtimeOrigin = origin; },
    bindGateway(origin: string) { assert.equal(phase, "closed"); assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/u); gatewayOrigin = origin; },
    openSource() { assert.equal(calls.length, 0); assert.equal(reconciling, false); open("source"); },
    async openRestored<T>(source: BackupComponentWitness[], restored: BackupComponentWitness[], reconcile: () => Promise<T>) {
      assertClosed();
      assert.equal(reconciling, false);
      const validation = validateBackupComponentWitnesses(source, restored);
      if (validation.status !== "witnesses_match") throw new RecoveryWitnessMismatch(validation);
      reconciling = true;
      try {
        const reconciliation = await reconcile();
        record("reconciled"); open("restored");
        return { validation, reconciliation };
      } finally { reconciling = false; }
    },
    async platform<T>(action: () => Promise<T>): Promise<T> {
      if (phase === "closed") { denied.push({ phase, path: "platform-service" }); throw new Error("Recovery admission is closed"); }
      active++;
      try { return await action(); } finally { active--; }
    },
    async freeze() {
      phase = "closed"; record("closed");
      await until(async () => active === 0 ? true : undefined, "admitted requests to drain"); record("drained");
      return { operationId: randomUUID(), cutoverWatermark: String(calls.length), at: new Date().toISOString(), active, calls: calls.length };
    },
    assertClosed,
    async close() { await close(server); await portClosed(port); },
  };
}

async function verifyWitnessRefusals({ gate, sourceWitnesses, restoredWitnesses, archivePath, runtimeData, platform, outgoing, request, upstreamAttempts }: {
  gate: Awaited<ReturnType<typeof createRecoveryAdmission>>;
  sourceWitnesses: BackupComponentWitness[];
  restoredWitnesses: BackupComponentWitness[];
  archivePath: string;
  runtimeData: string;
  platform: PlatformDatabase["pool"];
  outgoing: string;
  request(path: string, expected: number, init: RequestInit): Promise<Response>;
  upstreamAttempts(): number;
}) {
  const refusals: WitnessRefusal[] = [];
  async function refuse(changed: WitnessRefusal["changed"], expected: string, candidate: BackupComponentWitness) {
    const witnesses = restoredWitnesses.map(row => row.name === candidate.name ? candidate : row);
    let validation: WitnessValidation | undefined;
    await assert.rejects(gate.openRestored(sourceWitnesses, witnesses, async () => assert.fail("Mismatched witnesses entered reconciliation")), (error: unknown) => {
      if (!(error instanceof RecoveryWitnessMismatch)) return false;
      validation = error.validation;
      return true;
    });
    assert.ok(validation);
    assert.deepEqual(validation.reasonCodes, [expected]);
    assert.equal(validation.admission, "closed");
    gate.assertClosed();
    await assert.rejects(gate.platform(async () => assert.fail("Mismatched witnesses opened platform admission")), /admission is closed/u);
    const userStatus = (await request(outgoing, 503, json({ text: changed }))).status;
    const modelStatus = (await fetch(gate.origin + "/model/v1/chat/completions", json({ model }))).status;
    assert.equal(modelStatus, 503); assert.equal(upstreamAttempts(), 1);
    refusals.push({ changed, validation, userStatus, modelStatus, platformAdmission: "denied" });
  }
  const platformWitness = restoredWitnesses.find(row => row.name === "platform_database")!;
  const workspaceWitness = restoredWitnesses.find(row => row.name === "runtime_state")!;
  const client = await platform.connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(`UPDATE momo_schema_migrations SET checksum=CASE WHEN checksum=$1 THEN $2 ELSE $1 END
      WHERE version=(SELECT min(version COLLATE "C") FROM momo_schema_migrations)`, ["0".repeat(64), "1".repeat(64)]);
    assert.equal(rowCount, 1);
    await refuse("platform_migration_receipt", "observed_binding_mismatch", { ...platformWitness,
      binding: { ...platformWitness.binding, migrationReceiptsSha256: (await platformMigrations(client)).sha256 } });
  } finally {
    try { await client.query("ROLLBACK"); } finally { client.release(); }
  }
  assert.equal((await platformMigrations(platform)).sha256, platformWitness.binding.migrationReceiptsSha256);

  const controls = await mkdtemp(join(dirname(archivePath), "witness-controls-"));
  await chmod(controls, 0o700); await mkdir(join(controls, "usage"), { mode: 0o700 });
  const alteredArchive = join(controls, "workspace.backup"), bytes = await readFile(archivePath);
  bytes[bytes.length - 1]! ^= 1;
  await writeFile(alteredArchive, bytes, { mode: 0o600, flag: "wx" });
  await refuse("workspace_archive", "archive_mismatch", { ...workspaceWitness, archive: receiptDigest(await readFile(alteredArchive)) });
  const settings = { ...workspaceSettings(runtimeData), language: "zh" };
  await writeFile(join(controls, "config.json"), JSON.stringify(settings), { mode: 0o600, flag: "wx" });
  await refuse("workspace_configuration", "state_digest_mismatch", { ...workspaceWitness,
    state: { ...workspaceWitness.state, configurationSha256: hash(canonicalJson(workspaceSettings(controls))) } });
  const alerts = { ...workspaceAlerts(runtimeData), cap: true };
  await writeFile(join(controls, "usage", "alerts.json"), JSON.stringify(alerts), { mode: 0o600, flag: "wx" });
  await refuse("workspace_alerts", "state_digest_mismatch", { ...workspaceWitness,
    state: { ...workspaceWitness.state, alertsSha256: hash(canonicalJson(workspaceAlerts(controls))) } });
  return refusals;
}

function workspace(label: string, base: string, port: number, entry: string) {
  const home = join(base, `${label}-home`), data = join(base, `${label}-data`), origin = `http://127.0.0.1:${port}`;
  const receipts: ReturnType<typeof startNpmFixtureProcess>["receipt"][] = [];
  let child: ReturnType<typeof startNpmFixtureProcess> | undefined;
  async function api(path: string, expected = 200, init?: RequestInit) {
    const response = await fetch(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });
    assert.equal(response.status, expected, `Runtime ${label} ${path} status`); return response;
  }
  return { home, data, origin, ports: [port, port + 1], receipts, api,
    async prepare(config: object, brand: object) {
      await mkdir(join(home, "tmp"), { recursive: true, mode: 0o700 }); await mkdir(data, { mode: 0o700 });
      await writeFile(join(data, "config.json"), JSON.stringify(config), { mode: 0o600, flag: "wx" });
      await writeFile(join(data, "brand.json"), JSON.stringify(brand), { mode: 0o600, flag: "wx" });
    },
    async start() {
      assert.equal(child, undefined);
      child = startNpmFixtureProcess(process.execPath, [entry], home, { ...verificationServerEnvironment({}, home, port),
        OMB_DATA_DIR: data, MOMO_PUBLIC_ORIGIN: origin, OMB_ENTERPRISE_DIR: join(home, "absent-extensions") });
      receipts.push(child.receipt);
      await until(async () => {
        assert.equal(child!.receipt.exitObserved, false, child!.tail(1200));
        const res = await fetch(origin + "/api/health").catch(() => undefined);
        if (!res?.ok) return;
        const value = await res.json(); assert.equal(value.pid, child!.receipt.pid); return true;
      }, `${label} packaged runtime`);
    },
    async stop() {
      if (!child) return;
      await child.finish(10_000); child.checkCapture();
      assert.ok(child.receipt.closed && child.receipt.exitObserved && !child.receipt.timedOut);
      assert.ok(child.receipt.pid && (child.receipt.code === 0 || child.receipt.signal === "SIGTERM"));
      assert.throws(() => process.kill(child!.receipt.pid!, 0), { code: "ESRCH" });
      await portClosed(port); await portClosed(port + 1); child = undefined;
    },
  };
}

export async function qualifyCoordinatedRecovery(input: { binary: string; candidate: string; tree: string; entry: string; fleetRelease: string; fleetReleaseSha256: string }) {
  assert.equal(resolve(input.candidate), input.candidate);
  const inventory = await inspectRuntimeArtifact({ directory: input.candidate, kind: "npm" });
  assert.equal(inventory.treeSha256, input.tree);
  assert.equal(inventory.files.find(file => file.path === "dist-server/index.js")?.sha256, input.entry);
  const [nativeIdentity, coordinatorSource, archiveSource, fleetRelease] = await Promise.all([
    verifyPricingFixtureBinary(input.binary, "m5"), readFile(new URL(import.meta.url)), readFile(new URL("../platform-migration/private-material.ts", import.meta.url)),
    readFleetRecoveryRelease(input.fleetRelease, input.fleetReleaseSha256),
  ]);
  const evidence = await realpath(await mkdtemp("/tmp/momo-coordinated-recovery-")); await chmod(evidence, 0o700);
  const privateRoot = join(evidence, "private"); await mkdir(privateRoot, { mode: 0o700 });
  const owner = randomUUID(); await writeFile(join(privateRoot, "owner"), owner, { mode: 0o600, flag: "wx" });
  const databases: PlatformDatabase[] = [], extraPools: ReturnType<typeof connectDatabase>[] = [], processes: NativeProcess[] = [], runtimes: ReturnType<typeof workspace>[] = [];
  const cleanupErrors: unknown[] = [], checks: string[] = [], secrets: string[] = [];
  const databaseReceipts: Array<{ id: string; owner: string; name: string; image: string; port: number }> = [];
  let gate: Awaited<ReturnType<typeof createRecoveryAdmission>> | undefined, upstream: Awaited<ReturnType<typeof fakeUpstream>> | undefined;
  let failure: unknown, result: CoordinatedResult | undefined, upstreamPort: number | undefined;
  const writeEvidence = async (name: string, value: unknown) => {
    const text = JSON.stringify(value, null, 2) + "\n";
    assert.ok(secrets.every(value => !text.includes(value)), "Synthetic private material in evidence");
    await writeFile(join(evidence, name), text, { mode: 0o600, flag: "wx" });
  };
  const localSocket = "/var/run/docker.sock";
  const dockerConfig = join(privateRoot, "docker-config"); await mkdir(dockerConfig, { mode: 0o700 });
  const dockerEnv = { PATH: process.env.PATH, HOME: privateRoot, TMPDIR: privateRoot, DOCKER_CONFIG: dockerConfig };
  const docker = (...args: string[]) => execute("docker", ["--host", `unix://${localSocket}`, ...args], { env: dockerEnv, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  async function provision() {
    const database = await createFixtureDatabase(undefined, { startupTimeoutMs: 30_000 }); databases.push(database);
    const meta = JSON.parse((await docker("inspect", "--format", "{{json .}}", database.containerId)).stdout);
    assert.equal(meta.Id, database.containerId); assert.equal(meta.Config.Labels["momo.fixture"], "platform");
    assert.match(meta.Config.Labels["momo.fixture.owner"], /^[a-f0-9-]{36}$/u);
    assert.equal(meta.Image, "sha256:57c72fd2a128e416c7fcc499958864df5301e940bca0a56f58fddf30ffc07777");
    assert.deepEqual(meta.NetworkSettings.Ports["5432/tcp"], [{ HostIp: "127.0.0.1", HostPort: new URL(database.databaseUrl).port }]);
    databaseReceipts.push({ id: meta.Id, owner: meta.Config.Labels["momo.fixture.owner"], name: meta.Name, image: meta.Image, port: Number(new URL(database.databaseUrl).port) });
    secrets.push(new URL(database.databaseUrl).password); return database;
  }
  try {
    assert.ok(!process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT && !process.env.DOCKER_CONFIG && !process.env.DOCKER_TLS_VERIFY && !process.env.DOCKER_CERT_PATH);
    assert.ok((await lstat(await realpath(localSocket))).isSocket());
    const context = (await execute("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { timeout: 8000 })).stdout.trim();
    assert.match(context, /^unix:\/\//u); assert.equal(await realpath(new URL(context).pathname), await realpath(localSocket));
    const sourceNativeHome = join(privateRoot, "native-source"), restoredNativeHome = join(privateRoot, "native-restored");
    const archives = join(privateRoot, "archives"), keyCustody = join(privateRoot, "private-key-custody");
    for (const directory of [sourceNativeHome, restoredNativeHome, archives, keyCustody]) await mkdir(directory, { mode: 0o700 });
    const privatePaths = { archivePath: join(archives, "private-material.enc"), keyPath: join(keyCustody, "archive-key") };
    const wrappingKey = randomBytes(32);
    try { await writeFile(privatePaths.keyPath, wrappingKey, { mode: 0o600, flag: "wx" }); }
    finally { wrappingKey.fill(0); }
    const fleet = await createSyntheticFleetRecovery({ root: privateRoot, release: fleetRelease, releaseDescriptorSha256: input.fleetReleaseSha256,
      workspace: { id: randomUUID(), slug: "retained-recovery", createdAt: new Date().toISOString() } });
    const binary = join(privateRoot, "gateway"); await copyFile(input.binary, binary, constants.COPYFILE_EXCL); await chmod(binary, 0o500);
    assert.deepEqual(await verifyPricingFixtureBinary(binary, "m5"), nativeIdentity);
    let credentials = { session: secret(), crypto: secret(), management: secret(), delivery: secret(), admin: secret() }; secrets.push(...Object.values(credentials));
    upstream = await fakeUpstream(); secrets.push(upstream.key);
    upstreamPort = Number(new URL(upstream.url).port);
    const sourcePath = join(sourceNativeHome, "gateway.sqlite"), restoredPath = join(restoredNativeHome, "gateway.sqlite"), sqliteArchive = join(archives, "native.sqlite");
    const sourceNative = await launchNativeRecovery(binary, sourceNativeHome, sourcePath, credentials, processes);
    const admin = await seedNativeAdmin(`http://127.0.0.1:${sourceNative.relayPort}`, credentials.admin, upstream);
    const source = await provision();
    const port = await freePortBlock([0, 1, 2, 3]);
    const sourceRuntime = workspace("source", privateRoot, port, join(input.candidate, "dist-server/index.js"));
    const targetRuntime = workspace("restored", privateRoot, port + 2, join(input.candidate, "dist-server/index.js")); runtimes.push(sourceRuntime, targetRuntime);
    gate = await createRecoveryAdmission(); gate.bindGateway(`http://127.0.0.1:${sourceNative.relayPort}`); gate.bindRuntime(sourceRuntime.origin); gate.openSource();
    const mailbox = createMailbox(), authConfig = createTestConfig("http://127.0.0.1:1"); secrets.push(authConfig.authSecret);
    const auth = createAuth(source.pool, authConfig, mailbox.sendMail);
    const authCall = (path: string, body: object) => gate!.platform(() => auth.handler(new Request(authConfig.origin + "/api/auth" + path, json(body))));
    async function login(email: string) {
      assert.equal((await authCall("/email-otp/send-verification-otp", { email, type: "sign-in" })).status, 200);
      const otp = mailbox.messages.findLast(message => message.to === email)!.text.match(/\b\d{8}\b/u)![0]; secrets.push(otp);
      const response = await authCall("/sign-in/email-otp", { email, otp }); assert.equal(response.status, 200);
      const cookie = response.headers.getSetCookie().find(value => value.startsWith("better-auth.session_token="))?.split(";")[0];
      assert.ok(cookie); secrets.push(cookie, cookie.slice("better-auth.session_token=".length));
      return { userId: (await response.json()).user.id as string, cookie };
    }
    const { userId, cookie: loginCookie } = await login("coordinated-owner@example.test");
    const organization = await gate.platform(() => createOrganization(source.pool, userId, "Coordinated restore fixture"));
    const workspaceRecord = await gate.platform(() => createWorkspace(source.pool, userId, { organizationId: organization.id, name: "Restore directory", slug: "restore-fixture" }));
    const installation = await gate.platform(() => registerInstallation(source.pool, userId, { clientInstanceId: randomUUID(), name: "Restore fixture installation", platform: "linux", appVersion: "0.1.174" })); secrets.push(installation.credential);
    const memberEmail = "coordinated-member@example.test", member = await login(memberEmail);
    await gate.platform(() => createInvitation(source.pool, userId, organization.id, { email: memberEmail, role: "member" }, authConfig.origin, mailbox.sendMail));
    const invitation = mailbox.messages.findLast(message => message.to === memberEmail)!.text.match(/https?:\/\/\S+/u)![0];
    const token = new URL(invitation).searchParams.get("token"); assert.ok(token); secrets.push(token);
    await gate.platform(() => acceptInvitation(source.pool, member.userId, memberEmail, token));
    assert.ok((await gate.platform(() => listMembers(source.pool, member.userId, organization.id))).some(row => row.userId === member.userId));
    const laterDevice = await gate.platform(() => registerInstallation(source.pool, userId, { clientInstanceId: randomUUID(), name: "Post-backup revocation fixture installation", platform: "linux" }));
    secrets.push(laterDevice.credential);
    assert.equal((await gate.platform(() => readInstallation(source.pool, laterDevice.credential))).installation.id, laterDevice.installation.id);
    const version = (await source.pool.query<{ authorization_version: number }>("SELECT authorization_version FROM momo_memberships WHERE organization_id=$1 AND user_id=$2",
      [organization.id, member.userId])).rows[0]!.authorization_version;
    const revocationSubjects: FixtureRevocationSubject[] = [
      { kind: "organization_member_removed", actorId: userId, organizationId: organization.id, userId: member.userId, authorizationVersion: version },
      { kind: "installation_revoked", actorId: userId, installationId: laterDevice.installation.id },
    ];
    await assertActiveFixtureRevocations(source.pool, revocationSubjects);
    const account = await organizationAccount(source.pool, userId, organization.id); assert.ok(account);
    const gatewayFor = (origin: string, serviceCredential: string) => createNewApiGateway({ origin, serviceCredential });
    const sourceGateway = gatewayFor(sourceNative.managementOrigin, credentials.management), billing = createBillingOperations(source.pool, sourceGateway);
    assert.equal((await gate.platform(() => billing.activate(userId, account.id))).status, "succeeded");
    const activeAccount = await accountFor(source.pool, userId, account.id), walletId = Number(activeAccount.wallet_id);
    assert.ok(Number.isSafeInteger(walletId) && walletId > 0);
    await admin("/api/user/manage", "POST", { id: walletId, action: "add_quota", mode: "override", value: 1_000_000 });
    const operationId = randomUUID();
    const key = await gate.platform(() => billing.submitKey(userId, account.id, { operationId, name: "Coordinated runtime key", models: [model], expiresAt: new Date(Date.now() + 3_600_000).toISOString(), quota: "100000" }));
    assert.equal(key.status, "succeeded");
    let { secret: modelKey } = await gate.platform(() => billing.deliver(userId, account.id, operationId)); secrets.push(modelKey);
    await gate.platform(() => billing.acknowledge(userId, account.id, operationId));
    const nativeKeyId = Number((await source.pool.query("SELECT gateway_key_id FROM momo_gateway_operations WHERE id=$1", [operationId])).rows[0].gateway_key_id);
    assert.ok(Number.isSafeInteger(nativeKeyId) && nativeKeyId > 0);
    const runtimePreferences = { language: "en", features: { smartSetupChoices: false, autoRecall: false, llmThreadTitles: false, roomMemoryCapture: false },
      budgets: { monthlyUsd: workspaceBudgetUsd, warnAtPercent: workspaceWarningPercent }, billing: { currency: "USD", prices: { default: { inputPerMillion: 2, outputPerMillion: 6 } } } };
    let runtimeConnections: object | undefined = { fixture: { driver: "openai-compat", displayName: "Restorable native wallet", config: { url: gate.origin + "/model/v1", key: modelKey, model, tools: false } } };
    const brand = { name: "MoMo coordinated restore", accent: "#9366cc" };
    await sourceRuntime.prepare({ ...runtimePreferences, instances: runtimeConnections }, brand); await sourceRuntime.start();
    const request = async (path: string, expected = 200, init?: RequestInit) => {
      const response = await fetch(gate!.origin + "/runtime" + path, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });
      assert.equal(response.status, expected, `Coordinator runtime ${path} status`); return response;
    };
    const { bot } = await (await request("/api/bots", 201, json({ name: "Coordinated restore chat" }))).json();
    await request(`/api/bots/${bot.id}`, 200, json({ modelSelection: { instanceId: "fixture", model }, helperModel: false }, "PATCH"));
    await request(`/api/bots/${bot.id}/tasks/${bot.threadId}`, 200, json({ title: "Restore transcript" }, "PATCH"));
    const historyPath = `/api/threads/${bot.threadId}/messages?limit=40`, outgoing = `/api/bots/${bot.id}/messages`;
    const send = async (phase: "source" | "restored", count: number) => {
      await request(outgoing, 202, json({ text: `coordinated recovery ${phase}` }));
      return until(async () => {
        const usage = await (await request("/api/usage")).json(), history = await (await request(historyPath)).json();
        const state = readNativeRecoveryState(phase === "source" ? sourcePath : restoredPath, walletId, nativeKeyId);
        if (usage.total.turns !== count || state.items.length !== count || state.wallet.requests !== count || history.messages.filter((row: { role: string; text: string }) => row.role === "bot" && row.text === markers.reply).length !== count) return;
        assert.equal(gate!.calls.length, count); assert.ok(gate!.calls.every(call => call.completed && call.status === 200));
        return { usage, history: history.messages, native: state };
      }, `${phase} model debit and runtime ledger`);
    };
    const original = await send("source", 1);
    assert.deepEqual(original.native.items.map((row: { requestId: string; keyId: number }) => [row.requestId, row.keyId]), [[gate.calls[0].requestId, nativeKeyId]]);
    assert.equal(original.native.wallet.used, 32); assert.equal(upstream.attempts, 1);
    const priorUsage = await billingUsage(await accountFor(source.pool, userId, account.id), { limit: 100 }, sourceGateway);
    assert.equal(priorUsage.status, "ready"); assert.equal(priorUsage.items[0]?.requestId, gate.calls[0].requestId);
    const oldCsv = await (await request("/api/usage.csv")).text();
    assert.equal(original.usage.budget?.warn, true); assert.equal(original.usage.budget?.exceeded, false);
    checks.push("real platform activation and acknowledged key delivery feed one real native model debit and one packaged runtime turn");
    const cutover = await gate.freeze(), setId = randomUUID(); gate.assertClosed();
    const fleetScope = { backupSetId: setId, quiescenceOperationId: cutover.operationId, cutoverWatermark: cutover.cutoverWatermark };
    const revocationCheckpoint = { backupSetId: setId, authorityId: randomUUID(), epoch: randomUUID(), afterWatermark: "0" };
    await assert.rejects(gate.platform(() => createWorkspace(source.pool, userId, { organizationId: organization.id, name: "Must refuse", slug: "must-refuse" })), /admission is closed/u);
    assert.equal((await request(outgoing, 503, json({ text: "must not enter" }))).status, 503);
    await drainRecoveryDatabase(source.pool);
    const originalDirectory = { workspaces: await listWorkspaces(source.pool, userId, organization.id), installations: await listInstallations(source.pool, userId) };
    const sourcePgContents = await recoveryDatabaseContents(source.pool);
    noPaymentConfigured(sourcePath); await ownsDatabase(sourceNative.pid, sourcePath);
    let password = secret(); secrets.push(password);
    const exported = await (await sourceRuntime.api("/api/workspace-backup/export", 200, json({ password }))).json();
    const archiveBytes = Buffer.from(await (await sourceRuntime.api(`/api/workspace-backup/download/${exported.id}`)).arrayBuffer());
    assert.equal(archiveBytes.length, exported.bytes);
    const runtimeArchive = join(archives, "runtime.backup"), runtimeArchiveSha256 = hash(archiveBytes);
    await writeFile(runtimeArchive, archiveBytes, { mode: 0o600, flag: "wx" }); archiveBytes.fill(0);
    assert.deepEqual((await (await sourceRuntime.api("/api/usage")).json()).total, original.usage.total);
    assert.equal(await (await sourceRuntime.api("/api/usage.csv")).text(), oldCsv);
    await sourceRuntime.stop();
    const sourceWorkspaceState = await observeWorkspaceState(sourceRuntime.data);
    assert.equal((await sourceNative.stop()).forced, false);
    const sourceNativeSchema = observeNativeSchema(sourcePath);
    assert.deepEqual(readNativeRecoveryState(sourcePath, walletId, nativeKeyId), original.native);
    assert.deepEqual(await recoveryDatabaseContents(source.pool), sourcePgContents); gate.assertClosed();
    const snapshot = await source.pool.connect();
    let snapshotId: string, pgBytes: Buffer, sourceMigrationFiles: string, sourceMigrations: Awaited<ReturnType<typeof platformMigrations>>;
    try {
      await snapshot.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      snapshotId = (await snapshot.query("SELECT pg_export_snapshot() AS snapshot")).rows[0].snapshot;
      assert.deepEqual(await recoveryDatabaseContents(snapshot), sourcePgContents);
      sourceMigrations = await platformMigrations(snapshot);
      sourceMigrationFiles = await platformMigrationSources(sourceMigrations);
      const dump = await execute("docker", ["--host", `unix://${localSocket}`, "exec", source.containerId, "pg_dump", "--username=momo_fixture", "--dbname=momo_fixture", "--format=custom", "--no-owner", "--no-privileges", `--snapshot=${snapshotId}`], { env: dockerEnv, timeout: 30_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" });
      assert.equal(dump.stderr.length, 0); pgBytes = dump.stdout; assert.equal(pgBytes.subarray(0, 5).toString(), "PGDMP");
      await snapshot.query("COMMIT");
    } catch (error) { await snapshot.query("ROLLBACK"); throw error; } finally { snapshot.release(); }
    const pgArchive = join(archives, "platform.dump"); await writeFile(pgArchive, pgBytes, { mode: 0o600, flag: "wx" });
    const sqlite = new DatabaseSync(sourcePath, { readOnly: true });
    try { sqlite.exec("BEGIN"); await backup(sqlite, sqliteArchive); } finally { sqlite.close(); }
    const saved = new DatabaseSync(sqliteArchive);
    try { assert.equal(saved.prepare("PRAGMA journal_mode=DELETE").get()!.journal_mode, "delete"); assert.deepEqual(saved.prepare("PRAGMA integrity_check").all().map(row => row.integrity_check), ["ok"]); } finally { saved.close(); }
    await chmod(sqliteArchive, 0o600);
    assert.deepEqual(readNativeRecoveryState(sqliteArchive, walletId, nativeKeyId), original.native);
    const sqliteHash = hash(await readFile(sqliteArchive));
    const privateScope: PrivateMaterialScope = {
      backupSetId: setId, quiescenceOperationId: cutover.operationId, cutoverWatermark: cutover.cutoverWatermark, writerState: "stopped",
      binding: { sourceSha256: hash(JSON.stringify([hash(coordinatorSource), hash(archiveSource)])),
        artifactSha256: hash(JSON.stringify([nativeIdentity.binarySha256, input.tree, input.entry])), schemaSha256: privateSchemaSha256 },
      keyReference: randomUUID(), requiredItems: privateItems,
    };
    assert.ok(runtimeConnections); gate.assertClosed();
    const privateValues = {
      "native.session": credentials.session, "native.crypto": credentials.crypto, "native.management": credentials.management,
      "native.delivery": credentials.delivery, "fixture.native-admin": credentials.admin, "platform.auth": authConfig.authSecret,
      "runtime.connections": JSON.stringify(runtimeConnections), "runtime.archive-password": password,
    } satisfies Record<typeof privateItems[number], string>;
    const fleetComponent = await fleet.capture(fleetScope);
    gate.assertClosed();
    const material = new Map(privateItems.map(name => [name, Buffer.from(privateValues[name])]));
    let privateComponent: ReturnType<typeof sealPrivateMaterial>;
    try { privateComponent = sealPrivateMaterial({ ...privatePaths, scope: privateScope, items: material }); }
    finally {
      for (const value of material.values()) value.fill(0);
      material.clear();
      for (const name of privateItems) privateValues[name] = "";
    }
    credentials = { session: "", crypto: "", management: "", delivery: "", admin: "" };
    authConfig.authSecret = ""; runtimeConnections = undefined; modelKey = ""; password = "";
    const backups = { platform: { snapshotId, ...receiptDigest(pgBytes), contents: sourcePgContents }, native: { sha256: sqliteHash, bytes: (await lstat(sqliteArchive)).size }, runtime: { sha256: runtimeArchiveSha256, bytes: exported.bytes, csvSha256: hash(oldCsv) }, fleet: fleetComponent, privateMaterial: privateComponent };
    const sourceWitnesses: BackupComponentWitness[] = [
      { name: "platform_database", archive: receiptDigest(pgBytes), binding: { migrationReceiptsSha256: sourceMigrations.sha256 }, state: {} },
      { name: "native_database", archive: { ...backups.native }, binding: { artifactSha256: nativeIdentity.binarySha256, schemaSha256: sourceNativeSchema }, state: { financialAuthority: "new-api" } },
      { name: "runtime_state", archive: { bytes: exported.bytes, sha256: runtimeArchiveSha256 }, binding: { artifactSha256: inventory.treeSha256 }, state: sourceWorkspaceState },
      { name: "fleet_state", archive: fleetComponent.archive, binding: {}, state: fleetComponent.state },
      { name: "private_material", archive: privateComponent.archive, binding: privateComponent.binding, state: privateComponent.state },
    ];
    gate.assertClosed();
    await changeMember(source.pool, userId, organization.id, member.userId, null);
    await revokeInstallation(source.pool, userId, laterDevice.installation.id);
    await assert.rejects(listMembers(source.pool, member.userId, organization.id), { status: 404, code: "organization_not_found" });
    await assert.rejects(readInstallation(source.pool, laterDevice.credential), { status: 401, code: "invalid_installation_credential" });
    await drainRecoveryDatabase(source.pool);
    const revocationEvents = await observeFixtureRevocations(source.pool, revocationSubjects, revocationCheckpoint.afterWatermark);
    const revocationScope = { ...revocationCheckpoint, archiveSha256: backups.platform.sha256, throughWatermark: revocationEvents.at(-1)!.watermark };
    const { publicKey, encode } = createFixtureRevocationSigner();
    const revocationTrust = { ...revocationScope, publicKey };
    const document: FixtureRevocationJournal = { kind: "momo-fixture-revocations", version: 1, ...revocationScope, events: revocationEvents };
    const valid = encode(document), stale = encode({ ...document, throughWatermark: revocationEvents[0]!.watermark, events: revocationEvents.slice(0, 1) });
    const journal = join(keyCustody, "fixture-revocations.json"), signature = join(keyCustody, "fixture-revocations.sig");
    await writeFile(journal, valid.payload, { mode: 0o600, flag: "wx" });
    await writeFile(signature, valid.signature, { mode: 0o600, flag: "wx" });
    assert.equal(hash(await readFile(pgArchive)), backups.platform.sha256);
    checks.push("two normal platform revocations after archive capture produced a signed fixture journal outside the backup set");
    await source.close(); await portClosed(Number(new URL(source.databaseUrl).port));
    await rm(sourceNativeHome, { recursive: true }); await rm(sourceRuntime.home, { recursive: true }); await rm(sourceRuntime.data, { recursive: true });
    await rm(fleet.source, { recursive: true });
    for (const path of [sourceNativeHome, sourceRuntime.home, sourceRuntime.data, fleet.source]) await assert.rejects(lstat(path), { code: "ENOENT" });
    checks.push("one coordinator closed admission and drained; all five archives share the cutover; source writers stopped and source resources were removed before restoration");
    await writeEvidence("cutover.json", { setId, cutover, backups, sourceWitnesses, revocationCheckpoint, platformMigrationCount: sourceMigrations.rows.length, platformMigrationSourcesSha256: sourceMigrationFiles, identities: { userId, organizationId: organization.id, workspaceId: workspaceRecord.id, installationId: installation.installation.id, accountId: account.id, walletId, keyId: key.keyId, nativeKeyId, botId: bot.id, threadId: bot.threadId, requestId: gate.calls[0].requestId }, sourceWritersStopped: true, sourceResourcesRemoved: true, platformWorkersStarted: false });
    gate.assertClosed();
    const parkedFleetArchive = fleet.archivePath + ".parked";
    await rename(fleet.archivePath, parkedFleetArchive);
    try {
      await assert.rejects(fleet.restore(fleetScope, fleetComponent), { code: "ENOENT" });
      const changed = await readFile(parkedFleetArchive); changed[changed.length - 1]! ^= 1;
      await writeFile(fleet.archivePath, changed, { mode: 0o600, flag: "wx" });
      await assert.rejects(fleet.restore(fleetScope, fleetComponent), /Fleet archive does not match its receipt/u);
    } finally { await rename(parkedFleetArchive, fleet.archivePath); }
    await assert.rejects(fleet.restore({ ...fleetScope, quiescenceOperationId: randomUUID() }, fleetComponent), /does not match the coordinated cutover/u);
    await assert.rejects(lstat(fleet.destination), { code: "ENOENT" }); gate.assertClosed();
    const restoredFleet = await fleet.restore(fleetScope, fleetComponent);
    assert.deepEqual(restoredFleet.state, fleetComponent.state);
    assert.equal(restoredFleet.history, "successful_leaf"); gate.assertClosed();
    checks.push("a fresh private Fleet directory preserves the synthetic retained bytes, reservation, fixed-release descriptor and closed journal history; invalid archives leave admission closed");
    const privateInput = { ...privatePaths, scope: privateScope, expectedArchive: privateComponent.archive };
    assert.throws(() => restorePrivateMaterial({ ...privateInput, archivePath: join(archives, "omitted.enc") }), { code: "archive_unavailable" });
    assert.throws(() => restorePrivateMaterial({ ...privateInput, scope: { ...privateScope, backupSetId: randomUUID() } }), { code: "archive_authentication_failed" });
    assert.throws(() => restorePrivateMaterial({ ...privateInput, scope: { ...privateScope, cutoverWatermark: String(cutover.calls + 1) } }), { code: "archive_authentication_failed" });
    const tamperedPath = join(archives, "tampered.enc"), tampered = await readFile(privatePaths.archivePath);
    tampered[tampered.length - 1]! ^= 1;
    await writeFile(tamperedPath, tampered, { mode: 0o600, flag: "wx" });
    assert.throws(() => restorePrivateMaterial({ ...privateInput, archivePath: tamperedPath }), { code: "archive_mismatch" });
    assert.throws(() => restorePrivateMaterial({ ...privateInput, archivePath: tamperedPath, expectedArchive: { bytes: tampered.length, sha256: hash(tampered) } }), { code: "archive_authentication_failed" });
    gate.assertClosed();
    const recovered = restorePrivateMaterial(privateInput);
    assert.deepEqual(recovered.component, privateComponent);
    const recoveredText = (name: typeof privateItems[number]) => {
      const value = recovered.items.get(name);
      assert.ok(value, "Required private material is missing");
      try { return value.toString("utf8"); } finally { value.fill(0); recovered.items.delete(name); }
    };
    const restoredCredentials = { session: recoveredText("native.session"), crypto: recoveredText("native.crypto"),
      management: recoveredText("native.management"), delivery: recoveredText("native.delivery"), admin: recoveredText("fixture.native-admin") };
    const restoredAuthSecret = recoveredText("platform.auth"), restoredConnections = JSON.parse(recoveredText("runtime.connections"));
    const restoredPassword = recoveredText("runtime.archive-password");
    assert.equal(recovered.items.size, 0);
    assert.equal(restoredConnections?.fixture?.config?.url === gate.origin + "/model/v1" && restoredConnections.fixture.config.model === model, true, "Recovered model connection did not match the owned fixture");
    const destination = await provision(); assert.notEqual(destination.containerId, source.containerId);
    await destination.pool.query("CREATE DATABASE momo_restore");
    const restoredUrl = new URL(destination.databaseUrl); restoredUrl.pathname = "/momo_restore";
    const pool = connectDatabase(restoredUrl.href); extraPools.push(pool);
    const restoredTableCount = async () => (await pool.query("SELECT count(*) AS count FROM pg_tables WHERE schemaname='public'")).rows[0].count;
    assert.equal(await restoredTableCount(), "0");
    let pgRestoreDispatches = 0;
    const recoveryAdmission = gate;
    const restorePlatformArchive = async (archivePath: string): Promise<PgArchiveReceipt> => {
      recoveryAdmission.assertClosed();
      const bytes = await readFile(archivePath);
      assert.equal(bytes.length, backups.platform.bytes, "PostgreSQL archive length does not match its receipt");
      const sha256 = hash(bytes);
      assert.equal(sha256, backups.platform.sha256, "PostgreSQL archive does not match its receipt");
      recoveryAdmission.assertClosed();
      pgRestoreDispatches++;
      const restore = docker("exec", "--interactive", destination.containerId, "pg_restore", "--username=momo_fixture", "--dbname=momo_restore", "--no-owner", "--no-privileges", "--exit-on-error");
      const outcomes = await Promise.allSettled([restore, pipeline([bytes], restore.child.stdin!)]);
      for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
      return { bytes: bytes.length, sha256 };
    };
    const damagedPgArchive = join(archives, "platform-damaged.dump"), damagedPgBytes = await readFile(pgArchive);
    assert.equal(damagedPgBytes.length, backups.platform.bytes);
    damagedPgBytes[damagedPgBytes.length - 1]! ^= 1;
    const damagedPgSha256 = hash(damagedPgBytes);
    assert.notEqual(damagedPgSha256, backups.platform.sha256);
    await writeFile(damagedPgArchive, damagedPgBytes, { mode: 0o600, flag: "wx" });
    const damagedRestore = await Promise.allSettled([restorePlatformArchive(damagedPgArchive)]);
    const deniedPgRestoreDispatches = pgRestoreDispatches;
    assert.equal(deniedPgRestoreDispatches, 0, "A same-length damaged PostgreSQL archive dispatched pg_restore");
    const damagedResult = damagedRestore[0];
    assert.equal(damagedResult.status, "rejected");
    assert.match(String(damagedResult.reason), /PostgreSQL archive does not match its receipt/u);
    const damagedTableCount = Number(await restoredTableCount());
    assert.equal(damagedTableCount, 0); gate.assertClosed();
    await assert.rejects(gate.platform(async () => assert.fail("Damaged PostgreSQL archive opened platform admission")), /admission is closed/u);
    const deniedUserStatus = (await request(outgoing, 503, json({ text: "damaged PostgreSQL archive" }))).status;
    const deniedModelStatus = (await fetch(gate.origin + "/model/v1/chat/completions", json({ model }))).status;
    assert.equal(deniedModelStatus, 503); assert.equal(upstream.attempts, 1);
    const verifiedPgArchive = await restorePlatformArchive(pgArchive);
    assert.equal(pgRestoreDispatches, 1); gate.assertClosed();
    const pgArchiveIntegrity: PgArchiveIntegrity = {
      damaged: { bytes: damagedPgBytes.length, sha256: damagedPgSha256, restoreDispatches: deniedPgRestoreDispatches,
        destinationTableCount: damagedTableCount, userStatus: deniedUserStatus, modelStatus: deniedModelStatus, platformAdmission: "denied" },
      original: { ...verifiedPgArchive, restoreDispatches: pgRestoreDispatches - deniedPgRestoreDispatches },
    };
    checks.push("a same-length damaged PostgreSQL archive was refused before pg_restore dispatch; user and model admission stayed closed before the original archive was restored");
    assert.deepEqual(await recoveryDatabaseContents(pool), sourcePgContents); await migrate(pool); assert.deepEqual(await recoveryDatabaseContents(pool), sourcePgContents);
    const restoredMigrations = await platformMigrations(pool);
    assert.equal(restoredMigrations.rows.length, sourceMigrations.rows.length);
    const restoredMigrationFiles = await platformMigrationSources(restoredMigrations);
    const restoredAuth = createAuth(pool, { ...authConfig, authSecret: restoredAuthSecret }, mailbox.sendMail);
    const restoredSession = await restoredAuth.api.getSession({ headers: new Headers({ cookie: loginCookie }), query: { disableRefresh: true } });
    assert.equal(restoredSession?.user.id, userId);
    const wrongAuth = createAuth(pool, { ...authConfig, authSecret: secret() }, mailbox.sendMail);
    assert.equal(await wrongAuth.api.getSession({ headers: new Headers({ cookie: loginCookie }), query: { disableRefresh: true } }), null);
    await assert.rejects(lstat(restoredPath), { code: "ENOENT" }); await copyFile(sqliteArchive, restoredPath, constants.COPYFILE_EXCL); await chmod(restoredPath, 0o600);
    const nativeArchiveObservation = receiptDigest(await readFile(restoredPath));
    assert.equal(nativeArchiveObservation.sha256, sqliteHash); assert.deepEqual(readNativeRecoveryState(restoredPath, walletId, nativeKeyId), original.native);
    const restoredNativeIdentity = await verifyPricingFixtureBinary(binary, "m5");
    const restoredNative = await launchNativeRecovery(binary, restoredNativeHome, restoredPath, restoredCredentials, processes);
    assert.notEqual(restoredNative.pid, sourceNative.pid); await ownsDatabase(restoredNative.pid, restoredPath); noPaymentConfigured(restoredPath);
    gate.bindGateway(`http://127.0.0.1:${restoredNative.relayPort}`); gate.bindRuntime(targetRuntime.origin);
    await targetRuntime.prepare({ ...runtimePreferences, instances: restoredConnections }, { name: "Fresh destination", accent: "#336699" }); await targetRuntime.start();
    assert.equal((await (await targetRuntime.api("/api/usage")).json()).total.turns, 0);
    const savedRuntime = await readFile(runtimeArchive), runtimeArchiveObservation = receiptDigest(savedRuntime);
    assert.equal(runtimeArchiveObservation.bytes, backups.runtime.bytes); assert.equal(runtimeArchiveObservation.sha256, backups.runtime.sha256);
    const uploaded = await (await targetRuntime.api("/api/workspace-backup/upload", 200, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: savedRuntime })).json();
    const preview = await (await targetRuntime.api("/api/workspace-backup/preview", 200, json({ id: uploaded.id, password: restoredPassword }))).json();
    const stagedData = join(targetRuntime.data, ".backups", preview.id, "staged/data");
    assert.ok(!Object.hasOwn(workspaceJson(stagedData, "config.json"), "instances"));
    const stagedWorkspaceState = await observeWorkspaceState(stagedData);
    const planned = await (await targetRuntime.api("/api/workspace-backup/restore", 200, json({ id: preview.id, confirmation: "REPLACE" }))).json(); assert.equal(planned.restartRequired, true);
    await targetRuntime.api("/api/bots", 503, json({ name: "Blocked during replacement" })); await targetRuntime.stop(); await targetRuntime.start();
    const restoredUsage = await (await targetRuntime.api("/api/usage")).json(); assert.deepEqual(restoredUsage.total, original.usage.total); assert.deepEqual(restoredUsage.budget, original.usage.budget);
    assert.equal(await (await targetRuntime.api("/api/usage.csv")).text(), oldCsv);
    const restoredHistory = (await (await targetRuntime.api(historyPath)).json()).messages;
    for (const row of original.history.filter((row: { role: string }) => ["user", "bot"].includes(row.role))) assert.equal(restoredHistory.find((item: { id: string }) => item.id === row.id)?.text, row.text);
    assert.equal((await (await targetRuntime.api("/api/brand")).json()).brand.name, brand.name);
    assert.equal((await (await targetRuntime.api("/api/workspace-backup/status")).json()).lastRestoreId, preview.id);
    assert.deepEqual({ workspaces: await listWorkspaces(pool, userId, organization.id), installations: await listInstallations(pool, userId) }, originalDirectory);
    const restoredGateway = gatewayFor(restoredNative.managementOrigin, restoredCredentials.management), restoredAccount = await accountFor(pool, userId, account.id);
    assert.equal(restoredAccount.wallet_id, String(walletId));
    assert.deepEqual(await billingUsage(restoredAccount, { limit: 100 }, restoredGateway), priorUsage);
    assert.equal((await billingAccountState(restoredAccount, restoredGateway)).quota?.used, String(original.native.wallet.used));
    const restored = readNativeRecoveryState(restoredPath, walletId, nativeKeyId); assert.deepEqual(restored, original.native);
    assert.equal(upstream.attempts, 1); gate.assertClosed();
    const restoredWorkspaceState = await observeWorkspaceState(targetRuntime.data);
    const restoredInventory = await inspectRuntimeArtifact({ directory: input.candidate, kind: "npm" });
    const restoredFleetArchive = receiptDigest(await readFile(fleet.archivePath));
    const restoredWitnesses: BackupComponentWitness[] = [
      { name: "platform_database", archive: verifiedPgArchive, binding: { migrationReceiptsSha256: restoredMigrations.sha256 }, state: {} },
      { name: "native_database", archive: nativeArchiveObservation, binding: { artifactSha256: restoredNativeIdentity.binarySha256, schemaSha256: observeNativeSchema(restoredPath) }, state: { financialAuthority: "new-api" } },
      { name: "runtime_state", archive: runtimeArchiveObservation, binding: { artifactSha256: restoredInventory.treeSha256 }, state: restoredWorkspaceState },
      { name: "fleet_state", archive: restoredFleetArchive, binding: {}, state: restoredFleet.state },
      { name: "private_material", archive: recovered.component.archive, binding: recovered.component.binding, state: recovered.component.state },
    ];
    assert.deepEqual(stagedWorkspaceState, restoredWorkspaceState);
    const refusals = await verifyWitnessRefusals({ gate, sourceWitnesses, restoredWitnesses,
      archivePath: runtimeArchive, runtimeData: targetRuntime.data, platform: pool, outgoing, request, upstreamAttempts: () => upstream!.attempts });
    const validation = validateBackupComponentWitnesses(sourceWitnesses, restoredWitnesses);
    assert.equal(validation.status, "witnesses_match", `Recovery witnesses disagree: ${validation.reasonCodes.join(", ")}`); gate.assertClosed();
    const backupWitnesses: BackupWitnessEvidence = { source: sourceWitnesses, restored: restoredWitnesses, validation, refusals,
      platformMigrationCount: sourceMigrations.rows.length, platformMigrationSources: { sourceSha256: sourceMigrationFiles, restoredSha256: restoredMigrationFiles } };
    await writeEvidence("backup-witnesses.json", { backupSetId: setId, quiescenceOperationId: cutover.operationId,
      cutoverWatermark: cutover.cutoverWatermark, ...backupWitnesses });
    checks.push("offline backup-set comparison matched five observed source and restored components after four mismatch controls; production authority checks remain open");
    await request(outgoing, 503, json({ text: "still closed after restore" }));
    assert.equal((await fetch(gate.origin + "/model/v1/chat/completions", json({ model }))).status, 503);
    checks.push("fresh PostgreSQL/SQLite/runtime restore preserves account-wallet-key mappings, original request debit, chat IDs, usage CSV, budget and brand before admission opens");
    checks.push("the separate archive provided platform authentication, native startup keys, the runtime model connection and workspace archive password; negative archive controls left admission closed");
    assert.equal(verifiedPgArchive.sha256, revocationTrust.archiveSha256);
    await assertActiveFixtureRevocations(pool, revocationSubjects);
    const memberSession = await restoredAuth.api.getSession({ headers: new Headers({ cookie: member.cookie }), query: { disableRefresh: true } });
    assert.equal(memberSession?.user.id, member.userId);
    const replay = async ({ payload, signature: signed }: typeof valid) => {
      gate!.assertClosed();
      const plan = validateFixtureRevocations(payload, signed, revocationTrust);
      if (plan.status !== "ready_for_fixture_replay") throw new Error(`Revocation reconciliation refused: ${plan.reason}`);
      assert.equal(plan.admission, "closed");
      const receipt = await replayFixtureRevocations(pool, plan.events);
      gate!.assertClosed();
      return receipt;
    };
    await assert.rejects(gate.openRestored(sourceWitnesses, restoredWitnesses, () => replay(stale)), { message: "Revocation reconciliation refused: checkpoint_mismatch" });
    gate.assertClosed();
    await assert.rejects(gate.platform(async () => assert.fail("Stale revocations opened platform admission")), /admission is closed/u);
    const userStatus = (await request(outgoing, 503, json({ text: "stale revocation checkpoint" }))).status;
    const modelStatus = (await fetch(gate.origin + "/model/v1/chat/completions", json({ model }))).status;
    assert.equal(modelStatus, 503); assert.equal(upstream.attempts, 1);
    assert.deepEqual(await recoveryDatabaseContents(pool), sourcePgContents);
    const persisted = { payload: await readFile(journal), signature: await readFile(signature) };
    const opened = await gate.openRestored(sourceWitnesses, restoredWitnesses, async () => {
      const first = await replay(persisted);
      assert.deepEqual(first, { applied: 2, alreadyApplied: 0 });
      const reconciledDatabase = await recoveryDatabaseContents(pool);
      const repeat = await replay(persisted);
      assert.deepEqual(repeat, { applied: 0, alreadyApplied: 2 });
      assert.deepEqual(await recoveryDatabaseContents(pool), reconciledDatabase);
      return { first, repeat };
    });
    assert.deepEqual(opened.validation, backupWitnesses.validation);
    const platformStatus = (action: () => Promise<unknown>) => gate!.platform(async () => {
      try { await action(); return 200; }
      catch (error) { if (error instanceof PlatformError) return error.status; throw error; }
    });
    const restoredAccess = {
      member: await platformStatus(() => listMembers(pool, memberSession.user.id, organization.id)),
      installation: await platformStatus(() => readInstallation(pool, laterDevice.credential)),
      owner: await platformStatus(async () => assert.deepEqual((await listMembers(pool, restoredSession.user.id, organization.id)).map(row => row.userId), [userId])),
      unaffectedInstallation: await platformStatus(async () => assert.equal((await readInstallation(pool, installation.credential)).installation.id, installation.installation.id)),
    };
    assert.deepEqual(restoredAccess, { member: 404, installation: 401, owner: 200, unaffectedInstallation: 200 });
    assert.deepEqual(readNativeRecoveryState(restoredPath, walletId, nativeKeyId), restored);
    const revocationReplay: RevocationReplayEvidence = {
      authority: { ...revocationScope, kind: "signed_fixture_source", publicKeySha256: hash(publicKey.export({ type: "spki", format: "der" })),
        payloadSha256: hash(persisted.payload), signatureSha256: hash(persisted.signature) },
      stale: { reason: "checkpoint_mismatch", admission: "closed", userStatus, modelStatus, platformAdmission: "denied", databaseUnchanged: true },
      ...opened.reconciliation, repeatDatabaseUnchanged: true, restoredAccess,
    };
    await writeEvidence("revocation-replay.json", revocationReplay);
    checks.push("a stale signed journal left all fixture admission closed; the current journal reconciled two revocations before opening, replay changed nothing, and only unaffected subjects kept access");
    const continued = await send("restored", 2); await gate.freeze();
    assert.equal(continued.native.wallet.used, 64); assert.equal(continued.native.items.length, 2); assert.deepEqual(continued.native.items[0], restored.items[0]);
    assert.notEqual(continued.native.items[1].requestId, restored.items[0].requestId);
    assert.equal(continued.native.items[1].requestId, gate.calls[1].requestId); assert.equal(upstream.attempts, 2);
    const continuedUsage = await billingUsage(await accountFor(pool, userId, account.id), { limit: 100 }, restoredGateway);
    assert.equal(continuedUsage.items.length, 2); assert.equal(new Set(continuedUsage.items.map(row => row.requestId)).size, 2);
    noPaymentConfigured(restoredPath);
    assert.equal(hash(await readFile(sqliteArchive)), sqliteHash);
    assert.equal(hash(await readFile(fleet.archivePath)), fleetComponent.archive.sha256);
    assert.deepEqual(gate.errors, []);
    await targetRuntime.stop(); assert.equal((await restoredNative.stop()).forced, false);
    await upstream.close(); upstream = undefined; await portClosed(upstreamPort);
    checks.push("one post-restore runtime call adds one new native debit without re-debiting the original request");
    result = { status: "passed", setId, cutover, checks, nativeIdentity, runtime: { tree: input.tree, entry: input.entry }, before: original.native, restored, after: continued.native,
      restoredComponents, privateMaterialReconciled: true, privateMaterial: privateComponent,
      fleetStateReconciled: true, fleetHostEffectsExecuted: false, fleet: restoredFleet, pgArchiveIntegrity, backupWitnesses, revocationReplay,
      runtimeUsage: { before: original.usage.total, restored: restoredUsage.total, after: continued.usage.total }, nativeCalls: gate.calls,
      admission: { events: gate.events, denied: gate.denied, errors: gate.errors }, upstreamAttempts: 2, platformWorkersStarted: false,
      limitations: ["Fleet observations are detached synthetic files validated by pure parsers; no native store write, host dispatch, numeric account or port allocation, runtime binding or operational recovery", "Platform access codes are from business-service methods and auth handler; platform HTTP server is not started", "Self-hosted runtime consumes acknowledged organization API key; no hosted runtime binding or managed-credential worker", "The revocation authority is a synthetic signer for one organization member and one installation; no production authority, payment, provider checkout, production key custody, or deployed admission control"] };
  } catch (error) { failure = error; }
  for (const action of [() => gate?.freeze(), ...runtimes.toReversed().map(runtime => () => runtime.stop()), ...processes.toReversed().map(item => () => item.stop()), () => gate?.close(), () => upstream?.close(), ...extraPools.map(pool => () => pool.end()), ...databases.toReversed().map(database => () => database.close())]) {
    try { await action(); } catch (error) { cleanupErrors.push(error); }
  }
  const ports = [...new Set([...(gate ? [gate.port] : []), ...(upstreamPort ? [upstreamPort] : []), ...runtimes.flatMap(runtime => runtime.ports), ...processes.flatMap(item => item.receipt.ports), ...databaseReceipts.map(item => item.port)])];
  for (const port of ports) try { await portClosed(port); } catch (error) { cleanupErrors.push(error); }
  const removedDatabases: string[] = [];
  for (const receipt of databaseReceipts) {
    try {
      let absent = false;
      try { await docker("inspect", receipt.id); } catch (error) { absent = /No such (object|container)/iu.test(String((error as { stderr?: string }).stderr)); }
      assert.equal(absent, true); await portClosed(receipt.port); removedDatabases.push(receipt.id);
    } catch (error) { cleanupErrors.push(error); }
  }
  if (!cleanupErrors.length) {
    try { assert.equal(await readFile(join(privateRoot, "owner"), "utf8"), owner); await rm(privateRoot, { recursive: true }); await assert.rejects(lstat(privateRoot), { code: "ENOENT" }); }
    catch (error) { cleanupErrors.push(error); }
  }
  const cleanupConfirmed = cleanupErrors.length === 0;
  await writeEvidence("cleanup.json", { cleanupConfirmed, privateRootAbsent: cleanupConfirmed, ports, native: processes.map(item => item.receipt), runtime: runtimes.flatMap(item => item.receipts), databases: databaseReceipts, removedDatabases });
  await writeEvidence("report.json", failure || !cleanupConfirmed || !result ? { status: "failed", checks, cleanupConfirmed } : { ...result, cleanupConfirmed });
  process.stdout.write(`Coordinated recovery evidence: ${evidence}\n`);
  if (failure || !cleanupConfirmed || !result) throw new AggregateError([...(failure ? [failure] : []), ...cleanupErrors], `Coordinated recovery failed; evidence ${evidence}`);
  return { ...result, cleanupConfirmed, evidence };
}
