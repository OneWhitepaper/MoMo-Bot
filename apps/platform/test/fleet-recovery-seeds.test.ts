import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createSecureServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import { Agent, fetch as fixtureFetch } from "undici";
import { createFleetEmptyBootstrap } from "../../../server/fleet-empty-bootstrap.ts";
import { createFleetProvisionCommand } from "../../../server/fleet-provision-command.ts";
import { createFleetPlatformClient } from "../../../server/fleet-platform-client.ts";
import { appendFleetPublicationCheckpoint, claimPreparedFleetPublication, createPreparedFleetPublication, serializeFleetPublication } from "../../../server/fleet-publication.ts";
import type { FleetSeedInput } from "../../../packages/platform-contracts/src/fleet-seeds.ts";
import { encodeFleetRecoverySeedMetadata, type FleetRecoverySeedDelivery } from "../../../packages/platform-contracts/src/fleet-recovery-seed.ts";
import { transaction } from "../src/database.ts";
import { claimFleetJob } from "../src/fleet-dispatch.ts";
import { enqueueFleetJob } from "../src/fleet-jobs.ts";
import { recordFleetPendingObservation } from "../src/fleet-pending-observation.ts";
import { deliverFleetSeed, expireFleetSeeds } from "../src/fleet-seeds.ts";
import { createPendingObservationFixture } from "./fleet-pending-observation-fixture.ts";
import { bindWorkspaceRuntime } from "../src/workspace-access.ts";
import { createPlatformServer } from "../src/server.ts";
import { createMailbox, createTestConfig } from "./fixture.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
let serial = 0;

