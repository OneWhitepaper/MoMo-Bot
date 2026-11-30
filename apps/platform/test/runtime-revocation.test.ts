import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { transaction } from "../src/database.ts";
import { resolveModelSubject, setModelAssignment } from "../src/model-access.ts";
import { NewApiGatewayError } from "../src/new-api-gateway.ts";
import type { NewApiGateway } from "../src/new-api-gateway.ts";
import { ensureRuntimeCredential, ensureWorkspaceModelBearer, readWorkspaceModelBearer, withRuntimeKey } from "../src/runtime-credentials.ts";
import { createRuntimeJobWorker } from "../src/runtime-jobs.ts";
import { replaceWorkspaceEntitlementSource, revokeWorkspaceAccess } from "../src/workspace-access.ts";
import { createRuntimeCredentialFixture } from "./runtime-fixture.ts";

const exec = promisify(execFile);
type Fixture = Awaited<ReturnType<typeof createRuntimeCredentialFixture>>;
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
async function ready(f: Fixture, gateway: NewApiGateway = f.gateway) {
  for (let i = 0; i < 8; i++) {
    const result = await ensureRuntimeCredential(f.pool, gateway, f.subject);
    if (result.status === "ready") return result.credentialId;
    await createRuntimeJobWorker({ pool: f.pool, gateway, secretKey: f.secretKey }).runOnce();
    await f.pool.query("UPDATE momo_runtime_jobs SET next_attempt_at = clock_timestamp() WHERE completed_at IS NULL");
  }
  throw new Error("Fixture credential did not become ready.");
}
async function bearer(f: Fixture) {
  assert.equal((await ensureWorkspaceModelBearer({ pool: f.pool, gateway: f.gateway, secretKey: f.secretKey, subject: f.subject })).status, "ready");
  const value = await transaction(f.pool, client => readWorkspaceModelBearer(client, { subject: f.subject, secretKey: f.secretKey, now: new Date() }));
  assert.ok(value);
  return value;
}
async function directGrant(f: Fixture, expiresAt: Date | null) {
  const previous = (await f.pool.query("SELECT id FROM momo_product_entitlement_sources WHERE kind='direct_operator' AND id=$1 AND revoked_at IS NULL",[f.subject.workspaceId])).rowCount ? f.subject.workspaceId : null;
  return transaction(f.pool, client => replaceWorkspaceEntitlementSource(client, { workspaceId: f.subject.workspaceId, sourceKind: "direct_operator", previousSourceId: previous,
    nextSource: expiresAt ? { id: f.subject.workspaceId, grants: [{ feature: "managedModels", expiresAt }] } : null,
    actor: { kind: "operator", id: "runtime-test" }, now: new Date() }));
}
async function checkDenied(run: Promise<unknown>) { await assert.rejects(run, error => error instanceof Error && "code" in error && error.code === "invalid_model_bearer"); }

test("workspace bearer recovery binds the selected credential and releases SQL locks before native use", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  await ready(f);
  const original = await bearer(f);
  assert.deepEqual(await bearer(f), original);
  const mismatched = { ...f.subject, workspaceId: randomUUID() };
  assert.equal((await ensureRuntimeCredential(f.pool, f.gateway, mismatched)).status, "pending");
  assert.equal(await transaction(f.pool, client => readWorkspaceModelBearer(client, { subject: mismatched, secretKey: f.secretKey, now: new Date() })), null);
  assert.equal((await f.pool.query("SELECT status FROM momo_runtime_credentials WHERE id=$1", [original.credentialId])).rows[0].status, "ready");
  await checkDenied(resolveModelSubject(f.pool, original.token, { kind: "workspace", slug: f.workspace.slug }));
  await f.pool.query("UPDATE momo_workspaces SET status = 'running' WHERE id=$1", [f.workspace.id]);
  const authorization = await resolveModelSubject(f.pool, original.token, { kind: "workspace", slug: f.workspace.slug });
  assert.equal(authorization.bearerId, original.bearerId);
  let called = false;
  await withRuntimeKey({ pool: f.pool, secretKey: f.secretKey, authorization, run: async secret => {
    assert.match(secret, /^sk-/);
    await transaction(f.pool, async client => { await client.query("SELECT id FROM momo_organizations WHERE id=$1 FOR UPDATE NOWAIT", [f.subject.organizationId]); });
    called = true;
  } });
  assert.ok(called);
  await f.pool.query("UPDATE momo_model_bearers SET revoked_at=clock_timestamp() WHERE id=$1", [original.bearerId]);
  const replacement = await bearer(f);
  assert.notEqual(replacement.bearerId, original.bearerId);
  await checkDenied(withRuntimeKey({ pool: f.pool, secretKey: f.secretKey, authorization, run: async () => assert.fail("Old authorization selected a replacement bearer") }));
  const next = await resolveModelSubject(f.pool, replacement.token, { kind: "workspace", slug: f.workspace.slug });
  await setModelAssignment(f.pool, { workspaceId: f.workspace.id }, { ...next.assignment, credentialQuota: "9000" });
  await checkDenied(withRuntimeKey({ pool: f.pool, secretKey: f.secretKey, authorization: next, run: async () => assert.fail("Old assignment was usable") }));
  await ready(f);
  assert.notEqual((await bearer(f)).credentialId, original.credentialId);
  const stored = (await f.pool.query<{ sealed_value: string; token_hash: string }>("SELECT sealed_value,token_hash FROM momo_model_bearers WHERE id=$1", [replacement.bearerId])).rows[0];
  assert.ok(!stored.sealed_value.includes(replacement.token)); assert.match(stored.token_hash, /^[a-f0-9]{64}$/);
  await f.recordEvidence({ event: "workspace_bearer_binding_checks", callbackUnlocked: called, replacementRejectedOldAuthorization: true });
});

