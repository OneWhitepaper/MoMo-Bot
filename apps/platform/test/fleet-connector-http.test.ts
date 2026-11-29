import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { promisify } from "node:util";
import { fleetClaimPath, fleetEventsPath } from "../../../packages/platform-contracts/src/fleet.ts";
import { createFleetConnector, initialFleetConnectorCheckpoint } from "../../../server/fleet-connector.ts";
import { openFleetConnectorStore } from "../../../server/fleet-connector-store.ts";
import { appendFleetCheckpoint, createFleetJournalRecord, serializeFleetJournalRecord, transitionFleetJournal } from "../../../server/fleet-journal-record.ts";
import { createFleetJournalSocketClient, createFleetJournalSocketHandler } from "../../../server/fleet-journal-socket.ts";
import { createFleetPlatformClient } from "../../../server/fleet-platform-client.ts";
import { fixtureAccountWorkspace, fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";

const exec = promisify(execFile);
const jobsPath = "/api/platform/v1/operations/fleet/jobs";

async function listen(scope: AsyncDisposableStack, server: Server, target: string | number) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    const ready = () => { server.off("error", reject); resolve(); };
    if (typeof target === "string") server.listen(target, ready);
    else server.listen(target, "127.0.0.1", ready);
  });
  scope.defer(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
}

