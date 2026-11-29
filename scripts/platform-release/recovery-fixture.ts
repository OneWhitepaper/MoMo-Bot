import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { connectDatabase, migrate, transaction } from "../../apps/platform/src/database.ts";
import { revokeInstallation } from "../../apps/platform/src/installations.ts";
import { changeMember } from "../../apps/platform/src/organizations.ts";
import { createPlatformServer } from "../../apps/platform/src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "../../apps/platform/test/fixture.ts";
import { validateFixtureRevocations, type FixtureRevocation, type FixtureRevocationJournal } from "./recovery-revocations.ts";

const execute = promisify(execFile);
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const api = "/api/platform/v1";
const authorityLock = 1949031022;
const dockerSocket = "/var/run/docker.sock";
type FixtureDatabase = Awaited<ReturnType<typeof createFixtureDatabase>>;
type Pool = ReturnType<typeof connectDatabase>;
type Queryable = Pick<Pool, "query">;
type Table = { table: string; rows: number; sha256: string };
type RestoreResult = { containerId: string; applied: number; alreadyApplied: number; memberStatus: number; deviceStatus: number; unaffectedStatus: number };
export type FixtureRevocationSubject<T extends FixtureRevocation = FixtureRevocation> = T extends FixtureRevocation ? Omit<T, "watermark" | "auditId"> : never;
const identifier = (name: string) => { assert.match(name, /^[A-Za-z_][A-Za-z0-9_]*$/u); return `"${name}"`; };

async function databaseContents(client: Queryable) {
  const names = (await client.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename COLLATE \"C\"")).rows;
  const tables: Table[] = [];
  for (const { tablename } of names) {
    const rows = (await client.query<{ value: string }>(`SELECT to_jsonb(t)::text AS value FROM public.${identifier(tablename)} t ORDER BY to_jsonb(t)::text COLLATE "C"`)).rows;
    tables.push({ table: tablename, rows: rows.length, sha256: hash(JSON.stringify(rows.map(row => row.value))) });
  }
  const sequences: Array<{ sequence: string; sha256: string }> = [];
  for (const { sequencename } of (await client.query<{ sequencename: string }>("SELECT sequencename FROM pg_sequences WHERE schemaname='public' ORDER BY sequencename COLLATE \"C\"")).rows) {
    const result = await client.query(`SELECT last_value,is_called FROM public.${identifier(sequencename)}`);
    sequences.push({ sequence: sequencename, sha256: hash(JSON.stringify(result.rows)) });
  }
  return { tables, sequences };
}

async function stop(server: Server | undefined) {
  if (!server?.listening) return;
  await new Promise<void>((resolveClose, reject) => { server.close(error => error ? reject(error) : resolveClose()); server.closeAllConnections(); });
}

async function start(server: Server, config: ReturnType<typeof createTestConfig>) {
  await new Promise<void>((done, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", done); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  config.origin = origin;
  config.allowedOrigins.splice(0, config.allowedOrigins.length, origin);
  return origin;
}

async function call(base: string, path: string, expected: number, options: { cookie?: string; method?: string; body?: unknown; authorization?: string } = {}) {
  const response = await fetch(base + path, { method: options.method ?? (options.body === undefined ? "GET" : "POST"), redirect: "error", signal: AbortSignal.timeout(8000),
    headers: { origin: base, ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.authorization ? { authorization: options.authorization } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}) }, ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) });
  assert.equal(response.status, expected, `Restore fixture ${path} status`);
  return response;
}

async function drain(pool: Pool) {
  const until = Date.now() + 5_000;
  while ((await pool.query("SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND (state <> 'idle' OR xact_start IS NOT NULL)")).rowCount) {
    if (Date.now() > until) throw new Error("Source writers did not drain before backup");
    await delay(50);
  }
}

async function audit(client: Queryable, event: FixtureRevocationSubject) {
  const member = event.kind === "organization_member_removed";
  const result = await client.query<{ id: string }>(`SELECT id FROM momo_audit_events WHERE organization_id IS NOT DISTINCT FROM $1::uuid
    AND actor_user_id=$2 AND action=$3 AND resource_id=$4 ORDER BY id`,
  [member ? event.organizationId : null, event.actorId, member ? "member.removed" : "installation.revoked", member ? event.userId : event.installationId]);
  return result.rows.map(row => row.id);
}