test("shortened authority cannot resurrect before worker and overlapping sources retain access", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  const id = await ready(f);
  const original = await bearer(f);
  const softwareId = randomUUID();
  await transaction(f.pool, client => replaceWorkspaceEntitlementSource(client, { workspaceId: f.workspace.id, sourceKind: "software_plan", previousSourceId: null,
    nextSource: { id: softwareId, grants: [{ feature: "managedModels", expiresAt: new Date(Date.now()+7_200_000) }] }, actor: { kind: "operator", id: "runtime-test" }, now: new Date() }));
  await directGrant(f, null);
  assert.equal((await ensureRuntimeCredential(f.pool, f.gateway, f.subject)).status, "ready");
  assert.equal((await bearer(f)).credentialId, id);
  await transaction(f.pool, client => replaceWorkspaceEntitlementSource(client, { workspaceId: f.workspace.id, sourceKind: "software_plan", previousSourceId: softwareId,
    nextSource: { id: randomUUID(), grants: [{ feature: "managedModels", expiresAt: new Date(Date.now()+1200) }] }, actor: { kind: "operator", id: "runtime-test" }, now: new Date() }));
  await delay(1400);
  await directGrant(f, new Date(Date.now()+3_600_000));
  assert.equal(await transaction(f.pool, client => readWorkspaceModelBearer(client, { subject: f.subject, secretKey: f.secretKey, now: new Date() })), null);
  assert.equal((await ensureRuntimeCredential(f.pool, f.gateway, f.subject)).status, "pending");
  assert.notEqual(await ready(f), original.credentialId);
  const cutoff = (await f.pool.query<{ authority_expires_at: Date; expires_at: Date }>("SELECT authority_expires_at,expires_at FROM momo_runtime_credentials WHERE id=$1", [id])).rows[0];
  assert.ok(cutoff.authority_expires_at < cutoff.expires_at);
  await f.recordEvidence({ event: "source_union_and_nonresurrection", oldCredential: id, unionRetained: true });
});