async function scene(pool: Pool, distinctRecoveryActor = false) {
  const name = `recoveryseed${++serial}`, domain = `${name}.example.test`, actor = `fixture-${randomUUID()}`, key = randomBytes(32);
  const vectors = createFleetEmptyBootstrap({ domain, nextUid: 50000, nextPort: 9000 });
  const registry = JSON.parse(vectors.registry) as { hostId: string; generation: string };
  const host = { id: registry.hostId, generation: registry.generation, credentialRevision: 7 };
  const workspaceId = randomUUID(), organizationId = randomUUID(), slug = `${name}-room`, claimId = randomUUID();
  const bearer = `momo_fleet_host_${randomBytes(32).toString("base64url")}`;
  await transaction(pool, async db => {
    await db.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())', [actor, `${actor}@example.test`]);
    await db.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [actor]);
    await db.query("INSERT INTO momo_organizations(id,name) VALUES($1,$2)", [organizationId, name]);
    await db.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,$3,$3,'registered')", [workspaceId, organizationId, slug]);
    await db.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash,credential_revision)
      VALUES($1,$2,$3,$4,'arm64',$5,7)`, [host.id, host.generation, name, domain, hash(bearer)]);
    await db.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)", [workspaceId, organizationId, host.id, slug]);
  });
  const release = { version: "0.1.175", sourceCommit: "1".repeat(40), buildId: "fixture", architecture: "arm64", sha256: "2".repeat(64),
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.1.175/momobot-0.1.175-linux-arm64.tar.gz", bytes: 1, dataSchema: 1, readableSchemas: [1] };
  const source = await enqueueFleetJob(pool, actor, { requestId: randomUUID(), hostId: host.id, workspaceIds: [workspaceId], expectedRevision: 1, action: "provision", release });
  const sourceGrant = await claimFleetJob(pool, host, claimId);
  if (sourceGrant.status !== "claimed") throw new Error("Original fixture claim refused");
  const sourceSeed = await deliverFleetSeed(pool, source.id, host, { kind: "deliver", claimId, inputDigest: sourceGrant.inputDigest, workspaceId }, key);
  if (sourceSeed.status !== "delivered") throw new Error("Original fixture seed refused");
  const command = createFleetProvisionCommand(sourceGrant, sourceSeed, { hostId: host.id, generation: host.generation, domain });
  const prepared = createPreparedFleetPublication(vectors.registry, command);
  let publication = claimPreparedFleetPublication(prepared.envelope);
  for (const [index, outcome] of ["started", "unknown"].entries()) publication = appendFleetPublicationCheckpoint(publication,
    { sequence: index + 1, phase: "provision_private_assets", workspaceId, outcome, at: `2026-11-23T01:02:0${index}.000Z` });
  const pending = { schemaVersion: 1, hostId: host.id, generation: host.generation, sourceOperationId: source.id, claimId,
    inputDigest: sourceGrant.inputDigest, commandDigest: publication.record.inputSha256, workspaceId,
    base: { revision: 1, sha256: prepared.claim.base.sha256 }, claim: { revision: 2, sha256: prepared.claim.claim.sha256 },
    sourcePublicationSha256: hash(serializeFleetPublication(publication)) };
  await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [source.id]);
  assert.deepEqual(await claimFleetJob(pool, host, claimId), { status: "reconciliation_required", jobId: source.id });
  const observation = await recordFleetPendingObservation(pool, host, pending);
  if (observation.status !== "observed") throw new Error("Fixture observation refused");
  const recoveryActor = distinctRecoveryActor ? `fixture-${randomUUID()}` : actor;
  if (distinctRecoveryActor) await transaction(pool, async db => {
    await db.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,true,now(),now())', [recoveryActor, `${recoveryActor}@example.test`]);
    await db.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [recoveryActor]);
  });
  const child = await enqueueFleetJob(pool, recoveryActor, { requestId: randomUUID(), hostId: host.id, workspaceIds: [workspaceId], expectedRevision: 2,
    action: "recover", sourceOperationId: source.id, sourceObservationSha256: observation.observationSha256 });
  const grant = await claimFleetJob(pool, host, randomUUID());
  if (grant.status !== "claimed" || grant.jobId !== child.id) throw new Error("Fixture recovery claim refused");
  const input = { kind: "recover_deliver", claimId: grant.claimId, inputDigest: grant.inputDigest, workspaceId,
    sourceOperationId: source.id, sourceObservationSha256: observation.observationSha256 } satisfies FleetSeedInput;
  return { host, bearer, key, actor: recoveryActor, sourceActor: actor, organizationId, workspaceId, source, sourceGrant, sourceSeed, command, pending, observation, child, grant, input,
    reservation: prepared.claim.registry.workspaces[slug]!.reservation };
}

async function state(pool: Pool, hostId: string) {
  return (await pool.query<Record<string, unknown>>(`SELECT to_jsonb(h) host,
    (SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id) FROM momo_fleet_jobs j WHERE j.host_id=h.id) jobs,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM momo_fleet_seeds s WHERE s.host_id=h.id) seeds,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.workspace_id) FROM momo_fleet_assignments a WHERE a.host_id=h.id) assignments,
    (SELECT jsonb_agg(to_jsonb(w) ORDER BY w.id) FROM momo_workspaces w JOIN momo_fleet_assignments a ON a.workspace_id=w.id WHERE a.host_id=h.id) workspaces,
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY b.id) FROM momo_runtime_bindings b JOIN momo_fleet_assignments a ON a.workspace_id=b.workspace_id WHERE a.host_id=h.id) bindings,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.sequence) FROM momo_fleet_events e WHERE e.host_id=h.id) events,
    (SELECT jsonb_agg(to_jsonb(head) ORDER BY head.workspace_id) FROM momo_runtime_snapshot_heads head JOIN momo_fleet_assignments a ON a.workspace_id=head.workspace_id WHERE a.host_id=h.id) snapshot_heads,
    (SELECT jsonb_agg(to_jsonb(audit) ORDER BY audit.id) FROM momo_audit_events audit JOIN momo_fleet_assignments a ON a.organization_id=audit.organization_id WHERE a.host_id=h.id) audits,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.seed_id) FROM momo_fleet_recovery_seed_materials m JOIN momo_fleet_seeds s ON s.id=m.seed_id WHERE s.host_id=h.id) materials
    FROM momo_fleet_hosts h WHERE h.id=$1`, [hostId])).rows[0]!;
}

function recovery(value: Awaited<ReturnType<typeof deliverFleetSeed>>): FleetRecoverySeedDelivery {
  assert.equal(value.status, "recovery_delivered");
  if (value.status !== "recovery_delivered") throw new Error("Recovery delivery absent");
  return value;
}

test("recovery seed preparation uses only the granted observed first provision", { timeout: 90_000 }, async t => {
  const fixture = await createPendingObservationFixture(t.signal), { pool } = fixture;
  t.after(() => fixture.close());
  t.diagnostic(`owned recovery seed PostgreSQL ${fixture.containerId}; evidence ${fixture.evidenceDirectory}`);
  await t.test("delivers persisted original and recovery claim credential revisions without rewriting rotated replay", async () => {
    const a = await scene(pool);
    assert.equal(a.sourceGrant.credentialRevision, 7);
    assert.equal(a.grant.credentialRevision, 7);
    assert.deepEqual(await claimFleetJob(pool, a.host, a.grant.claimId), a.grant);
    await pool.query("UPDATE momo_fleet_hosts SET credential_revision=8 WHERE id=$1", [a.host.id]);
    assert.equal((await claimFleetJob(pool, { ...a.host, credentialRevision: 8 }, a.grant.claimId)).status, "reconciliation_required");
  });
  await t.test("issues a new replayable recovery binding and preserves original public identity and source timestamp", async () => {
    const a = await scene(pool);
    const [one, two] = await Promise.all([deliverFleetSeed(pool, a.child.id, a.host, a.input, a.key), deliverFleetSeed(pool, a.child.id, a.host, a.input, a.key)]);
    assert.deepEqual(one, two); const value = recovery(one);
    assert.notEqual(value.metadata.provision.bindingId, a.sourceSeed.provision.bindingId);
    assert.notEqual(value.metadata.provision.credentialRef, a.sourceSeed.provision.credentialRef);
    assert.notEqual(value.token, a.sourceSeed.token);
    for (const key of ["createdAt", "workspaceId", "workspaceSlug", "publicOrigin"] as const) assert.equal(value.metadata.provision[key], a.sourceSeed.provision[key]);
    assert.notEqual(value.metadata.provision.createdAt, a.child.createdAt);
    assert.equal(value.metadata.sourceOperationId, a.source.id); assert.equal(value.metadata.sourceClaimId, a.sourceGrant.claimId);
    assert.equal(value.metadata.sourceInputDigest, a.sourceGrant.inputDigest); assert.equal(value.metadata.sourceCommandDigest, a.pending.commandDigest);
    assert.equal(value.metadata.sourcePublicationSha256, a.pending.sourcePublicationSha256);
    assert.equal(value.metadata.sourceObservationSha256, a.observation.observationSha256);
    assert.equal(value.metadata.credentialRevision, 7); assert.equal(value.metadata.expectedRevision, 2);
    assert.equal(encodeFleetRecoverySeedMetadata(value.metadata)?.digest, value.materialSha256);
    const prepared = await state(pool, a.host.id);
    await assert.rejects(deliverFleetSeed(pool, a.child.id, a.host, { kind: "ack", claimId: a.grant.claimId,
      inputDigest: a.grant.inputDigest, workspaceId: a.workspaceId, credentialRef: value.metadata.provision.credentialRef,
      bindingId: value.metadata.provision.bindingId }, a.key), { code: "fleet_seed_conflict" });
    assert.deepEqual(await state(pool, a.host.id), prepared);
    assert.equal(await expireFleetSeeds(pool), 2);
    assert.equal((await pool.query("SELECT state FROM momo_fleet_seeds WHERE job_id=$1", [a.child.id])).rows[0].state, "pending");
    assert.equal((await pool.query("SELECT revoked_at FROM momo_runtime_bindings WHERE id=$1", [value.metadata.provision.bindingId])).rows[0].revoked_at, null);
    assert.ok((await pool.query("SELECT revoked_at FROM momo_runtime_bindings WHERE id=$1", [a.sourceSeed.provision.bindingId])).rows[0].revoked_at);
    assert.equal((await pool.query("SELECT status FROM momo_workspaces WHERE id=$1", [a.workspaceId])).rows[0].status, "provisioning");
    for (const sql of ["UPDATE momo_fleet_recovery_seed_materials SET material_sha256=repeat('f',64) WHERE seed_id=$1",
      "DELETE FROM momo_fleet_recovery_seed_materials WHERE seed_id=$1"]) await assert.rejects(pool.query(sql, [value.metadata.provision.credentialRef]), { code: "23514" });
    await fixture.record("recovery-material", { metadata: value.metadata, materialSha256: value.materialSha256, sameConcurrentDelivery: true,
      oldSeedCleanupPreservedNewBinding: true, acknowledgementRefused: true, beforeCleanup: prepared, afterCleanup: await state(pool, a.host.id) });
  });
  await t.test("refuses source, observation, scope and lease drift before new recovery issuance", async () => {
    const mutations = ["input", "claim", "source", "observation", "revision", "workspace", "operator", "marker"];
    for (const change of mutations) {
      const a = await scene(pool);
      let input = a.input;
      if (change === "input") input = { ...input, inputDigest: "f".repeat(64) };
      if (change === "claim") input = { ...input, claimId: randomUUID() };
      if (change === "source") input = { ...input, sourceOperationId: randomUUID() };
      if (change === "observation") input = { ...input, sourceObservationSha256: "f".repeat(64) };
      if (change === "revision") await pool.query("UPDATE momo_fleet_hosts SET registry_revision=3 WHERE id=$1", [a.host.id]);
      if (change === "workspace") await pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [a.workspaceId]);
      if (change === "operator") await pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [a.actor]);
      if (change === "marker") await pool.query("UPDATE momo_fleet_hosts SET recovery_job_id=NULL WHERE id=$1", [a.host.id]);
      const before = await state(pool, a.host.id);
      await assert.rejects(deliverFleetSeed(pool, a.child.id, a.host, input, a.key));
      assert.deepEqual(await state(pool, a.host.id), before);
    }
  });
  await t.test("cleanup revokes expired or drifted recover seeds and preserves an unrelated replacement", async () => {
    for (const change of ["lease", "ttl", "credential", "operator", "sourceOperator", "workspace", "assignment", "source", "sourceLease", "claim", "sourceClaim", "marker", "binding"]) {
      const a = await scene(pool, change === "sourceOperator"), value = recovery(await deliverFleetSeed(pool, a.child.id, a.host, a.input, a.key));
      let replacement: { bindingId: string; token: string } | undefined;
      if (change === "lease") await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [a.child.id]);
      if (change === "ttl") await pool.query("UPDATE momo_fleet_seeds SET expires_at=clock_timestamp()-interval '1 second' WHERE job_id=$1", [a.child.id]);
      if (change === "credential") await pool.query("UPDATE momo_fleet_hosts SET credential_revision=8 WHERE id=$1", [a.host.id]);
      if (change === "operator") await pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [a.actor]);
      if (change === "sourceOperator") await pool.query("UPDATE momo_platform_operators SET revoked_at=clock_timestamp() WHERE user_id=$1", [a.sourceActor]);
      if (change === "workspace") await pool.query("UPDATE momo_workspaces SET status='error' WHERE id=$1", [a.workspaceId]);
      if (change === "assignment") await pool.query("UPDATE momo_fleet_assignments SET reservation=$2::jsonb,deleted_at=clock_timestamp() WHERE workspace_id=$1",
        [a.workspaceId, JSON.stringify(a.reservation)]);
      if (change === "source") await pool.query("UPDATE momo_fleet_jobs SET phase='changed' WHERE id=$1", [a.source.id]);
      if (change === "sourceLease") await pool.query("UPDATE momo_fleet_jobs SET lease_expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [a.source.id]);
      if (change === "claim" || change === "sourceClaim") await pool.query("UPDATE momo_fleet_claims SET state='rejected',rejection='fixture_changed' WHERE host_id=$1 AND claim_id=$2",
        [a.host.id, change === "claim" ? a.grant.claimId : a.sourceGrant.claimId]);
      if (change === "marker") await pool.query("UPDATE momo_fleet_hosts SET recovery_job_id=NULL WHERE id=$1", [a.host.id]);
      if (change === "binding") replacement = await transaction(pool, db => bindWorkspaceRuntime(db, { kind: "operator", id: a.actor }, a.workspaceId, value.metadata.provision.publicOrigin));
      await expireFleetSeeds(pool);
      const seed = (await pool.query("SELECT state,sealed_token FROM momo_fleet_seeds WHERE job_id=$1", [a.child.id])).rows[0];
      assert.deepEqual(seed, { state: ["lease", "ttl"].includes(change) ? "expired" : "revoked", sealed_token: null });
      assert.ok((await pool.query("SELECT revoked_at FROM momo_runtime_bindings WHERE id=$1", [value.metadata.provision.bindingId])).rows[0].revoked_at);
      if (replacement) assert.equal((await pool.query("SELECT revoked_at FROM momo_runtime_bindings WHERE id=$1", [replacement.bindingId])).rows[0].revoked_at, null);
      assert.equal((await pool.query("SELECT status FROM momo_workspaces WHERE id=$1", [a.workspaceId])).rows[0].status, change === "workspace" ? "error" : "provisioning");
      await fixture.record(`cleanup-${change}`, { sourceOperationId: a.source.id, childJobId: a.child.id, seed, replacementPreserved: !!replacement,
        state: await state(pool, a.host.id) });
    }
  });
  await t.test("failed recovery material insert rolls binding replacement and seed issuance back atomically", async () => {
    const a = await scene(pool), before = await state(pool, a.host.id);
    await pool.query(`CREATE FUNCTION recovery_fixture_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture recovery insert failure'; END; $$;
      CREATE TRIGGER recovery_fixture_refuse BEFORE INSERT ON momo_fleet_recovery_seed_materials FOR EACH ROW EXECUTE FUNCTION recovery_fixture_refuse()`);
    try {
      await assert.rejects(deliverFleetSeed(pool, a.child.id, a.host, a.input, a.key), /fixture recovery insert failure/u);
      assert.deepEqual(await state(pool, a.host.id), before);
    } finally { await pool.query("DROP TRIGGER recovery_fixture_refuse ON momo_fleet_recovery_seed_materials"); }
    assert.equal((await deliverFleetSeed(pool, a.child.id, a.host, a.input, a.key)).status, "recovery_delivered");
    await fixture.record("atomic-rollback", { sourceOperationId: a.source.id, completeRollback: true, before, afterSuccessfulRetry: await state(pool, a.host.id) });
  });
  await t.test("recovery delivery waits on tenant authority before the host lock and rechecks committed workspace state", async () => {
    const a = await scene(pool);
    let pending: ReturnType<typeof deliverFleetSeed> | undefined;
    try {
      await transaction(pool, async db => {
        const { rows: [{ pid }] } = await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await db.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE", [a.organizationId]);
        pending = deliverFleetSeed(pool, a.child.id, a.host, a.input, a.key); void pending.catch(() => {});
        const deadline = performance.now() + 1_000;
        for (;;) {
          const waiting = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
            AND wait_event_type='Lock' AND $1::integer=ANY(pg_blocking_pids(pid)) AND strpos(query,'momo_organizations')>0`, [pid]);
          if (waiting.rowCount) break;
          assert.ok(performance.now() < deadline, "Recovery delivery did not wait on tenant authority");
          await delay(10);
        }
        await db.query("SELECT id FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE NOWAIT", [a.host.id]);
        await db.query("UPDATE momo_workspaces SET status='error' WHERE id=$1", [a.workspaceId]);
      });
      assert.ok(pending); await assert.rejects(pending, { code: "fleet_seed_conflict" });
      assert.equal((await pool.query("SELECT 1 FROM momo_fleet_seeds WHERE job_id=$1", [a.child.id])).rowCount, 0);
      assert.equal((await pool.query("SELECT revoked_at FROM momo_runtime_bindings WHERE id=$1", [a.sourceSeed.provision.bindingId])).rows[0].revoked_at, null);
      await fixture.record("tenant-before-host", { tenantLockObserved: true, hostLockAvailableWhileTenantBlocked: true, committedWorkspaceDriftRejected: true });
    } finally { if (pending) await Promise.allSettled([pending]); }
  });
  await t.test("real HTTPS client replays a committed lost recovery seed response and validates exact public material", async tc => {
    const a = await scene(pool), mailbox = createMailbox(), config = { ...createTestConfig("http://127.0.0.1:1"), runtimeKey: a.key, runtimeSnapshots: true };
    const server = createPlatformServer({ config, pool, sendMail: mailbox.sendMail, fleetDispatchEnabled: true });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
    config.origin = origin; config.allowedOrigins.splice(0, 1, origin);
    await fixture.record("http-listener", { pid: process.pid, port });
    tc.after(async () => {
      await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
      await fixture.record("http-listener-cleanup", { pid: process.pid, port, closed: !server.listening });
    });
    const directory = await mkdtemp(join(fixture.evidenceDirectory, "tls-")), certPath = join(directory, "cert.pem"), keyPath = join(directory, "key.pem");
    tc.after(async () => { await rm(directory, { recursive: true, force: true }); await fixture.record("tls-directory-cleanup", { directory, absent: true }); });
    await fixture.command("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath]);
    const cert = await readFile(certPath), dispatcher = new Agent({ connect: { ca: cert } });
    tc.after(() => dispatcher.close());
    let mode = "normal";
    const requests: { path: string; body: string }[] = [];
    const tls = createSecureServer({ key: await readFile(keyPath), cert }, (request, response) => {
      void (async () => {
        const chunks: Buffer[] = []; for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString("utf8"), path = request.url!; requests.push({ path, body });
        if (mode === "stall") return;
        if (mode === "redirect") { response.writeHead(307, { location: origin }).end(); return; }
        if (mode === "oversize") { response.writeHead(200, { "content-type": "application/json" }).end(" ".repeat(262_145)); return; }
        const upstream = await fetch(origin + path, { method: "POST", headers: { authorization: request.headers.authorization ?? "", "content-type": "application/json" }, body });
        const value = await upstream.json() as Record<string, unknown>;
        if (mode === "drop") { mode = "normal"; response.destroy(); return; }
        if (mode === "hash") value.materialSha256 = "f".repeat(64);
        if (mode === "source" || mode === "time") {
          const metadata = value.metadata as FleetRecoverySeedDelivery["metadata"];
          if (mode === "source") metadata.sourcePublicationSha256 = "f".repeat(64);
          else metadata.provision.createdAt = a.child.createdAt;
          value.materialSha256 = encodeFleetRecoverySeedMetadata(metadata)!.digest;
        }
        response.writeHead(upstream.status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value));
      })().catch(() => response.destroy());
    });
    await new Promise<void>(resolve => tls.listen(0, "127.0.0.1", resolve));
    const tlsPort = (tls.address() as AddressInfo).port;
    await fixture.record("tls-listener", { pid: process.pid, port: tlsPort });
    tc.after(async () => {
      await new Promise<void>((resolve, reject) => { tls.close(error => error ? reject(error) : resolve()); tls.closeAllConnections(); });
      await fixture.record("tls-listener-cleanup", { pid: process.pid, port: tlsPort, closed: !tls.listening });
    });
    const fetchImpl: typeof fetch = (input, init) => fixtureFetch(String(input), { ...(init as Parameters<typeof fixtureFetch>[1]), dispatcher }) as unknown as Promise<Response>;
    const options = { platformOrigin: `https://127.0.0.1:${tlsPort}`, token: a.bearer, fetchImpl }, client = createFleetPlatformClient({ ...options, timeoutMs: 1_000 });
    const grant = await client.claim(a.grant.claimId);
    assert.deepEqual(grant, a.grant);
    assert.equal(grant.status === "claimed" && grant.credentialRevision, 7);
    const expected = { hostId: a.host.id, generation: a.host.generation, credentialRevision: a.grant.credentialRevision,
      leaseExpiresAt: a.grant.expiresAt, sourceClaimId: a.sourceGrant.claimId, sourceInputDigest: a.sourceGrant.inputDigest,
      sourceCommandDigest: a.pending.commandDigest, sourcePublicationSha256: a.pending.sourcePublicationSha256,
      workspaceSlug: a.sourceSeed.provision.workspaceSlug, publicOrigin: a.sourceSeed.provision.publicOrigin, createdAt: a.sourceSeed.provision.createdAt };
    const { kind: _kind, ...input } = a.input;
    mode = "drop";
    await assert.rejects(client.deliverRecoverySeed(a.child.id, input, expected), { code: "transport_failed", retryable: true });
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM momo_fleet_seeds WHERE job_id=$1", [a.child.id])).rows[0].count, 1);
    const [one, two] = await Promise.all([client.deliverRecoverySeed(a.child.id, input, expected), client.deliverRecoverySeed(a.child.id, input, expected)]);
    assert.deepEqual(one, two); assert.equal(one.metadata.provision.createdAt, a.sourceSeed.provision.createdAt);
    assert.deepEqual(createFleetProvisionCommand(a.sourceGrant, a.sourceSeed, { hostId: a.host.id, generation: a.host.generation,
      domain: new URL(a.sourceSeed.provision.publicOrigin).hostname.split('.').slice(1).join('.') }), a.command);
    for (const next of ["hash", "source", "time", "oversize", "redirect"]) {
      mode = next;
      await assert.rejects(client.deliverRecoverySeed(a.child.id, input, expected), { code: next === "redirect" ? "redirect_rejected" : "invalid_response" });
    }
    mode = "stall";
    await assert.rejects(createFleetPlatformClient({ ...options, timeoutMs: 100 }).deliverRecoverySeed(a.child.id, input, expected), { code: "deadline_exceeded" });
    mode = "normal";
    const beforeInvalid = requests.length;
    await assert.rejects(client.deliverRecoverySeed(a.child.id, { ...input, token: "extra" }, expected), { code: "invalid_request" });
    assert.equal(requests.length, beforeInvalid);
    await assert.rejects(client.acknowledgeSeed(a.child.id, { claimId: a.grant.claimId, inputDigest: a.grant.inputDigest, workspaceId: a.workspaceId,
      credentialRef: one.metadata.provision.credentialRef, bindingId: one.metadata.provision.bindingId }), { code: "http_failed" });
    const seedBodies = requests.filter(value => value.path.endsWith("/seed") && JSON.parse(value.body).kind === "recover_deliver").map(value => value.body);
    assert.equal(new Set(seedBodies).size, 1);
    assert.equal(JSON.stringify(requests).includes(one.token), false);
    await expireFleetSeeds(pool);
    const runtime = await fetch(origin + "/api/platform/v1/runtime/self", { headers: { authorization: `Bearer ${one.token}` } });
    assert.equal(runtime.status, 200);
    const old = await fetch(origin + "/api/platform/v1/runtime/self", { headers: { authorization: `Bearer ${a.sourceSeed.token}` } });
    assert.equal(old.status, 401);
    await fixture.record("https-recovery-seed", { metadata: one.metadata, materialSha256: one.materialSha256, claimCredentialRevision: 7,
      requestCount: requests.length, replayedSeedPayloadsIdentical: true, committedResponseDropped: true, concurrentReplay: true,
      sourceAndTimestampReplyDriftRejected: true, hashMismatchRejected: true, redirectRejected: true, oversizedReplyRejected: true, deadlineBounded: true,
      extraInputRejectedBeforeNetwork: true, originalProvisionCommandUnchanged: true, newRuntimeBearerAccepted: true, oldRuntimeBearerRejected: true,
      noAcknowledgementOrRuntimeReady: true, state: await state(pool, a.host.id) });
  });
  await fixture.record("report", { prerequisiteOnly: true, actualPostgreSql: true, actualHttpAndHttps: true,
    sourceCredentialRevisionDelivered: true, recoverySeedPrepared: true, noAcknowledgementOrRuntimeReady: true, hostOsContinuation: false });
});