async function targetState(client: Queryable, event: FixtureRevocationSubject) {
  if (event.kind === "organization_member_removed") {
    const { rows } = await client.query<{ authorization_version: number }>("SELECT authorization_version FROM momo_memberships WHERE organization_id=$1 AND user_id=$2",
      [event.organizationId, event.userId]);
    return rows[0] ? rows[0].authorization_version === event.authorizationVersion ? "active" : "different" : "revoked";
  }
  const { rows } = await client.query<{ owned: boolean; revoked: boolean }>("SELECT owner_user_id=$2 AS owned, revoked_at IS NOT NULL AS revoked FROM momo_installations WHERE id=$1",
    [event.installationId, event.actorId]);
  return !rows[0]?.owned ? "different" : rows[0].revoked ? "revoked" : "active";
}

export async function assertActiveFixtureRevocations(client: Queryable, subjects: readonly FixtureRevocationSubject[]) {
  for (const subject of subjects) {
    assert.equal(await targetState(client, subject), "active");
    assert.deepEqual(await audit(client, subject), []);
  }
}

export async function observeFixtureRevocations(client: Queryable, subjects: readonly FixtureRevocationSubject[], afterWatermark: string) {
  const events: FixtureRevocation[] = [];
  for (const subject of subjects) {
    assert.equal(await targetState(client, subject), "revoked");
    const receipts = await audit(client, subject);
    assert.equal(receipts.length, 1);
    events.push({ ...subject, auditId: receipts[0]!, watermark: String(BigInt(afterWatermark) + BigInt(events.length + 1)) });
  }
  return events;
}

export function createFixtureRevocationSigner() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { publicKey, encode(document: FixtureRevocationJournal) {
    const payload = Buffer.from(JSON.stringify(document));
    return { payload, signature: sign(null, payload, privateKey) };
  } };
}

export async function replayFixtureRevocations(pool: Pool, events: readonly FixtureRevocation[]) {
  return await transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock($1)", [authorityLock]);
    const expected = [];
    for (const event of events) {
      const state = await targetState(client, event);
      const receipts = await audit(client, event);
      assert.ok((state === "active" && receipts.length === 0) || (state === "revoked" && receipts.length === 1), "Replay target or receipt drift");
      expected.push({ event, state });
    }
    let applied = 0;
    for (const { event, state } of expected) {
      if (state === "active") {
        if (event.kind === "organization_member_removed") await changeMember(pool, event.actorId, event.organizationId, event.userId, null);
        else await revokeInstallation(pool, event.actorId, event.installationId);
        applied++;
      }
      assert.equal(await targetState(client, event), "revoked");
      assert.equal((await audit(client, event)).length, 1);
    }
    return { applied, alreadyApplied: events.length - applied };
  });
}