test("idle worker retries revoke 503 and destroys ciphertext only after native confirmation", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  const id = await ready(f); await bearer(f);
  let revocations = 0;
  const gateway: NewApiGateway = { ...f.gateway, async revokeKey(account, key) { if (++revocations === 1) throw new NewApiGatewayError("revocation_pending"); return f.gateway.revokeKey(account, key); } };
  await directGrant(f, new Date(Date.now()+1100));
  await delay(1200);
  const worker = createRuntimeJobWorker({ pool: f.pool, gateway, secretKey: f.secretKey });
  await worker.runOnce();
  const pending = (await f.pool.query("SELECT status,sealed_key IS NOT NULL AS has_secret FROM momo_runtime_credentials WHERE id=$1", [id])).rows[0];
  assert.deepEqual(pending, { status: "revoking", has_secret: true });
  const stop = worker.start(); t.after(stop);
  for (let i=0;i<20;i++) { if ((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE id=$1 AND status='revoked' AND sealed_key IS NULL", [id])).rowCount) break; await delay(250); }
  stop();
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE id=$1 AND status='revoked' AND sealed_key IS NULL", [id])).rowCount,1);
  assert.equal(revocations, 2);
  assert.equal((await f.gateway.listKeys(f.accountId)).items.filter(key=>key.status === "active").length, 0);
  await f.recordEvidence({ event: "idle_expiry_cleanup", revocations, confirmed: true });
});

test("revoke during blocked create reconciles the original operation after assignment changes", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  await ensureRuntimeCredential(f.pool, f.gateway, f.subject);
  const reached = deferred(), release = deferred(); t.after(() => release.resolve());
  let blocked = false;
  const gateway: NewApiGateway = { ...f.gateway, async createKey(account, input) { if (!blocked) { blocked=true; reached.resolve(); await release.promise; } return f.gateway.createKey(account,input); } };
  const worker = createRuntimeJobWorker({ pool: f.pool, gateway, secretKey: f.secretKey });
  const processing = worker.runOnce(); await reached.promise;
  await setModelAssignment(f.pool, { workspaceId: f.workspace.id }, { catalog: { anthropic: [], openai: [], openrouter: [f.native.modelId] }, credentialQuota: "5000", credentialTtlSeconds: 600 });
  await transaction(f.pool, client => revokeWorkspaceAccess(client, f.workspace.id, "suspended"));
  await createRuntimeJobWorker({ pool: f.pool, gateway: f.gateway, secretKey: f.secretKey }).runOnce();
  release.resolve(); await processing;
  await worker.runOnce();
  const keys = (await f.gateway.listKeys(f.accountId)).items;
  assert.equal(keys.length,1); assert.equal(keys[0].status,"revoked");
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE status='ready'")).rowCount,0);
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_jobs WHERE completed_at IS NULL")).rowCount,0);
  await f.recordEvidence({ event: "blocked_create_revoke", nativeKeys: keys.length, status: keys[0].status });
});

test("an expired owner cannot publish ready or release a newer generation lease", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  await ensureRuntimeCredential(f.pool, f.gateway, f.subject);
  const reached=deferred(), release=deferred();t.after(()=>release.resolve());
  const gateway: NewApiGateway = { ...f.gateway, async deliverKey(operation, creator) { const result=await f.gateway.deliverKey(operation,creator); reached.resolve(); await release.promise; return result; } };
  const oldWorker=createRuntimeJobWorker({pool:f.pool,gateway,secretKey:f.secretKey});
  const processing=oldWorker.runOnce();await reached.promise;
  await f.pool.query("UPDATE momo_runtime_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE completed_at IS NULL");
  const newerReached=deferred(),newerRelease=deferred();t.after(()=>newerRelease.resolve());
  const newerGateway: NewApiGateway={...f.gateway,async deliverKey(operation,creator){const result=await f.gateway.deliverKey(operation,creator);newerReached.resolve();await newerRelease.promise;return result;}};
  const newerProcessing=createRuntimeJobWorker({pool:f.pool,gateway:newerGateway,secretKey:f.secretKey}).runOnce();await newerReached.promise;
  const lease=(await f.pool.query("SELECT attempts,lease_until::text AS lease FROM momo_runtime_jobs WHERE completed_at IS NULL")).rows[0];
  release.resolve();await processing;
  assert.deepEqual((await f.pool.query("SELECT attempts,lease_until::text AS lease FROM momo_runtime_jobs WHERE completed_at IS NULL")).rows[0],lease);
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE status='ready' OR sealed_key IS NOT NULL")).rowCount,0);
  newerRelease.resolve();await newerProcessing;
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE status='ready'")).rowCount,1);
  assert.equal(lease.attempts,2);
  await f.recordEvidence({event:"lease_generation_fencing",attempts:lease.attempts,fullPrecision:/\.\d{6}/.test(lease.lease)});
});

test("two actual worker processes produce one native key and preserve monotone claim generation", { timeout: 120_000 }, async t => {
  const f=await createRuntimeCredentialFixture();t.after(()=>f.close());
  await ensureRuntimeCredential(f.pool,f.gateway,f.subject);
  const script=`import {Pool} from 'pg';import {createNewApiGateway} from './src/new-api-gateway.ts';import {createRuntimeJobWorker} from './src/runtime-jobs.ts';const input=JSON.parse(process.env.RUNTIME_WORKER_FIXTURE);const pool=new Pool({connectionString:input.databaseUrl});try{const gateway=createNewApiGateway({origin:input.origin,serviceCredential:input.credential});const count=await createRuntimeJobWorker({pool,gateway,secretKey:Buffer.from(input.key,'base64url')}).runOnce();process.stdout.write(JSON.stringify({pid:process.pid,count}));}finally{await pool.end();}`;
  const env={PATH:process.env.PATH,RUNTIME_WORKER_FIXTURE:JSON.stringify({databaseUrl:f.pool.options.connectionString,origin:f.native.managementOrigin,credential:f.native.serviceCredential,key:f.secretKey.toString("base64url")})};
  const results=await Promise.all([exec(process.execPath,["--experimental-strip-types","--input-type=module","-e",script],{cwd:new URL("..",import.meta.url),env,timeout:30_000}),exec(process.execPath,["--experimental-strip-types","--input-type=module","-e",script],{cwd:new URL("..",import.meta.url),env,timeout:30_000})]);
  const outputs=results.map(result=>JSON.parse(result.stdout) as {pid:number;count:number});
  assert.notEqual(outputs[0].pid,outputs[1].pid);assert.equal(outputs.reduce((n,row)=>n+row.count,0),1);
  assert.equal((await f.gateway.listKeys(f.accountId)).items.length,1);
  const persisted=(await f.pool.query("SELECT c.status,j.attempts,j.completed_at IS NOT NULL AS completed FROM momo_runtime_credentials c JOIN momo_runtime_jobs j ON j.credential_id=c.id")).rows;
  assert.deepEqual(persisted,[{status:"ready",attempts:1,completed:true}]);
  await f.recordEvidence({event:"two_worker_processes",workers:outputs,nativeKeys:1});
});