test("background recovery seed cleanup revalidates live mutable authority without redelivery", { timeout: 60_000 }, async t => {
  const fixture = await createPendingObservationFixture(t.signal), { pool } = fixture;
  let server: ReturnType<typeof createPlatformServer> | undefined;
  t.after(async () => {
    try {
      if (server?.listening) {
        const port = (server.address() as AddressInfo).port;
        await new Promise<void>((resolve, reject) => { server!.close(error => error ? reject(error) : resolve()); server!.closeAllConnections(); });
        await fixture.record("http-listener-cleanup", { pid: process.pid, port, closed: !server.listening });
      }
    } finally { await fixture.close(); }
  });
  const config = { ...createTestConfig("http://127.0.0.1:1"), runtimeKey: randomBytes(32), runtimeSnapshots: true };
  server = createPlatformServer({ config, pool, sendMail: createMailbox().sendMail, fleetDispatchEnabled: true });
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
  config.origin = origin; config.allowedOrigins.splice(0, 1, origin);
  await fixture.record("http-listener", { pid: process.pid, port });
  t.diagnostic(`owned cleanup PostgreSQL ${fixture.containerId}; evidence ${fixture.evidenceDirectory}`);
  const runtimeStatus = async (token: string) => {
    const response = await fetch(`${origin}/api/platform/v1/runtime/self`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3_000) });
    await response.arrayBuffer();
    return response.status;
  };
  const authority = async (a: Awaited<ReturnType<typeof scene>>) => (await pool.query<{
    source: Record<string, unknown>; source_claim: Record<string, unknown>; recovery_claim: Record<string, unknown>;
    observation: Record<string, unknown>; seed: Record<string, unknown>; binding: Record<string, unknown>; source_binding: Record<string, unknown>;
    marker: string; seed_ttl_live: boolean; recovery_lease_live: boolean; source_lease_expired: boolean;
  }>(`SELECT to_jsonb(source) source,to_jsonb(source_claim) source_claim,to_jsonb(recovery_claim) recovery_claim,
      to_jsonb(observation) observation,to_jsonb(s) seed,to_jsonb(b) binding,to_jsonb(source_binding) source_binding,h.recovery_job_id marker,
      s.expires_at>clock_timestamp() seed_ttl_live,j.lease_expires_at>clock_timestamp() recovery_lease_live,
      source.lease_expires_at<=clock_timestamp() source_lease_expired
    FROM momo_fleet_seeds s JOIN momo_fleet_jobs j ON j.id=s.job_id JOIN momo_fleet_hosts h ON h.id=s.host_id
    JOIN momo_fleet_jobs source ON source.id=j.source_job_id JOIN momo_runtime_bindings b ON b.id=s.binding_id
    JOIN momo_fleet_seeds source_seed ON source_seed.job_id=source.id JOIN momo_runtime_bindings source_binding ON source_binding.id=source_seed.binding_id
    JOIN momo_fleet_pending_observations observation ON observation.source_job_id=source.id
    JOIN momo_fleet_claims source_claim ON source_claim.host_id=h.id AND source_claim.generation=h.generation AND source_claim.claim_id=observation.claim_id
    JOIN momo_fleet_claims recovery_claim ON recovery_claim.host_id=h.id AND recovery_claim.generation=h.generation AND recovery_claim.claim_id=s.claim_id
    WHERE s.job_id=$1`, [a.child.id])).rows[0]!;
  const healthy = await scene(pool), healthySeed = recovery(await deliverFleetSeed(pool, healthy.child.id, healthy.host, healthy.input, healthy.key));
  assert.equal(await expireFleetSeeds(pool), 1);
  const healthyBefore = await state(pool, healthy.host.id);

  for (const change of ["source-owner", "binding-version", "binding-origin", "source-binding-origin"] as const) await t.test(change, async () => {
    const a = await scene(pool), value = recovery(await deliverFleetSeed(pool, a.child.id, a.host, a.input, a.key));
    assert.equal(await expireFleetSeeds(pool), 1);
    const before = await authority(a), expected = structuredClone(before);
    assert.equal(before.seed_ttl_live, true); assert.equal(before.recovery_lease_live, true); assert.equal(before.source_lease_expired, true);
    assert.equal(before.source_claim.state, "granted"); assert.equal(before.recovery_claim.state, "granted");
    assert.equal(before.marker, a.source.id); assert.equal(before.binding.revoked_at, null);
    if (change === "source-owner") {
      expected.source.lease_owner = randomUUID();
      await pool.query("UPDATE momo_fleet_jobs SET lease_owner=$2 WHERE id=$1", [a.source.id, expected.source.lease_owner]);
    } else if (change === "binding-version") {
      expected.binding.authorization_version = Number(before.binding.authorization_version) + 1;
      await pool.query("UPDATE momo_runtime_bindings SET authorization_version=authorization_version+1 WHERE id=$1", [value.metadata.provision.bindingId]);
    } else if (change === "binding-origin") {
      expected.binding.origin = "https://changed.example.test";
      await pool.query("UPDATE momo_runtime_bindings SET origin=$2 WHERE id=$1", [value.metadata.provision.bindingId, expected.binding.origin]);
    } else {
      expected.source_binding.origin = "https://changed-source.example.test";
      await pool.query("UPDATE momo_runtime_bindings SET origin=$2 WHERE id=$1", [a.sourceSeed.provision.bindingId, expected.source_binding.origin]);
    }
    const drifted = await authority(a);
    assert.deepEqual(drifted, expected);
    assert.equal(await runtimeStatus(value.token), 200);
    const destroyed = await expireFleetSeeds(pool), after = await authority(a), oldBearerStatus = await runtimeStatus(value.token);
    await fixture.record(`background-${change}`, { before, drifted, after, destroyed, oldBearerStatus, redeliveryAfterMutation: false,
      state: await state(pool, a.host.id) });
    assert.equal(after.seed_ttl_live, true); assert.equal(after.recovery_lease_live, true);
    assert.equal(destroyed, 1);
    assert.equal(after.seed.state, "revoked"); assert.equal(after.seed.sealed_token, null); assert.ok(after.binding.revoked_at);
    assert.equal(oldBearerStatus, 401);
    for (const key of ["source", "source_claim", "recovery_claim", "observation", "marker"] as const) assert.deepEqual(after[key], drifted[key]);
    assert.equal((await pool.query("SELECT status FROM momo_workspaces WHERE id=$1", [a.workspaceId])).rows[0].status, "provisioning");
    assert.deepEqual(await state(pool, healthy.host.id), healthyBefore);
  });

  await t.test("preserves an unrelated replacement after original owner drift", async () => {
    const a = await scene(pool), value = recovery(await deliverFleetSeed(pool, a.child.id, a.host, a.input, a.key));
    assert.equal(await expireFleetSeeds(pool), 1);
    await pool.query("UPDATE momo_fleet_jobs SET lease_owner=$2 WHERE id=$1", [a.source.id, randomUUID()]);
    const replacement = await transaction(pool, db => bindWorkspaceRuntime(db, { kind: "operator", id: a.actor }, a.workspaceId, value.metadata.provision.publicOrigin));
    const before = (await pool.query("SELECT * FROM momo_runtime_bindings WHERE id=$1", [replacement.bindingId])).rows[0];
    assert.equal(await expireFleetSeeds(pool), 1);
    const after = await authority(a), replacementAfter = (await pool.query("SELECT * FROM momo_runtime_bindings WHERE id=$1", [replacement.bindingId])).rows[0];
    const oldBearerStatus = await runtimeStatus(value.token), replacementBearerStatus = await runtimeStatus(replacement.token);
    await fixture.record("background-replacement", { before, replacementAfter, after, oldBearerStatus, replacementBearerStatus,
      redeliveryAfterMutation: false, state: await state(pool, a.host.id) });
    assert.equal(after.seed_ttl_live, true); assert.equal(after.recovery_lease_live, true);
    assert.equal(after.seed.state, "revoked"); assert.equal(after.seed.sealed_token, null);
    assert.deepEqual(replacementAfter, before); assert.equal(oldBearerStatus, 401); assert.equal(replacementBearerStatus, 200);
  });

  await t.test("preserves healthy recovery material through repeated background passes", async () => {
    assert.equal(await expireFleetSeeds(pool), 0); assert.equal(await expireFleetSeeds(pool), 0);
    assert.deepEqual(await state(pool, healthy.host.id), healthyBefore);
    assert.equal((await authority(healthy)).seed_ttl_live, true);
    assert.equal(await runtimeStatus(healthySeed.token), 200);
    await fixture.record("background-healthy", { unchanged: true, state: healthyBefore, bearerStatus: 200 });
  });
});