test("Fleet connector reopens the operation after committed claim and receipt responses are lost", { timeout: 45_000 }, async t => {
  await using resources = new AsyncDisposableStack();
  const platform = await startRuntimePlatformFixture({ fleetDispatchEnabled: true });
  resources.defer(() => platform.close());
  const root = await mkdtemp(join(await realpath(tmpdir()), "momo-fc-"));
  resources.defer(() => rm(root, { recursive: true, force: true }));
  const state = join(root, "connector"), socketPath = join(root, "journal.sock"), journalPath = join(root, "record.json");
  await mkdir(state, { mode: 0o700 });
  const [operator, owner] = await Promise.all([platform.login("fleet-connector-operator@example.test"), platform.login("fleet-connector-owner@example.test")]);
  const workspace = await fixtureAccountWorkspace(platform, owner.cookie, "Fleet connector fixture");
  const identity = { hostId: randomUUID(), generation: randomUUID() };
  const token = `momo_fleet_host_${randomBytes(32).toString("base64url")}`;
  await platform.pool.query("INSERT INTO momo_platform_operators(user_id) VALUES($1)", [operator.userId]);
  await platform.pool.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash)
    VALUES($1,$2,'connector-fixture','connector-fleet.example.test','arm64',$3)`, [identity.hostId, identity.generation, createHash("sha256").update(token).digest("hex")]);
  await platform.pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [workspace.id]);
  await platform.pool.query("INSERT INTO momo_fleet_assignments(workspace_id,organization_id,host_id,slug) VALUES($1,$2,$3,$4)", [workspace.id, workspace.organizationId, identity.hostId, workspace.slug]);
  const input = { hostId: identity.hostId, requestId: randomUUID(), workspaceIds: [workspace.id], action: "suspend", expectedRevision: 1 };
  const registered = await platform.request(jobsPath, fixtureJson(input, { cookie: operator.cookie }));
  assert.equal(registered.status, 202);
  const { job } = await registered.json();
  const jobId: string = job.id;
  assert.equal(job.status, "queued");
  const following = await platform.request(jobsPath, fixtureJson({ ...input, requestId: randomUUID() }, { cookie: operator.cookie }));
  assert.equal(following.status, 202);
  const followingId: string = (await following.json()).job.id;

  const keyPath = join(root, "tls.key"), certPath = join(root, "tls.pem");
  await exec("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext",
    "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { timeout: 10_000 });
  const cert = await readFile(certPath);
  const priorCAs = getCACertificates("default");
  setDefaultCACertificates([...priorCAs, cert.toString("utf8")]);
  resources.defer(() => setDefaultCACertificates(priorCAs));
  const observed: { path: string; body: string; result: { status: string; replay?: boolean }; dropped: boolean }[] = [];
  let dropClaim = true, dropTerminal = true;
  const tls = createTlsServer({ key: await readFile(keyPath), cert }, (req, res) => {
    void (async () => {
      const path = req.url;
      if (req.method !== "POST" || (path !== fleetClaimPath && path !== fleetEventsPath)) { req.resume(); res.writeHead(404).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      const response = await fetch(platform.platformOrigin + path, { method: "POST", redirect: "error", headers: {
        "content-type": "application/json", authorization: req.headers.authorization ?? "",
      }, body, signal: AbortSignal.timeout(3_000) });
      const raw = await response.text(), result = JSON.parse(raw);
      const drop = response.ok && (path === fleetClaimPath && dropClaim && result.status === "claimed"
        || path === fleetEventsPath && dropTerminal && JSON.parse(body).kind === "succeeded");
      observed.push({ path, body, result: { status: result.status, replay: result.replay }, dropped: drop });
      if (drop) {
        if (path === fleetClaimPath) dropClaim = false; else dropTerminal = false;
        res.destroy();
      } else res.writeHead(response.status, { "content-type": "application/json" }).end(raw);
    })().catch(() => { if (!res.destroyed) res.writeHead(502).end(); });
  });
  await listen(resources, tls, 0);
  const tlsPort = (tls.address() as AddressInfo).port;
  const platformOrigin = `https://127.0.0.1:${tlsPort}`;
  const machine = createFleetPlatformClient({ platformOrigin, token });

  let submissions = 0;
  const journal = createServer(createFleetJournalSocketHandler(identity, {
    async activeOperation() { return null; },
    async read(operationId) {
      assert.equal(operationId, jobId);
      try { return await readFile(journalPath, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    },
    async submit({ command }) {
      submissions++;
      assert.equal(command.operationId, jobId);
      const checkpoint = { phase: "stop_unit", workspaceId: workspace.id, at: new Date().toISOString() };
      let record = transitionFleetJournal(createFleetJournalRecord(command), "running", null);
      record = appendFleetCheckpoint(record, { ...checkpoint, sequence: 1, outcome: "started" });
      record = appendFleetCheckpoint(record, { ...checkpoint, sequence: 2, outcome: "confirmed" });
      await writeFile(journalPath, serializeFleetJournalRecord(transitionFleetJournal(record, "succeeded", null)), { mode: 0o600, flag: "wx", flush: true });
    },
  }));
  await listen(resources, journal, socketPath);
  await chmod(socketPath, 0o660);
  const { uid: agentUid, gid: operatorGid } = await stat(socketPath);
  const client = createFleetJournalSocketClient({ socketPath, agentUid, operatorGid, identity });
  await (await openFleetConnectorStore(state)).write(initialFleetConnectorCheckpoint(identity));
  const step = async () => (createFleetConnector({ identity, store: await openFleetConnectorStore(state), platform: machine, journal: client })).step();
  await assert.rejects(step, { name: "FleetPlatformError", code: "transport_failed" });
  assert.deepEqual(observed.map(({ path, result, dropped }) => [path, result.status, dropped]), [[fleetClaimPath, "claimed", true]]);
  assert.equal(await step(), "leased");
  assert.equal(await step(), "submitted");
  assert.equal(await step(), "receipt_sent");
  assert.equal(await step(), "receipt_sent");
  await assert.rejects(step, { name: "FleetPlatformError", code: "transport_failed" });
  assert.equal(await step(), "receipt_sent");
  assert.equal(await step(), "waiting_for_finalization");
  assert.equal(submissions, 1);
  assert.equal(observed.length, 6);
  const [claimBefore, claimAfter,,, receiptBefore, receiptAfter] = observed;
  assert.equal(claimBefore.body, claimAfter.body);
  assert.equal(claimBefore.dropped, true);
  assert.equal(receiptBefore.body, receiptAfter.body);
  assert.equal(receiptBefore.dropped, true);
  assert.equal(receiptAfter.result.replay, true);
  const { rows: [record] } = await platform.pool.query(`SELECT j.status,j.phase,w.status AS workspace, h.recovery_job_id,
    (SELECT status FROM momo_fleet_jobs WHERE id=$3) AS following,
    (SELECT array_agg(payload->>'kind' ORDER BY sequence) FROM momo_fleet_events WHERE job_id=j.id) AS receipts
    FROM momo_fleet_jobs j JOIN momo_workspaces w ON w.id=$2 JOIN momo_fleet_hosts h ON h.id=j.host_id WHERE j.id=$1`, [jobId, workspace.id, followingId]);
  assert.deepEqual(record, { status: "recovering", phase: "host_confirmed", workspace: "running", recovery_job_id: jobId, following: "queued",
    receipts: ["progress", "progress", "succeeded"] });
  assert.doesNotMatch(await readFile(join(state, "dispatch.json"), "utf8"), /momo_fleet_host_/u);
  await platform.recordEvidence({ event: "fleet_connector_replay", jobId, followingId, tlsPort, submissions, lostCommittedClaim: true, lostCommittedReceipt: true, ...record });
  t.diagnostic(`owned connector fixture evidence ${platform.evidenceDirectory}`);
});