test("a stale failure cannot clear the lease of its replacement owner", { timeout: 120_000 }, async t => {
  const f=await createRuntimeCredentialFixture();t.after(()=>f.close());
  await ensureRuntimeCredential(f.pool,f.gateway,f.subject);
  const reached=deferred(),release=deferred();t.after(()=>release.resolve());
  const oldGateway:NewApiGateway={...f.gateway,async createKey(){reached.resolve();await release.promise;throw new NewApiGatewayError("unavailable");}};
  const old=createRuntimeJobWorker({pool:f.pool,gateway:oldGateway,secretKey:f.secretKey}).runOnce();await reached.promise;
  await f.pool.query("UPDATE momo_runtime_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE completed_at IS NULL");
  const nextReached=deferred(),nextRelease=deferred();t.after(()=>nextRelease.resolve());
  const nextGateway:NewApiGateway={...f.gateway,async createKey(account,input){nextReached.resolve();await nextRelease.promise;return f.gateway.createKey(account,input);}};
  const next=createRuntimeJobWorker({pool:f.pool,gateway:nextGateway,secretKey:f.secretKey}).runOnce();await nextReached.promise;
  const lease=(await f.pool.query("SELECT attempts,lease_until::text AS lease,last_error FROM momo_runtime_jobs WHERE completed_at IS NULL")).rows[0];
  release.resolve();await old;
  assert.deepEqual((await f.pool.query("SELECT attempts,lease_until::text AS lease,last_error FROM momo_runtime_jobs WHERE completed_at IS NULL")).rows[0],lease);
  nextRelease.resolve();await next;
  assert.equal((await f.gateway.listKeys(f.accountId)).items.length,1);
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE status='ready'")).rowCount,1);
  await f.recordEvidence({event:"stale_failure_fenced",attempts:lease.attempts});
});

test("native request migration upgrades existing credentials without fabricating requests and repeats unchanged", { timeout: 120_000 }, async t => {
  const f=await createRuntimeCredentialFixture();t.after(()=>f.close());
  const id=await ready(f);
  const {create_request:request}= (await f.pool.query("SELECT create_request FROM momo_runtime_credentials WHERE id=$1",[id])).rows[0];
  await f.pool.query("DROP INDEX momo_runtime_credential_device_history_idx");
  await f.pool.query("DROP INDEX momo_runtime_credential_binding_history_idx");
  await f.pool.query("DROP INDEX momo_runtime_jobs_credential_idx");
  await f.pool.query("DROP TRIGGER momo_runtime_create_request_immutable ON momo_runtime_credentials");
  await f.pool.query("DROP FUNCTION momo_runtime_create_request_immutable()");
  await f.pool.query("ALTER TABLE momo_runtime_credentials DROP COLUMN create_request");
  await f.pool.query("DROP FUNCTION momo_runtime_create_request_valid(jsonb,uuid,uuid,uuid,timestamptz)");
  await f.pool.query("DELETE FROM momo_schema_migrations WHERE version='0007_runtime_job_requests.sql'");
  const {migrate}=await import("../src/database.ts");
  await migrate(f.pool);
  assert.equal((await f.pool.query("SELECT create_request FROM momo_runtime_credentials WHERE id=$1",[id])).rows[0].create_request,null);
  const before=(await f.pool.query("SELECT version,checksum FROM momo_schema_migrations ORDER BY version")).rows;
  await migrate(f.pool);
  assert.deepEqual((await f.pool.query("SELECT version,checksum FROM momo_schema_migrations ORDER BY version")).rows,before);
  const version = "0007_runtime_job_requests.sql";
  const checksum = createHash("sha256").update(await readFile(new URL(`../migrations/${version}`, import.meta.url))).digest("hex");
  assert.deepEqual(before.find(row => row.version === version), { version, checksum });
  await assert.rejects(f.pool.query("UPDATE momo_runtime_credentials SET create_request=$2 WHERE id=$1",[id,request]),error=>Boolean(error&&typeof error==="object"&&"code"in error&&error.code==="23514"));
  for(const invalid of [{...request,quota:"0"},{...request,quota:"2147483648"},{...request,models:[]},{...request,models:Array(51).fill("model")},{...request,models:["a","a"]},{...request,extra:true},{...request,expiresAt:request.expiresAt+1}]){
    const value=(await f.pool.query("SELECT momo_runtime_create_request_valid($1,$2,$3,$4,to_timestamp($5)) AS valid",[invalid,id,request.accountId,request.operationId,request.expiresAt])).rows[0].valid;
    assert.equal(value,false);
  }
  assert.equal((await ensureRuntimeCredential(f.pool,f.gateway,f.subject)).status,"pending");
  assert.notEqual(await ready(f),id);
  assert.equal((await f.gateway.listKeys(f.accountId)).items.filter(key=>key.status==="active").length,1);
  await f.recordEvidence({event:"native_request_migration",fresh:true,upgrade:true,repeat:true,legacyFailedClosed:true,migrations:before});
});

