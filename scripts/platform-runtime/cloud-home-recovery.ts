import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { exerciseCredentialRecovery } from "../../apps/platform/test/runtime-fixture.ts";
import { registerCloudHome, setCloudHomeAssignment } from "../../apps/platform/src/cloud-home-machines.ts";
import { cloudHomeSubject } from "../../apps/platform/src/cloud-home-authority.ts";
import { ensureRuntimeCredential } from "../../apps/platform/src/runtime-credentials.ts";
import type { CloudHomeFixture } from "./cloud-home-fixture.ts";
import { cloudPidAbsent } from "./cloud-home-cleanup.ts";
const execute = promisify(execFile), root = fileURLToPath(new URL("../../", import.meta.url));
type Fixture = Omit<CloudHomeFixture, "runAcceptance">;
export async function runCloudRecovery(f: Fixture) {
  await f.pauseWorker();
  const results: unknown[] = [];
  async function subject(label: string) {
    const org = await f.accountRequest("/api/platform/v1/organizations", { method: "POST", headers: { cookie: f.owner.cookie, "content-type": "application/json" }, body: JSON.stringify({ name: `Recovery ${label}` }) });
    assert.equal(org.status, 201); const organizationId = (await org.json()).organization.id;
    const machineId = `recovery-${label}`, machineToken = `mch_${randomBytes(32).toString("base64url")}`, bootstrapSecret = randomBytes(32).toString("base64url");
    f.secrets.push(machineToken, bootstrapSecret);
    await registerCloudHome(f.pool, { machineId, role: "team", publicOrigin: `https://${machineId}.homes.example.test`, organizationId, teamId: machineId, machineToken, bootstrapSecret }, f.runtimeKey, { zone: "homes.example.test" });
    const record = (await f.pool.query("SELECT * FROM momo_cloud_homes WHERE machine_id=$1", [machineId])).rows[0];
    const nativeAccount = await f.gateway.createAccount(randomUUID(), record.billing_account_id);
    await f.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [record.billing_account_id, nativeAccount.walletId]); await f.native.fundWallet(record.billing_account_id, "1000000");
    await setCloudHomeAssignment(f.pool, { machineId, expectedGeneration: 1, expectedModelEpoch: 1, assignment: f.assignment }, f.gateway);
    const fresh = (await f.pool.query("SELECT * FROM momo_cloud_homes WHERE machine_id=$1", [machineId])).rows[0];
    return { subject: cloudHomeSubject(fresh), accountId: fresh.billing_account_id as string };
  }
  try {
    for (const failAfter of ["create-response", "create-commit", "deliver", "persist-ciphertext", "acknowledge", "acknowledge-commit", "expired-delivery"] as const) {
      await f.writeEvidence("progress.json", { phase: "worker-recovery", failAfter });
      const phases: string[] = [], binding = await subject(failAfter);
      const result = await exerciseCredentialRecovery({ failAfter, phases, async createFixture() { return { ...binding, pool: f.pool, gateway: f.gateway, native: f.native, secretKey: f.runtimeKey,
        async recordEvidence(value) { results.push(value); }, async close() {} }; } });
      assert.equal(result.status, "ready"); assert.equal(result.activeKeys, 1); assert.equal(result.nativeKeys, failAfter === "expired-delivery" ? 2 : 1); assert.ok(result.encrypted && result.deliveryAcknowledged);
      results.push({ fault: failAfter, ...result });
      await f.pool.query("DROP FUNCTION IF EXISTS runtime_fixture_persist_fault()"); await f.pool.query("DROP FUNCTION IF EXISTS runtime_fixture_create_fault()");
    }
    const binding = await subject("process-death"); await ensureRuntimeCredential(f.pool, f.gateway, binding.subject);
    const target = (await f.pool.query("SELECT id,operation_id FROM momo_runtime_credentials WHERE cloud_home_binding_id=$1 AND status='pending'", [binding.subject.bindingId])).rows[0]; assert.ok(target);
    const script = `import{Pool}from'pg';import{setTimeout as delay}from'node:timers/promises';import{createNewApiGateway}from'./src/new-api-gateway.ts';import{createRuntimeJobWorker}from'./src/runtime-jobs.ts';const i=JSON.parse(process.env.CLOUD_WORKER_FIXTURE);const p=new Pool({connectionString:i.databaseUrl});const n=createNewApiGateway({origin:i.origin,serviceCredential:i.credential});const g=i.phase==='create'?{...n,async createKey(a,r){const key=await n.createKey(a,r);if(a===i.accountId){console.log(JSON.stringify({pid:process.pid}));process.exit(24)}return key}}:i.phase==='persist'?{...n,async acknowledgeKey(o,c){if(o===i.operationId){console.log(JSON.stringify({pid:process.pid}));process.exit(25)}return n.acknowledgeKey(o,c)}}:n;try{const worker=createRuntimeJobWorker({pool:p,gateway:g,secretKey:Buffer.from(i.key,'base64url')});for(let x=0;x<(i.phase==='normal'?1:50);x++){await worker.runOnce();if(i.phase!=='normal')await delay(100)}console.log(JSON.stringify({pid:process.pid}))}finally{await p.end()}`;
    const parameters = { databaseUrl: f.pool.options.connectionString, origin: f.native.managementOrigin, credential: f.native.serviceCredential, key: f.runtimeKey.toString("base64url"), accountId: binding.accountId, operationId: target.operation_id };
    async function run(phase: string) { return execute(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { cwd: join(root, "apps/platform"), env: { PATH: process.env.PATH, CLOUD_WORKER_FIXTURE: JSON.stringify({ ...parameters, phase }) }, timeout: 20_000 }); }
    const pids: number[] = [];
    for (const [phase, expected] of [["create", 24], ["persist", 25]] as const) {
      try { await run(phase); assert.fail("Expected owned worker process death"); }
      catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === expected && "stdout" in error && typeof error.stdout === "string")) {
          await f.writeEvidence("worker-process-failure.json", { phase, expected, observed: error && typeof error === "object" && "code" in error ? error.code : "returned_without_exit", target,
            jobs: (await f.pool.query("SELECT kind,attempts,last_error,completed_at,lease_until,next_attempt_at FROM momo_runtime_jobs WHERE credential_id=$1", [target.id])).rows });
          throw new Error("Owned worker did not stop at the selected credential phase");
        }
        pids.push(JSON.parse(error.stdout).pid);
      }
      await f.pool.query("UPDATE momo_runtime_jobs SET lease_until=clock_timestamp()-interval '1 second',next_attempt_at=clock_timestamp() WHERE completed_at IS NULL AND credential_id=$1", [target.id]);
    }
    const row = (await f.pool.query("SELECT status,sealed_key IS NOT NULL AS encrypted,operation_id FROM momo_runtime_credentials WHERE cloud_home_binding_id=$1", [binding.subject.bindingId])).rows[0];
    assert.equal(row.status, "delivered"); assert.equal(row.encrypted, true); assert.notEqual((await f.gateway.readOperation(row.operation_id))?.deliveryStatus, "acknowledged");
    const recovery = await Promise.all([run("normal"), run("normal")]); pids.push(...recovery.map(value => JSON.parse(value.stdout).pid)); assert.equal(new Set(pids).size, 4);
    assert.equal((await f.gateway.listKeys(binding.accountId)).items.length, 1); assert.equal((await f.gateway.readOperation(row.operation_id))?.deliveryStatus, "acknowledged");
    for (const pid of pids) { f.trackProcess(pid); assert.ok(cloudPidAbsent(pid), "Owned worker PID absence could not be confirmed"); }
    results.push({ fault: "process-death", processes: pids, nativeKeys: 1, encryptedBeforeAck: true, competingWorkersRecovered: true });
    await f.writeEvidence("worker-recovery.json", results);
  } finally { f.resumeWorker(); }
  return { faultCases: 7, processDeathCases: 2, competingWorkers: 2 };
}
