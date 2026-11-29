import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Agent, fetch as fixtureFetch } from "undici";
import { createFleetPlatformClient } from "../../../server/fleet-platform-client.ts";
import { createFleetProvisionCommand } from "../../../server/fleet-provision-command.ts";
import { transaction } from "../src/database.ts";
import { enqueueFleetJob } from "../src/fleet-jobs.ts";
import { startRuntimePlatformFixture } from "./runtime-fixture.ts";

const exec = promisify(execFile);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

test("Fleet host client replays TLS seed delivery and ack after committed response loss", { timeout: 60_000 }, async t => {
  const fixture = await startRuntimePlatformFixture({ fleetDispatchEnabled: true, runtimeSnapshots: true });
  t.after(() => fixture.close());
  const directory = await mkdtemp(join(tmpdir(), "momo-fleet-seed-client-tls-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
    await fixture.recordEvidence({ event: "tls_fixture_directory_removed", directory });
  });
  const keyPath = join(directory, "key.pem"), certPath = join(directory, "cert.pem");
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { timeout: 10_000 });
  const cert = await readFile(certPath);
  const dispatcher = new Agent({ connect: { ca: cert } });
  t.after(() => dispatcher.close());
  const requests: { path: string; body: string }[] = [];
  let dropDeliver = true, dropAck = true;
  const tls = createServer({ key: await readFile(keyPath), cert }, (req, res) => {
    void (async () => {
      const path = req.url ?? "";
      if (req.method !== "POST" || !/^\/api\/platform\/v1\/internal\/fleet\/(claim|jobs\/[a-f0-9-]{36}\/seed)$/u.test(path)) {
        res.writeHead(404).end(); return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.byteLength;
        if (size > 4_096) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ path, body });
      const upstream = await fetch(fixture.platformOrigin + path, { method: "POST", redirect: "manual",
        headers: { authorization: req.headers.authorization ?? "", "content-type": "application/json" }, body,
        signal: AbortSignal.timeout(8_000) });
      const bytes = Buffer.from(await upstream.arrayBuffer());
      const kind = JSON.parse(body).kind;
      if (upstream.status === 200 && (kind === "deliver" && dropDeliver || kind === "ack" && dropAck)) {
        if (kind === "deliver") dropDeliver = false;
        else dropAck = false;
        await fixture.recordEvidence({ event: "tls_seed_committed_response_dropped", kind, status: upstream.status });
        res.destroy(); return;
      }
      res.writeHead(upstream.status, { "content-type": "application/json", "cache-control": "no-store" }).end(bytes);
    })().catch(() => { res.destroy(); });
  });
  t.after(async () => {
    const port = (tls.address() as AddressInfo | null)?.port;
    await new Promise<void>((resolve, reject) => {
      tls.close(error => !error || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING" ? resolve() : reject(error));
      tls.closeAllConnections();
    });
    await fixture.recordEvidence({ event: "tls_listener_closed", pid: process.pid, port });
  });
  await new Promise<void>((resolve, reject) => {
    tls.once("error", reject);
    tls.listen(0, "127.0.0.1", () => { tls.off("error", reject); resolve(); });
  });
  const origin = `https://127.0.0.1:${(tls.address() as AddressInfo).port}`;
  await fixture.recordEvidence({ event: "tls_listener_started", pid: process.pid, port: (tls.address() as AddressInfo).port });
  const actor = await fixture.login("fleet-seed-client@example.test");
  const hostId = randomUUID(), generation = randomUUID(), workspaceId = randomUUID(), organizationId = randomUUID();
  const hostToken = `momo_fleet_host_${randomBytes(32).toString("base64url")}`;
  await transaction(fixture.pool, async db => {
    await db.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [actor.userId]);
    await db.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
      VALUES($1,$2,'client-host','client.example.test','arm64',$3)`, [hostId, generation, sha256(hostToken)]);
    await db.query("INSERT INTO momo_organizations(id,name) VALUES($1,'Client fixture')", [organizationId]);
    await db.query("INSERT INTO momo_workspaces(id,organization_id,name,slug,status) VALUES($1,$2,'Client alpha','alpha','registered')", [workspaceId, organizationId]);
    await db.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,'alpha')", [workspaceId, organizationId, hostId]);
  });
  const release = { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "fixture", architecture: "arm64", sha256: "b".repeat(64),
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz", bytes: 1, dataSchema: 1, readableSchemas: [1] };
  const job = await enqueueFleetJob(fixture.pool, actor.userId, { requestId: randomUUID(), hostId, workspaceIds: [workspaceId],
    expectedRevision: 1, action: "provision", release });
  const client = createFleetPlatformClient({ platformOrigin: origin, token: hostToken,
    fetchImpl: (input, init) => fixtureFetch(String(input), { ...(init as Parameters<typeof fixtureFetch>[1]), dispatcher }) as unknown as Promise<Response> });
  const claimId = randomUUID();
  const grant = await client.claim(claimId);
  assert.equal(grant.status, "claimed");
  if (grant.status !== "claimed") throw new Error("Fixture grant missing.");
  const input = { claimId, inputDigest: grant.inputDigest, workspaceId };
  await assert.rejects(client.deliverSeed(job.id, input), { code: "transport_failed", retryable: true });
  const delivery = await client.deliverSeed(job.id, input);
  const repeated = await client.deliverSeed(job.id, { workspaceId, inputDigest: grant.inputDigest, claimId });
  assert.deepEqual(repeated, delivery);
  assert.equal(delivery.provision.workspaceId, workspaceId);
  assert.equal(delivery.provision.workspaceSlug, "alpha");
  assert.equal(delivery.provision.publicOrigin, "https://alpha.client.example.test");
  assert.equal(delivery.provision.createdAt, (await fixture.pool.query("SELECT created_at FROM momo_fleet_jobs WHERE id=$1", [job.id])).rows[0].created_at.toISOString());
  const command = createFleetProvisionCommand(grant, delivery, { hostId, generation, domain: "client.example.test" });
  assert.equal(command.operationId, job.id); assert.equal(command.workspaceIds[0], workspaceId);
  assert.equal(command.workspaceSlug, "alpha"); assert.equal(command.createdAt, delivery.provision.createdAt);
  assert.equal(command.seedRef, delivery.provision.credentialRef); assert.equal(JSON.stringify(command).includes(delivery.token), false);
  const seedRows = await fixture.pool.query("SELECT id,state,sealed_token FROM momo_fleet_seeds WHERE job_id=$1", [job.id]);
  assert.equal(seedRows.rows.length, 1);
  assert.equal(seedRows.rows[0].state, "pending");
  assert.equal(seedRows.rows[0].sealed_token.includes(delivery.token), false);
  assert.equal((await fixture.pool.query("SELECT count(*)::int AS total FROM momo_runtime_bindings WHERE workspace_id=$1", [workspaceId])).rows[0].total, 1);
  const ack = { ...input, bindingId: delivery.provision.bindingId, credentialRef: delivery.provision.credentialRef };
  await assert.rejects(client.acknowledgeSeed(job.id, ack), { code: "transport_failed", retryable: true });
  assert.deepEqual(await client.acknowledgeSeed(job.id, ack), { status: "acknowledged", credentialRef: delivery.provision.credentialRef });
  assert.deepEqual(await client.acknowledgeSeed(job.id, ack), { status: "acknowledged", credentialRef: delivery.provision.credentialRef });
  await assert.rejects(client.deliverSeed(job.id, input), { code: "http_failed", retryable: false });
  assert.deepEqual((await fixture.pool.query("SELECT state,sealed_token FROM momo_fleet_seeds WHERE job_id=$1", [job.id])).rows,
    [{ state: "acknowledged", sealed_token: null }]);
  assert.equal((await fixture.pool.query("SELECT status FROM momo_workspaces WHERE id=$1", [workspaceId])).rows[0].status, "provisioning");
  const seedRequests = requests.filter(row => row.path.endsWith("/seed"));
  const deliveries = seedRequests.filter(row => JSON.parse(row.body).kind === "deliver");
  const acknowledgements = seedRequests.filter(row => JSON.parse(row.body).kind === "ack");
  assert.equal(new Set(deliveries.map(row => row.body)).size, 1);
  assert.equal(new Set(acknowledgements.map(row => row.body)).size, 1);
  assert.equal(JSON.stringify(requests).includes(delivery.token), false);
  await fixture.recordEvidence({ event: "fleet_seed_client_tls_workflow", deliveryRequests: deliveries.length,
    ackRequests: acknowledgements.length, bindingCount: 1, ciphertextDestroyed: true, replayedPayloadsIdentical: true,
    lifecycle: "provisioning", registrationToHostCommand: true, createdAtMatchesJob: true, realInstallation: false });
  t.diagnostic(`owned seed client TLS fixture evidence ${fixture.evidenceDirectory}`);
});