test("process crash after native create recovers the same operation from a new worker process", { timeout: 120_000 }, async t => {
  const f=await createRuntimeCredentialFixture();t.after(()=>f.close());
  await ensureRuntimeCredential(f.pool,f.gateway,f.subject);
  const script=`import {Pool} from 'pg';import {createNewApiGateway} from './src/new-api-gateway.ts';import {createRuntimeJobWorker} from './src/runtime-jobs.ts';const input=JSON.parse(process.env.RUNTIME_WORKER_FIXTURE);const pool=new Pool({connectionString:input.databaseUrl});const native=createNewApiGateway({origin:input.origin,serviceCredential:input.credential});const gateway=input.crash?{...native,async createKey(account,request){await native.createKey(account,request);process.stdout.write(JSON.stringify({pid:process.pid,phase:'created'}));process.exit(23);}}:native;try{await createRuntimeJobWorker({pool,gateway,secretKey:Buffer.from(input.key,'base64url')}).runOnce();process.stdout.write(JSON.stringify({pid:process.pid,phase:'recovered'}));}finally{await pool.end();}`;
  const params={databaseUrl:f.pool.options.connectionString,origin:f.native.managementOrigin,credential:f.native.serviceCredential,key:f.secretKey.toString("base64url")};
  let crashedPid=0;
  try{await exec(process.execPath,["--experimental-strip-types","--input-type=module","-e",script],{cwd:new URL("..",import.meta.url),env:{PATH:process.env.PATH,RUNTIME_WORKER_FIXTURE:JSON.stringify({...params,crash:true})},timeout:20_000});assert.fail("Crash worker returned success");}catch(error){assert.ok(error&&typeof error==="object"&&"code"in error&&error.code===23);assert.ok("stdout" in error && typeof error.stdout === "string");crashedPid=JSON.parse(error.stdout).pid;}
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE gateway_key_id IS NULL AND sealed_key IS NULL AND status='pending'")).rowCount,1);
  const operation=(await f.pool.query("SELECT operation_id FROM momo_runtime_credentials")).rows[0].operation_id;
  assert.ok(await f.gateway.readOperation(operation));
  await f.pool.query("UPDATE momo_runtime_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE completed_at IS NULL");
  const result=await exec(process.execPath,["--experimental-strip-types","--input-type=module","-e",script],{cwd:new URL("..",import.meta.url),env:{PATH:process.env.PATH,RUNTIME_WORKER_FIXTURE:JSON.stringify(params)},timeout:20_000});
  const recovered=JSON.parse(result.stdout) as {pid:number;phase:string};assert.notEqual(recovered.pid,crashedPid);assert.equal(recovered.phase,"recovered");
  assert.equal((await f.gateway.listKeys(f.accountId)).items.length,1);
  assert.deepEqual((await f.pool.query("SELECT c.status,j.attempts FROM momo_runtime_credentials c JOIN momo_runtime_jobs j ON j.credential_id=c.id")).rows,[{status:"ready",attempts:2}]);
  await f.recordEvidence({event:"native_create_process_crash_recovery",crashedPid,recoveredPid:recovered.pid,nativeKeys:1});
});

test("renewal revokes the ACKed native key before issuing bounded replacement without delivery replacement", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  const original = await ready(f);
  const first = (await f.pool.query<{ expires_at: Date }>("SELECT expires_at FROM momo_runtime_credentials WHERE id=$1", [original])).rows[0];
  const future = () => new Date(first.expires_at.getTime() - 59_000);
  const worker = createRuntimeJobWorker({ pool: f.pool, gateway: f.gateway, secretKey: f.secretKey, now: future });
  await worker.runOnce();
  await worker.runOnce();
  const rows = (await f.pool.query<{ id: string; status: string; create_request: { quota: string; expiresAt: number; replacesKeyId?: string }; expires_at: Date }>("SELECT id,status,create_request,expires_at FROM momo_runtime_credentials ORDER BY created_at")).rows;
  assert.deepEqual(rows.map(row => row.status), ["revoked", "ready"]);
  assert.equal(rows[0].id, original);
  assert.equal(rows[1].create_request.quota, "10000");
  assert.equal(rows[1].create_request.replacesKeyId, undefined);
  assert.equal(rows[1].expires_at.getTime(), Math.floor((future().getTime()+300_000)/1000)*1000);
  assert.equal((await f.gateway.listKeys(f.accountId)).items.filter(key => key.status === "active").length, 1);
  await f.recordEvidence({ event: "acknowledged_key_renewal", nativeKeys: 2, activeKeys: 1, quota: "10000", replacementParameter: false });
});