export async function qualifyPlatformRestore() {
  const evidence = await mkdtemp(join(tmpdir(), "momo-platform-restore-"));
  await chmod(evidence, 0o700);
  const home = join(evidence, "private"); await mkdir(home, { mode: 0o700 });
  const dockerConfig = join(home, "docker-config"); await mkdir(dockerConfig, { mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: home, DOCKER_CONFIG: dockerConfig };
  const docker = (...args: string[]) => execute("docker", ["--host", `unix://${dockerSocket}`, ...args], { env, timeout: 20_000, maxBuffer: 2 * 1024 * 1024 });
  const writeEvidence = (name: string, value: unknown) => writeFile(join(evidence, name), JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
  const databases: FixtureDatabase[] = [], restoredPools: Pool[] = [], servers: Server[] = [];
  const identities: Array<{ id: string; owner: string; name: string; image: string }> = [];
  const checks: string[] = [];
  const revocationReplay = { authority: "signed_fixture_source" as const, admissionDuringReplay: "closed" as const,
    failedAdmissionAttempt: "not_exercised" as "not_exercised" | "refused_before_listen", restores: [] as RestoreResult[] };
  let imageId: string;
  let tableCount = 0, failure: unknown;
  async function inspect(database: FixtureDatabase) {
    return JSON.parse((await docker("inspect", "--format", '{{json .}}', database.containerId)).stdout);
  }
  async function provision() {
    const database = await createFixtureDatabase(undefined, { startupTimeoutMs: 30_000 });
    databases.push(database);
    const value = await inspect(database);
    const owner = value.Config.Labels["momo.fixture.owner"];
    assert.equal(value.Id, database.containerId);
    assert.match(value.Name, /^\/momo-platform-fixture-[a-f0-9-]{36}$/u);
    assert.equal(value.Config.Labels["momo.fixture"], "platform");
    assert.match(owner, /^[a-f0-9-]{36}$/u);
    assert.equal(value.Image, imageId);
    assert.deepEqual(Object.keys(value.NetworkSettings.Ports), ["5432/tcp"]);
    assert.deepEqual(value.NetworkSettings.Ports["5432/tcp"], [{ HostIp: "127.0.0.1", HostPort: new URL(database.databaseUrl).port }]);
    identities.push({ id: value.Id, owner, name: value.Name, image: value.Image });
    return database;
  }
  async function present(database: FixtureDatabase) {
    const value = await inspect(database), prior = identities.find(item => item.id === database.containerId);
    assert.ok(prior);
    assert.equal(value.Id, prior.id); assert.equal(value.Name, prior.name); assert.equal(value.Config.Labels["momo.fixture.owner"], prior.owner);
    assert.equal(value.Image, prior.image); assert.equal(value.Config.Labels["momo.fixture"], "platform");
  }
  try {
    assert.ok(!process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT && !process.env.DOCKER_CONFIG && !process.env.DOCKER_TLS_VERIFY && !process.env.DOCKER_CERT_PATH,
      "Fixture refuses inherited Docker context or remote endpoint overrides");
    assert.ok((await lstat(await realpath(dockerSocket))).isSocket());
    const localContext = (await execute("docker", ["context", "inspect", "--format", '{{.Endpoints.docker.Host}}'], { timeout: 8000 })).stdout.trim();
    assert.match(localContext, /^unix:\/\//u);
    assert.equal(await realpath(new URL(localContext).pathname), await realpath(dockerSocket), "Fixture uses only the local Docker daemon");
    imageId = (await docker("image", "inspect", "--format", '{{.Id}}', "postgres:16-alpine")).stdout.trim();
    assert.match(imageId, /^sha256:[a-f0-9]{64}$/u);
    const source = await provision();
    const mailbox = createMailbox(), config = createTestConfig("http://127.0.0.1:1");
    config.databaseUrl = source.databaseUrl;
    const sourceServer = () => {
      const server = createPlatformServer({ config, pool: source.pool, sendMail: mailbox.sendMail });
      servers.push(server);
      return server;
    };
    const original = sourceServer(), origin = await start(original, config);
    async function login(label: string) {
      const email = `${label}@example.test`;
      await call(origin, "/api/auth/email-otp/send-verification-otp", 200, { body: { email, type: "sign-in" } });
      const otp = mailbox.messages.findLast(message => message.to === email)!.text.match(/\b\d{8}\b/u)![0];
      const response = await call(origin, "/api/auth/sign-in/email-otp", 200, { body: { email, otp } });
      return { email, cookie: response.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; "), id: (await response.json()).user.id as string };
    }
    const owner = await login("restore-owner"), priorMember = await login("restore-previous-member"), laterMember = await login("restore-post-backup-member");
    const organization = (await (await call(origin, `${api}/organizations`, 201, { cookie: owner.cookie, body: { name: "Restore fixture organization" } })).json()).organization as { id: string };
    const memberPath = `${api}/organizations/${organization.id}/members`;
    for (const member of [priorMember, laterMember]) {
      await call(origin, `${api}/organizations/${organization.id}/invitations`, 201, { cookie: owner.cookie, body: { email: member.email, role: "member" } });
      const invitation = mailbox.messages.findLast(message => message.to === member.email)!.text.match(/https?:\/\/\S+/u)![0];
      await call(origin, `${api}/invitations/accept`, 200, { cookie: member.cookie, body: { token: new URL(invitation).searchParams.get("token") } });
      await call(origin, memberPath, 200, { cookie: member.cookie });
    }
    async function install(name: string) {
      const result = await (await call(origin, `${api}/installations`, 201, { cookie: owner.cookie,
        body: { clientInstanceId: randomUUID(), name, platform: "linux" } })).json() as { installation: { id: string }; credential: string };
      await call(origin, "/v1/installations/self", 200, { authorization: `Bearer ${result.credential}` });
      return { id: result.installation.id, authorization: `Bearer ${result.credential}` };
    }
    const priorDevice = await install("Previously revoked fixture device"), laterDevice = await install("Post-backup revoked fixture device"), unaffected = await install("Unaffected fixture device");
    await call(origin, `${api}/installations/${priorDevice.id}`, 204, { method: "DELETE", cookie: owner.cookie });
    await call(origin, `${memberPath}/${priorMember.id}`, 204, { method: "DELETE", cookie: owner.cookie });
    await call(origin, memberPath, 404, { cookie: priorMember.cookie });
    await call(origin, "/v1/installations/self", 401, priorDevice);
    checks.push("member and installation revocations committed through HTTP before backup");
    await stop(original);
    await drain(source.pool);
    const backupSetId = randomUUID(), authorityId = randomUUID(), epoch = randomUUID(), afterWatermark = "2";
    const version = (await source.pool.query<{ authorization_version: number }>("SELECT authorization_version FROM momo_memberships WHERE organization_id=$1 AND user_id=$2",
      [organization.id, laterMember.id])).rows[0].authorization_version;
    const subjects: FixtureRevocationSubject[] = [
      { kind: "organization_member_removed", actorId: owner.id, organizationId: organization.id, userId: laterMember.id, authorizationVersion: version },
      { kind: "installation_revoked", actorId: owner.id, installationId: laterDevice.id },
    ];
    await assertActiveFixtureRevocations(source.pool, subjects);
    const snapshot = await source.pool.connect();
    let contents: Awaited<ReturnType<typeof databaseContents>>, snapshotId: string, archive: Buffer;
    try {
      await snapshot.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      snapshotId = (await snapshot.query<{ snapshot: string }>("SELECT pg_export_snapshot() AS snapshot")).rows[0]!.snapshot;
      assert.match(snapshotId, /^[A-F0-9-]+$/u);
      contents = await databaseContents(snapshot);
      await present(source);
      const dump = await execute("docker", ["--host", `unix://${dockerSocket}`, "exec", source.containerId, "pg_dump", "--username=momo_fixture", "--dbname=momo_fixture", "--format=custom", "--no-owner", "--no-privileges", `--snapshot=${snapshotId}`],
        { env, timeout: 20_000, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" });
      assert.equal(dump.stderr.length, 0); archive = dump.stdout;
      assert.equal(archive.subarray(0, 5).toString(), "PGDMP");
      await snapshot.query("COMMIT");
    } catch (error) { await snapshot.query("ROLLBACK"); throw error; }
    finally { snapshot.release(); }
    const archivePath = join(home, "platform.dump"), archiveSha256 = hash(archive);
    await writeFile(archivePath, archive, { mode: 0o600, flag: "wx" });
    assert.equal((await lstat(archivePath)).mode & 0o777, 0o600);
    assert.equal(hash(await readFile(archivePath)), archiveSha256);
    const migrations = (await source.pool.query("SELECT version,checksum FROM momo_schema_migrations ORDER BY version")).rows;
    await writeEvidence("backup-manifest.json", { kind: "isolated-platform-backup", version: 1, admission: "closed", backupSetId, snapshotId,
      revocations: { authorityId, epoch, watermark: afterWatermark },
      binaryDatabaseSourceSha256: hash(await readFile(new URL("../../apps/platform/src/database.ts", import.meta.url))),
      archiveSha256, archiveBytes: archive.length, migrations, contents, sourceHttpStopped: true });
    checks.push("private archive and table digests share an exported snapshot; sequence state and migration manifest are compared while the source is quiesced");
    const newer = sourceServer(), newerOrigin = await start(newer, config);
    await call(newerOrigin, `${memberPath}/${laterMember.id}`, 204, { method: "DELETE", cookie: owner.cookie });
    await call(newerOrigin, `${api}/installations/${laterDevice.id}`, 204, { method: "DELETE", cookie: owner.cookie });
    await call(newerOrigin, memberPath, 404, { cookie: laterMember.cookie });
    await call(newerOrigin, "/v1/installations/self", 401, laterDevice);
    await stop(newer);
    await drain(source.pool);
    const events = await observeFixtureRevocations(source.pool, subjects, afterWatermark);
    const throughWatermark = String(BigInt(afterWatermark) + BigInt(events.length));
    const scope = { backupSetId, archiveSha256, authorityId, epoch, afterWatermark, throughWatermark };
    const { encode, publicKey } = createFixtureRevocationSigner();
    const trust = { ...scope, publicKey };
    const document: FixtureRevocationJournal = { kind: "momo-fixture-revocations", version: 1, ...scope, events };
    const valid = encode(document), stale = encode({ ...document, throughWatermark: afterWatermark, events: [] });
    const wrongVersion = encode({ ...document, events: events.map(event => event.kind === "organization_member_removed" ? { ...event, authorizationVersion: event.authorizationVersion + 1 } : event) });
    const wrongTarget = encode({ ...document, events: events.map(event => event.kind === "installation_revoked" ? { ...event, actorId: laterMember.id } : event) });
    const journal = join(home, "fixture-revocations.json"), detached = join(home, "fixture-revocations.sig");
    await writeFile(journal, valid.payload, { mode: 0o600, flag: "wx" });
    await writeFile(detached, valid.signature, { mode: 0o600, flag: "wx" });
    await writeEvidence("revocation-authority.json", { kind: "isolated-signed-fixture-source", admission: "closed", ...scope,
      publicKeySha256: hash(publicKey.export({ format: "der", type: "spki" })), payloadSha256: hash(valid.payload), signatureSha256: hash(valid.signature), eventCount: events.length });
    checks.push("the external signed fixture journal comes from two post-backup HTTP changes and exact source audit rows");
    tableCount = contents.tables.length;

    async function restore(negative: boolean) {
      const destination = await provision();
      assert.notEqual(destination.containerId, source.containerId);
      await present(destination);
      await destination.pool.query("CREATE DATABASE momo_restore");
      const targetMarker = randomUUID();
      const restoredUrl = new URL(destination.databaseUrl); restoredUrl.pathname = "/momo_restore";
      const pool = connectDatabase(restoredUrl.href); restoredPools.push(pool);
      await pool.query("CREATE SCHEMA momo_restore_fixture");
      await pool.query("CREATE TABLE momo_restore_fixture.owner (id uuid PRIMARY KEY)");
      await pool.query("INSERT INTO momo_restore_fixture.owner(id) VALUES ($1)", [targetMarker]);
      assert.equal(hash(await readFile(archivePath)), archiveSha256);
      await docker("cp", archivePath, `${destination.containerId}:/tmp/momo-platform.dump`);
      await docker("exec", destination.containerId, "pg_restore", "--username=momo_fixture", "--dbname=momo_restore", "--no-owner", "--no-privileges", "--exit-on-error", "/tmp/momo-platform.dump");
      const assertTarget = async () => {
        await present(destination);
        const { rows } = await pool.query<{ name: string; role: string }>("SELECT current_database() AS name, current_user AS role");
        assert.deepEqual(rows, [{ name: "momo_restore", role: "momo_fixture" }]);
        assert.deepEqual((await pool.query("SELECT id FROM momo_restore_fixture.owner")).rows, [{ id: targetMarker }]);
      };
      await assertTarget();
      assert.deepEqual(await databaseContents(pool), contents);
      await migrate(pool);
      assert.deepEqual(await databaseContents(pool), contents);
      const restoredConfig = { ...config, databaseUrl: restoredUrl.href, allowedOrigins: [...config.allowedOrigins] };
      const server = createPlatformServer({ config: restoredConfig, pool, sendMail: async () => { throw new Error("No mail during restored verification"); } });
      servers.push(server);
      const assertClosed = () => { assert.equal(server.listening, false); assert.equal(server.address(), null); };
      const reconcile = async (payload: Buffer, signature: Buffer) => {
        assertClosed();
        await assertTarget();
        const plan = validateFixtureRevocations(payload, signature, trust);
        if (plan.status !== "ready_for_fixture_replay") throw new Error(`Revocation reconciliation refused: ${plan.reason}`);
        assert.equal(plan.admission, "closed");
        const receipt = await replayFixtureRevocations(pool, plan.events);
        assertClosed();
        return receipt;
      };
      const reconcileAndStart = async (payload: Buffer, signature: Buffer, expectedState?: typeof contents) => {
        const receipt = await reconcile(payload, signature);
        if (expectedState) assert.deepEqual(await databaseContents(pool), expectedState);
        return { receipt, restoredOrigin: await start(server, restoredConfig) };
      };
      if (negative) {
        await assert.rejects(reconcileAndStart(stale.payload, stale.signature), /checkpoint_mismatch/u);
        assertClosed();
        await assert.rejects(reconcileAndStart(wrongVersion.payload, wrongVersion.signature), /Replay target or receipt drift/u);
        assertClosed();
        await assert.rejects(reconcileAndStart(wrongTarget.payload, wrongTarget.signature), /Replay target or receipt drift/u);
        assertClosed();
        assert.deepEqual(await databaseContents(pool), contents);
        revocationReplay.failedAdmissionAttempt = "refused_before_listen";
      }
      await assertActiveFixtureRevocations(pool, events);
      const payload = await readFile(journal), signature = await readFile(detached);
      const first = await reconcile(payload, signature);
      assert.deepEqual(first, { applied: 2, alreadyApplied: 0 });
      const reconciledState = await databaseContents(pool);
      const { receipt: repeat, restoredOrigin } = await reconcileAndStart(payload, signature, reconciledState);
      assert.deepEqual(repeat, { applied: 0, alreadyApplied: 2 });
      await call(restoredOrigin, `${api}/session`, 200, { cookie: owner.cookie });
      const restoredMembers = await (await call(restoredOrigin, memberPath, 200, { cookie: owner.cookie })).json();
      assert.deepEqual(restoredMembers.members.map((item: { userId: string }) => item.userId), [owner.id]);
      await call(restoredOrigin, memberPath, 404, { cookie: priorMember.cookie });
      await call(restoredOrigin, "/v1/installations/self", 401, priorDevice);
      const memberStatus = (await call(restoredOrigin, memberPath, 404, { cookie: laterMember.cookie })).status;
      const deviceStatus = (await call(restoredOrigin, "/v1/installations/self", 401, laterDevice)).status;
      const unaffectedStatus = (await call(restoredOrigin, "/v1/installations/self", 200, unaffected)).status;
      await call(restoredOrigin, `${api}/runtime/self`, 404);
      await stop(server);
      return { containerId: destination.containerId, applied: first.applied, alreadyApplied: repeat.alreadyApplied, memberStatus, deviceStatus, unaffectedStatus };
    }
    revocationReplay.restores.push(await restore(true), await restore(false));
    assert.equal(new Set(revocationReplay.restores.map(item => item.containerId)).size, 2);
    checks.push("two distinct databases exactly match the archive before replay; a stale checkpoint, wrong membership version and wrong installation owner cannot start HTTP or change restored data");
    checks.push("on both restores, replay uses the existing revocation transactions, one receipt per target, and a repeated reconciliation leaves all table and sequence digests unchanged");
    checks.push("both restored servers admit the unaffected owner and device only after reconciliation; both generations of removed members and revoked installations remain denied");
  } catch (error) { failure = error; }
  const cleanup: unknown[] = [];
  for (const close of [...servers.map(server => () => stop(server)), ...restoredPools.map(pool => () => pool.end()), ...databases.reverse().map(database => () => database.close())]) {
    try { await close(); } catch (error) { cleanup.push(error); }
  }
  const removed: string[] = [];
  for (const identity of identities) {
    try {
      await docker("inspect", "--format", '{{.Id}}', identity.id);
      cleanup.push(new Error("Owned database container remains"));
    } catch (error) {
      if (error && typeof error === "object" && "stderr" in error && /No such (?:object|container):/iu.test(String(error.stderr))) removed.push(identity.id);
      else cleanup.push(error);
    }
  }
  if (cleanup.length === 0) await rm(home, { recursive: true, force: true }).catch(error => cleanup.push(error));
  const privateRemoved = await lstat(home).then(() => false, error => { if (error.code === "ENOENT") return true; throw error; });
  if (!privateRemoved) cleanup.push(new Error("Private backup cleanup incomplete"));
  await writeEvidence("cleanup.json", { identities, removed, privateRemoved, failures: cleanup.length });
  await writeEvidence("report.json", { status: !failure && !cleanup.length ? "passed" : "failed", checks, tableCount, revocationReplay,
    limitations: ["Platform database only", "Synthetic external authority and fixed fixture targets", "No native financial recovery, production backup tool, or deployed admission gate"] });
  process.stdout.write(`Platform restore fixture evidence: ${evidence}\n`);
  if (failure || cleanup.length) throw new AggregateError([...(failure ? [failure] : []), ...cleanup], `Platform restore fixture failed; evidence ${evidence}`);
  return { status: "passed" as const, evidence, tableCount, cleanupConfirmed: true, revocationReplay };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 2, "This isolated fixture accepts no live connection or source paths");
  await qualifyPlatformRestore();
}

export { databaseContents as recoveryDatabaseContents, drain as drainRecoveryDatabase };