test("runtime binding rotation rejects old model authorization and prepares only the new binding", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  await ready(f);
  const previous = await bearer(f);
  await f.pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [f.workspace.id]);
  const oldAuthorization = await resolveModelSubject(f.pool, previous.token, { kind: "workspace", slug: f.workspace.slug });
  const { bindWorkspaceRuntime } = await import("../src/workspace-access.ts");
  const nextBinding = await transaction(f.pool, client => bindWorkspaceRuntime(client, { kind: "operator", id: "runtime-test" }, f.workspace.id, "https://replacement.example.test"));
  await checkDenied(withRuntimeKey({ pool: f.pool, secretKey: f.secretKey, authorization: oldAuthorization, run: async () => assert.fail("Rotated binding was usable") }));
  const next = { ...f, subject: { ...f.subject, bindingId: nextBinding.bindingId } };
  await ready(next);
  const selected = await bearer(next);
  assert.notEqual(selected.credentialId, previous.credentialId);
  assert.notEqual(selected.bearerId, previous.bearerId);
  await checkDenied(resolveModelSubject(f.pool, selected.token, { kind: "workspace", slug: f.workspace.slug }));
  assert.equal((await f.gateway.listKeys(f.accountId)).items.filter(key => key.status === "active").length, 1);
  await f.recordEvidence({ event: "model_binding_rotation", oldRejected: true, provisioningPrepared: true });
});

test("desktop HTTP session schedules credentials and server worker revokes them after device disconnect", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  const { createPlatformServer } = await import("../src/server.ts");
  const { createTestConfig, createMailbox } = await import("./fixture.ts");
  const { hashRuntimeToken } = await import("../src/model-access.ts");
  const { randomBytes } = await import("node:crypto");
  const { once } = await import("node:events");
  const member = await f.login("runtime-desktop@example.test");
  const version = (await f.pool.query<{ authorization_version: number }>("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member') RETURNING authorization_version", [f.subject.organizationId, member.userId])).rows[0].authorization_version;
  const deviceId = randomUUID(), deviceToken = `omd_${randomBytes(32).toString("base64url")}`;
  await f.pool.query(`INSERT INTO momo_desktop_devices(id,organization_id,user_id,platform,name,credential_hash,credential_expires_at,authorization_version)
    VALUES ($1,$2,$3,'linux','Fixture desktop',$4,clock_timestamp()+interval '1 hour',$5)`, [deviceId, f.subject.organizationId, member.userId, hashRuntimeToken(deviceToken), version]);
  await setModelAssignment(f.pool, { organizationId: f.subject.organizationId }, { catalog: { anthropic: [], openai: [f.native.modelId], openrouter: [] }, credentialQuota: "8000", credentialTtlSeconds: 300 });
  const config = { ...createTestConfig("http://127.0.0.1:1"), runtimeKey: f.secretKey };
  const server = createPlatformServer({ config, pool: f.pool, sendMail: createMailbox().sendMail, managementGateway: f.gateway });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`; config.origin = origin; config.allowedOrigins.push(origin);
  t.after(async () => { const closed = once(server,"close"); server.close(); server.closeAllConnections(); await closed; await f.recordEvidence({ event: "desktop_worker_server_closed", port: address.port }); });
  await f.recordEvidence({ event: "desktop_worker_server_started", pid: process.pid, port: address.port });
  const headers = { authorization: `Bearer ${deviceToken}` };
  const response = await fetch(`${origin}/api/desktop/session`, { headers }); assert.equal(response.status, 200);
  const reply = await response.json() as { modelAccessToken: string };
  assert.ok(!JSON.stringify(reply).includes("sk-"));
  let authorization: Awaited<ReturnType<typeof resolveModelSubject>> | undefined;
  for (let i=0;i<30;i++) {
    try { authorization = await resolveModelSubject(f.pool, reply.modelAccessToken, { kind: "desktop" }); break; }
    catch { await delay(100); }
  }
  assert.ok(authorization);
  await withRuntimeKey({ pool: f.pool, secretKey: f.secretKey, authorization, run: async secret => assert.match(secret, /^sk-/) });
  const disconnected = await fetch(`${origin}/api/desktop/session`, { method: "DELETE", headers }); assert.equal(disconnected.status, 200);
  await checkDenied(withRuntimeKey({ pool: f.pool, secretKey: f.secretKey, authorization, run: async () => assert.fail("Revoked desktop was usable") }));
  for (let i=0;i<30;i++) { if ((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE id=$1 AND status='revoked' AND sealed_key IS NULL", [authorization.credentialId])).rowCount) break; await delay(100); }
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE id=$1 AND status='revoked' AND sealed_key IS NULL", [authorization.credentialId])).rowCount,1);
  await f.recordEvidence({ event: "desktop_http_native_lifecycle", sessionStatus: response.status, disconnectStatus: disconnected.status, nativeRevoked: true });
});

test("workspace bearer read rechecks the cutoff after waiting for credential locks", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  const id = await ready(f); await bearer(f);
  await directGrant(f, new Date(Date.now() + 1200));
  const held = await f.pool.connect();
  await held.query("BEGIN");
  await held.query("SELECT id FROM momo_runtime_credentials WHERE id=$1 FOR UPDATE", [id]);
  let released = false;
  t.after(async () => { if (!released) { await held.query("ROLLBACK"); held.release(); } });
  const reading = transaction(f.pool, client => readWorkspaceModelBearer(client, { subject: f.subject, secretKey: f.secretKey, now: new Date() }));
  let observed = false;
  for (let i=0;i<30;i++) {
    observed = Boolean((await f.pool.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%SELECT * FROM momo_runtime_credentials%'")).rowCount);
    if (observed) break;
    await delay(20);
  }
  assert.ok(observed);
  await delay(1300);
  await held.query("COMMIT"); held.release(); released = true;
  assert.equal(await reading, null);
  await f.recordEvidence({ event: "bearer_expiry_after_lock_wait", observed, denied: true });
});

test("native key limit remains an explicit dependency failure with one finite immutable request", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  await ensureRuntimeCredential(f.pool, f.gateway, f.subject);
  const gateway: NewApiGateway = { ...f.gateway, async createKey() { throw new NewApiGatewayError("key_limit_reached"); } };
  const worker = createRuntimeJobWorker({ pool: f.pool, gateway, secretKey: f.secretKey });
  for (let i=0;i<4;i++) {
    await f.pool.query("UPDATE momo_runtime_jobs SET next_attempt_at=clock_timestamp() WHERE completed_at IS NULL");
    await worker.runOnce();
    const result = (await f.pool.query<{ attempts: number; delay: number; last_error: string }>("SELECT attempts,extract(epoch FROM next_attempt_at-clock_timestamp()) AS delay,last_error FROM momo_runtime_jobs WHERE completed_at IS NULL")).rows[0];
    assert.equal(result.attempts, i+1);
    assert.equal(result.last_error, "key_limit_reached");
    assert.ok(Number(result.delay) > [0,4,29,59][i] && Number(result.delay) <= [1,5,30,60][i]);
  }
  await assert.rejects(ensureRuntimeCredential(f.pool, f.gateway, f.subject), error => Boolean(error && typeof error === "object" && "code" in error && error.code === "runtime_key_limit_reached"));
  const rows = (await f.pool.query("SELECT status,create_request->>'quota' AS quota FROM momo_runtime_credentials")).rows;
  assert.deepEqual(rows, [{ status: "pending", quota: "10000" }]);
  assert.equal((await f.gateway.listKeys(f.accountId)).items.length, 0);
  await f.recordEvidence({ event: "finite_key_limit_dependency", attempts: 4, nativeKeys: 0, explicitFailure: true });
});

test("an unknown operation cleanup closes only after its original native expiry proves it unusable", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  await directGrant(f, new Date(Date.now()+1800));
  await ensureRuntimeCredential(f.pool, f.gateway, f.subject);
  const row = (await f.pool.query<{ id: string; operation_id: string; expires_at: Date }>("SELECT id,operation_id,expires_at FROM momo_runtime_credentials")).rows[0];
  await directGrant(f, null);
  const remaining = row.expires_at.getTime()-Date.now();
  if (remaining > 0) await delay(remaining+100);
  let creates = 0;
  const gateway: NewApiGateway = { ...f.gateway, async createKey() { creates++; throw new Error("Expired original request was replayed"); } };
  await createRuntimeJobWorker({ pool: f.pool, gateway, secretKey: f.secretKey }).runOnce();
  assert.equal(creates, 0);
  assert.equal(await f.gateway.readOperation(row.operation_id), null);
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE id=$1 AND status='revoked' AND sealed_key IS NULL",[row.id])).rowCount,1);
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_jobs WHERE completed_at IS NULL")).rowCount,0);
  await f.recordEvidence({ event: "unknown_operation_native_deadline", originalExpiry: row.expires_at.toISOString(), nativeKeys: 0, cleanupComplete: true });
});

test("an older unavailable delivery is not reused as the replacement parameter after a later ACKed key", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  let expireDelivery = true;
  const gateway: NewApiGateway = { ...f.gateway, async deliverKey(operation, creator) {
    if (expireDelivery) {
      expireDelivery = false;
      const keyId = (await f.gateway.readOperation(operation))!.resourceId;
      await exec("sqlite3", [`${f.native.evidence}/home/gateway.sqlite`, `UPDATE mo_mo_keys SET deliver_until=0 WHERE token_id=${keyId}`]);
    }
    return f.gateway.deliverKey(operation, creator);
  } };
  const current = await ready(f, gateway);
  const row = (await f.pool.query<{ expires_at: Date }>("SELECT expires_at FROM momo_runtime_credentials WHERE id=$1", [current])).rows[0];
  const worker = createRuntimeJobWorker({ pool: f.pool, gateway: f.gateway, secretKey: f.secretKey, now: () => new Date(row.expires_at.getTime()-59_000) });
  await worker.runOnce(); await worker.runOnce();
  const history = (await f.pool.query("SELECT status,create_request ? 'replacesKeyId' AS replacement FROM momo_runtime_credentials ORDER BY created_at")).rows;
  assert.deepEqual(history, [{ status: "revoked", replacement: false }, { status: "revoked", replacement: true }, { status: "ready", replacement: false }]);
  assert.equal((await f.gateway.listKeys(f.accountId)).items.filter(key => key.status === "active").length, 1);
  await f.recordEvidence({ event: "delivery_replacement_then_acked_renewal", nativeKeys: 3, activeKeys: 1, finalReplacementParameter: false });
});

test("lost create response and concurrent assignment change revoke the immutable original before replacement", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  await ensureRuntimeCredential(f.pool, f.gateway, f.subject);
  const original = (await f.pool.query<{ id: string; create_request: { models: string[]; quota: string } }>("SELECT id,create_request FROM momo_runtime_credentials")).rows[0];
  let lose = true;
  const gateway: NewApiGateway = { ...f.gateway, async createKey(account, input) {
    const key = await f.gateway.createKey(account, input);
    if (lose) { lose = false; throw new Error("Injected committed create response loss"); }
    return key;
  } };
  await createRuntimeJobWorker({ pool: f.pool, gateway, secretKey: f.secretKey }).runOnce();
  await setModelAssignment(f.pool, { workspaceId: f.workspace.id }, { catalog: { anthropic: [], openai: [], openrouter: [f.native.modelId] }, credentialQuota: "7000", credentialTtlSeconds: 600 });
  assert.deepEqual((await f.pool.query("SELECT create_request FROM momo_runtime_credentials WHERE id=$1", [original.id])).rows[0].create_request, original.create_request);
  const next = await ready(f);
  assert.notEqual(next, original.id);
  assert.equal((await f.pool.query("SELECT status FROM momo_runtime_credentials WHERE id=$1", [original.id])).rows[0].status, "revoked");
  const keys = (await f.gateway.listKeys(f.accountId)).items;
  assert.equal(keys.length, 2); assert.equal(keys.filter(key => key.status === "active").length, 1);
  const request = (await f.pool.query("SELECT create_request FROM momo_runtime_credentials WHERE id=$1", [next])).rows[0].create_request;
  assert.equal(request.quota, "7000");
  assert.equal(original.create_request.quota, "10000");
  await f.recordEvidence({ event: "lost_response_assignment_rotation", nativeKeys: 2, activeKeys: 1, originalRequestUnchanged: true });
});

test("process exit after committed ACK resumes from encrypted persistence without another native key", { timeout: 120_000 }, async t => {
  const f = await createRuntimeCredentialFixture(); t.after(() => f.close());
  await ensureRuntimeCredential(f.pool, f.gateway, f.subject);
  const script = `import {Pool} from 'pg';import {createNewApiGateway} from './src/new-api-gateway.ts';import {createRuntimeJobWorker} from './src/runtime-jobs.ts';const input=JSON.parse(process.env.RUNTIME_WORKER_FIXTURE);const pool=new Pool({connectionString:input.databaseUrl});const native=createNewApiGateway({origin:input.origin,serviceCredential:input.credential});const gateway=input.crash?{...native,async acknowledgeKey(operation,creator){await native.acknowledgeKey(operation,creator);process.stdout.write(JSON.stringify({pid:process.pid}));process.exit(24);}}:native;try{await createRuntimeJobWorker({pool,gateway,secretKey:Buffer.from(input.key,'base64url')}).runOnce();process.stdout.write(JSON.stringify({pid:process.pid}));}finally{await pool.end();}`;
  const params = { databaseUrl: f.pool.options.connectionString, origin: f.native.managementOrigin, credential: f.native.serviceCredential, key: f.secretKey.toString("base64url") };
  let crashedPid = 0;
  try {
    await exec(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { cwd: new URL("..", import.meta.url), env: { PATH: process.env.PATH, RUNTIME_WORKER_FIXTURE: JSON.stringify({ ...params, crash: true }) }, timeout: 20_000 });
    assert.fail("ACK worker returned success");
  } catch (error) {
    assert.ok(error && typeof error === "object" && "code" in error && error.code === 24 && "stdout" in error && typeof error.stdout === "string");
    crashedPid = JSON.parse(error.stdout).pid;
  }
  const persisted = (await f.pool.query<{ operation_id: string; status: string; encrypted: boolean }>("SELECT operation_id,status,sealed_key IS NOT NULL AS encrypted FROM momo_runtime_credentials")).rows[0];
  assert.equal(persisted.status, "delivered"); assert.equal(persisted.encrypted, true);
  assert.equal((await f.gateway.readOperation(persisted.operation_id))?.deliveryStatus, "acknowledged");
  await f.pool.query("UPDATE momo_runtime_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE completed_at IS NULL");
  const resumed = await exec(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { cwd: new URL("..", import.meta.url), env: { PATH: process.env.PATH, RUNTIME_WORKER_FIXTURE: JSON.stringify(params) }, timeout: 20_000 });
  const recoveredPid = JSON.parse(resumed.stdout).pid;
  assert.notEqual(crashedPid, recoveredPid);
  assert.equal((await f.gateway.listKeys(f.accountId)).items.length, 1);
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE status='ready'")).rowCount, 1);
  await f.recordEvidence({ event: "committed_ack_process_crash", crashedPid, recoveredPid, nativeKeys: 1 });
});
