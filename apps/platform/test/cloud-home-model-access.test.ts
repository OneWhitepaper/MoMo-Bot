import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { request as nodeRequest } from "node:http";
import type { CloudHomeModelSnapshot } from "@momo/platform-contracts";
import { registerCloudHome,rotateCloudHome } from "../src/cloud-home-machines.ts";
import { fixtureJson, startRuntimePlatformFixture,createCloudModelFixture,exerciseCredentialRecovery } from "./runtime-fixture.ts";
import { changeMember } from "../src/organizations.ts";
import { createRuntimeJobWorker } from "../src/runtime-jobs.ts";
import { NewApiGatewayError } from "../src/new-api-gateway.ts";
import { ensureRuntimeCredential } from "../src/runtime-credentials.ts";
import { handleCloudHomeSelf } from "../src/cloud-home-self.ts";

const execute=promisify(execFile);

type CloudFixture=Awaited<ReturnType<typeof createCloudModelFixture>>;
type Home=CloudFixture["personal"];
async function ready(f:CloudFixture,home:Home,worker?:ReturnType<typeof createRuntimeJobWorker>):Promise<CloudHomeModelSnapshot&{models:Extract<CloudHomeModelSnapshot["models"],{status:"ready"}>}>{
  for(let i=0;i<50;i++){
    const response=await f.self(home);assert.equal(response.status,200);
    const value=await response.json() as CloudHomeModelSnapshot;
    if(value.models.status==="ready")return {...value,models:value.models};
    await worker?.runOnce();await delay(worker?20:100);
  }
  throw new Error("Cloud fixture did not become ready.");
}
const gatewayPath=(home:Home,suffix="openai/v1/responses")=>`/api/cloud/momo/v1/gateway/${home.identity.machineId}/${suffix}`;
const responseBody={model:"gpt-4o",input:[{role:"user",content:"synthetic request"}]};

test("Cloud self accepts only its dedicated machine credential and exact registered identity", {timeout:120_000},async t => {
  const f=await startRuntimePlatformFixture();t.after(()=>f.close());
  const account=await f.login("cloud-owner@example.test");
  const secretKey=randomBytes(32),machineToken=`mch_${randomBytes(32).toString("base64url")}`,bootstrapSecret=randomBytes(32).toString("base64url");
  const identity={machineId:"self-home",role:"home",publicOrigin:"https://self.homes.example.test",teamId:null};
  await registerCloudHome(f.pool,{machineId:identity.machineId,role:identity.role,publicOrigin:identity.publicOrigin,ownerUserId:account.userId,machineToken,bootstrapSecret},secretKey,{zone:"homes.example.test"});
  const good=await f.request("/api/cloud/momo/v1/self",fixtureJson(identity,{authorization:`Bearer ${machineToken}`}));
  assert.equal(good.status,200);
  assert.match(good.headers.get("cache-control")??"",/no-store/);
  const snapshot=await good.json();
  assert.equal(snapshot.models.status,"unconfigured");
  assert.ok(snapshot.expiresAt-snapshot.issuedAt<=60_000);
  assert.equal(snapshot.machineId,identity.machineId);
  for(const prefix of ["mchm_","omg_","omb_workspace_","momo_runtime_","omb_install_","omb_sess_"]){
    const denied=await f.request("/api/cloud/momo/v1/self",fixtureJson(identity,{authorization:`Bearer ${prefix}${randomBytes(32).toString("base64url")}`}));
    assert.equal(denied.status,401);
  }
  assert.equal((await f.request("/api/cloud/momo/v1/self",fixtureJson(identity,{cookie:account.cookie}))).status,401);
  assert.equal((await f.request("/api/cloud/momo/v1/self",fixtureJson({...identity,machineId:"sibling-home"},{authorization:`Bearer ${machineToken}`}))).status,403);
  assert.equal((await f.request("/api/platform/v1/session",{headers:{authorization:`Bearer ${machineToken}`}})).status,401);
  assert.equal((await f.request("/api/cloud/momo/v1/self",fixtureJson(identity,{authorization:`Bearer ${bootstrapSecret}`}))).status,401);
  assert.equal((await f.request("/api/cloud/momo/v1/self",fixtureJson({...identity,ownerUserId:account.userId},{authorization:`Bearer ${machineToken}`}))).status,400);
  assert.equal((await f.request("/api/cloud/momo/v1/self",fixtureJson({...identity,padding:"a".repeat(17000)},{authorization:`Bearer ${machineToken}`}))).status,413);
  const rawStatus=await new Promise<number|undefined>((resolve,reject)=>{
    const request=nodeRequest(new URL(f.platformOrigin),{path:"/api/cloud/momo/v1/../v1/self",method:"POST",headers:{authorization:`Bearer ${machineToken}`,"content-type":"application/json"}},response=>{response.resume();response.once("end",()=>resolve(response.statusCode));});
    request.setTimeout(5000,()=>request.destroy(new Error("Fixture raw request timeout.")));request.once("error",reject);request.end(JSON.stringify(identity));
  });
  assert.equal(rawStatus,400);
  const failingPool=new Proxy(f.pool,{get(target,property,receiver){if(property==="connect")return async()=>{throw new Error("Synthetic database failure detail");};return Reflect.get(target,property,receiver);}});
  const unavailable=await handleCloudHomeSelf({request:new Request(`${f.platformOrigin}/api/cloud/momo/v1/self`,fixtureJson(identity,{authorization:`Bearer ${machineToken}`})),pool:failingPool});
  assert.equal(unavailable?.status,503);assert.ok(!(await unavailable!.text()).includes("Synthetic database"));
});

test("Cloud personal and team relay use separate native wallets and refuse all cross-purpose/tenant overrides",{timeout:120_000},async t=>{
  const f=await createCloudModelFixture();t.after(()=>f.close());
  const personal=await ready(f,f.personal),team=await ready(f,f.team);
  assert.notEqual(f.personal.accountId,f.team.accountId);
  const repeated=await ready(f,f.personal);assert.equal(repeated.models.token,personal.models.token);
  assert.ok(personal.models.tokenExpiresAt-personal.issuedAt<=20*60_000);
  const initialCalls=f.native.upstreamCalls().length;
  for(const [home,token]of [[f.personal,f.personal.machineToken],[f.personal,team.models.token],[f.team,personal.models.token]] as const){
    assert.equal((await f.request(gatewayPath(home),fixtureJson(responseBody,{authorization:`Bearer ${token}`}))).status,401);
  }
  for(const prefix of ["omg_","omb_workspace_","momo_runtime_","omb_install_","omb_sess_"]){
    assert.equal((await f.request(gatewayPath(f.personal),fixtureJson(responseBody,{authorization:`Bearer ${prefix}${randomBytes(32).toString("base64url")}`}))).status,401);
  }
  for(const body of [{...responseBody,billingAccountId:f.team.accountId},{...responseBody,metadata:{ownerUserId:f.member.userId}},{...responseBody,model:"other-model"},{...responseBody,model:7}]){
    const rejected=await f.request(gatewayPath(f.personal),fixtureJson(body,{authorization:`Bearer ${personal.models.token}`}));assert.ok([400,403].includes(rejected.status));
  }
  for(const field of ["x-billing-account-id","x-momo-organization-id","x-owner-user-id","billingAccountId"]){
    assert.equal((await f.request(gatewayPath(f.personal),fixtureJson(responseBody,{authorization:`Bearer ${personal.models.token}`,[field]:f.team.accountId}))).status,400);
  }
  for(const path of [gatewayPath(f.personal)+"?x=1",gatewayPath(f.personal)+"/extra",gatewayPath(f.personal).replace("fixture-home","%66ixture-home"),gatewayPath(f.personal,"anthropic/v1/messages/count_tokens")]){
    assert.equal((await f.request(path,fixtureJson(responseBody,{authorization:`Bearer ${personal.models.token}`}))).status,404);
  }
  assert.equal((await f.request("/api/desktop/gateway/openai/v1/responses",fixtureJson(responseBody,{authorization:`Bearer ${personal.models.token}`}))).status,401);
  assert.equal((await f.request("/api/platform/v1/session",{headers:{authorization:`Bearer ${personal.models.token}`}})).status,401);
  assert.equal(f.native.upstreamCalls().length,initialCalls);
  const beforePersonal=await f.gateway.readAccount(f.personal.accountId),beforeTeam=await f.gateway.readAccount(f.team.accountId);
  const response=await f.request(gatewayPath(f.personal),fixtureJson(responseBody,{authorization:`Bearer ${personal.models.token}`}));
  assert.equal(response.status,200);assert.match(await response.text(),/synthetic response/);
  for(const [suffix,body,headers]of [
    ["anthropic/v1/messages",{model:"claude-3-5-sonnet-20241022",messages:[{role:"user",content:"synthetic request"}],max_tokens:64},{"anthropic-version":"2023-06-01"}],
    ["openrouter/v1/chat/completions",{model:"gpt-4o",messages:[{role:"user",content:"synthetic request"}],stream:true},{}],
  ] as const){
    const response=await f.request(gatewayPath(f.team,suffix),fixtureJson(body,{authorization:`Bearer ${team.models.token}`,...headers}));
    assert.equal(response.status,200);assert.match(await response.text(),/synthetic response/);
  }
  assert.equal(f.native.upstreamCalls().length-initialCalls,3);
  for(let i=0;i<20;i++){
    const p=await f.gateway.readAccount(f.personal.accountId),teamWallet=await f.gateway.readAccount(f.team.accountId);
    if(BigInt(p.usedQuota)>BigInt(beforePersonal.usedQuota)&&BigInt(teamWallet.usedQuota)>BigInt(beforeTeam.usedQuota))break;
    await delay(100);
  }
  assert.ok(BigInt((await f.gateway.readAccount(f.personal.accountId)).usedQuota)>BigInt(beforePersonal.usedQuota));
  assert.ok(BigInt((await f.gateway.readAccount(f.team.accountId)).usedQuota)>BigInt(beforeTeam.usedQuota));
  await f.pool.query("UPDATE momo_cloud_homes SET model_lease_expires_at=clock_timestamp()-interval '1 second' WHERE binding_id=$1",[f.personal.subject.bindingId]);
  assert.equal((await f.request(gatewayPath(f.personal),fixtureJson(responseBody,{authorization:`Bearer ${personal.models.token}`}))).status,401);
  await f.recordEvidence({event:"cloud_native_wallet_separation",protocols:3,rejectedReachedSupplier:0});
});

test("Cloud token refresh, inactive wallets and exhausted native quota fail closed without losing machine identity",{timeout:120_000},async t=>{
  const f=await createCloudModelFixture();t.after(()=>f.close());
  const first=await ready(f,f.personal);
  assert.equal((await f.request("/api/cloud/momo/v1/self",fixtureJson(f.personal.identity,{authorization:`Bearer ${first.models.token}`}))).status,401);
  await f.pool.query("UPDATE momo_model_bearers SET expires_at=clock_timestamp()+interval '50 seconds' WHERE cloud_home_binding_id=$1 AND revoked_at IS NULL",[f.personal.subject.bindingId]);
  const refreshed=await ready(f,f.personal);assert.notEqual(refreshed.models.token,first.models.token);
  assert.equal((await f.request(gatewayPath(f.personal),fixtureJson(responseBody,{authorization:`Bearer ${first.models.token}`}))).status,401);
  await f.native.fundWallet(f.personal.accountId,"0");
  const denied=await f.request(gatewayPath(f.personal),fixtureJson(responseBody,{authorization:`Bearer ${refreshed.models.token}`}));
  assert.equal(denied.status,402);assert.equal((await denied.json()).error.code,"insufficient_quota");
  const exhausted=await f.self(f.personal);assert.equal(exhausted.status,200);assert.deepEqual((await exhausted.json()).models,{status:"unavailable"});
  await f.pool.query("DELETE FROM momo_gateway_bindings WHERE account_id=$1",[f.personal.accountId]);
  const inactive=await f.self(f.personal);assert.equal(inactive.status,200);assert.deepEqual((await inactive.json()).models,{status:"wallet_inactive"});
  await f.pool.query("UPDATE momo_cloud_homes SET machine_expires_at=clock_timestamp()-interval '1 second' WHERE binding_id=$1",[f.personal.subject.bindingId]);
  assert.equal((await f.self(f.personal)).status,401);
});

test("Cloud workers recover process death after native create and persisted ciphertext, then compete without duplicate keys",{timeout:120_000},async t=>{
  const f=await createCloudModelFixture({serveGateway:false});t.after(()=>f.close());
  await ensureRuntimeCredential(f.pool,f.gateway,f.personal.subject);
  const script=`import {Pool} from 'pg';import {createNewApiGateway} from './src/new-api-gateway.ts';import {createRuntimeJobWorker} from './src/runtime-jobs.ts';const input=JSON.parse(process.env.CLOUD_WORKER_FIXTURE);const pool=new Pool({connectionString:input.databaseUrl});const native=createNewApiGateway({origin:input.origin,serviceCredential:input.credential});const gateway=input.phase==='create'?{...native,async createKey(account,request){await native.createKey(account,request);process.stdout.write(JSON.stringify({pid:process.pid}));process.exit(24);}}:input.phase==='persist'?{...native,async acknowledgeKey(){process.stdout.write(JSON.stringify({pid:process.pid}));process.exit(25);}}:native;try{await createRuntimeJobWorker({pool,gateway,secretKey:Buffer.from(input.key,'base64url')}).runOnce();process.stdout.write(JSON.stringify({pid:process.pid}));}finally{await pool.end();}`;
  const params={databaseUrl:f.pool.options.connectionString,origin:f.native.managementOrigin,credential:f.native.serviceCredential,key:f.secretKey.toString("base64url")};
  const run=(phase:string)=>execute(process.execPath,["--experimental-strip-types","--input-type=module","-e",script],{cwd:new URL("..",import.meta.url),env:{PATH:process.env.PATH,CLOUD_WORKER_FIXTURE:JSON.stringify({...params,phase})},timeout:20_000});
  const pids:number[]=[];
  for(const [phase,exit]of [["create",24],["persist",25]] as const){
    try{await run(phase);assert.fail("Expected owned worker process death.");}
    catch(error){assert.ok(error&&typeof error==="object"&&"code"in error&&error.code===exit&&"stdout"in error&&typeof error.stdout==="string");pids.push(JSON.parse(error.stdout).pid);}
    await f.pool.query("UPDATE momo_runtime_jobs SET lease_until=clock_timestamp()-interval '1 second',next_attempt_at=clock_timestamp() WHERE completed_at IS NULL");
  }
  const persisted=(await f.pool.query("SELECT status,sealed_key IS NOT NULL AS encrypted,operation_id FROM momo_runtime_credentials WHERE cloud_home_binding_id=$1",[f.personal.subject.bindingId])).rows[0];
  assert.equal(persisted.status,"delivered");assert.equal(persisted.encrypted,true);
  assert.notEqual((await f.gateway.readOperation(persisted.operation_id))?.deliveryStatus,"acknowledged");
  const recovered=await Promise.all([run("normal"),run("normal")]);pids.push(...recovered.map(value=>JSON.parse(value.stdout).pid));
  assert.equal(new Set(pids).size,4);
  assert.equal((await f.gateway.listKeys(f.personal.accountId)).items.length,1);
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE cloud_home_binding_id=$1 AND status='ready'",[f.personal.subject.bindingId])).rowCount,1);
  assert.equal((await f.gateway.readOperation(persisted.operation_id))?.deliveryStatus,"acknowledged");
  await f.recordEvidence({event:"cloud_worker_process_recovery",processes:pids,nativeKeys:1,encryptedBeforeAck:true});
});

test("Cloud identity leases survive gateway failure and team rosters recheck verified membership and epochs",{timeout:120_000},async t=>{
  const f=await createCloudModelFixture();t.after(()=>f.close());
  const personal=await ready(f,f.personal),team=await ready(f,f.team);
  const unavailable=await f.self(f.personal,{gateway:{...f.gateway,async readAccount(){throw new NewApiGatewayError("unavailable");}}});
  assert.equal(unavailable.status,200);const snapshot=await unavailable.json();
  assert.equal(snapshot.machineId,f.personal.identity.machineId);assert.deepEqual(snapshot.models,{status:"unavailable"});
  assert.equal((await f.request(gatewayPath(f.personal),fixtureJson(responseBody,{authorization:`Bearer ${personal.models.token}`}))).status,401);
  const subjects=[f.owner.userId,f.member.userId,"absent-user"];
  const input={...f.team.identity,subjects,generation:team.generation,accessEpoch:team.accessEpoch};
  const headers={authorization:`Bearer ${f.team.machineToken}`};
  const roster=await f.request("/api/cloud/momo/v1/self/roster",fixtureJson(input,headers));assert.equal(roster.status,200);
  const members=(await roster.json()).members;assert.equal(members[f.owner.userId].role,"owner");assert.equal(members[f.member.userId].role,"member");assert.equal(members["absent-user"],null);
  await f.pool.query('UPDATE "user" SET "emailVerified"=false WHERE id=$1',[f.member.userId]);
  const verified=await f.request("/api/cloud/momo/v1/self/roster",fixtureJson(input,headers));assert.equal((await verified.json()).members[f.member.userId],null);
  await changeMember(f.pool,f.owner.userId,f.organizationId,f.member.userId,null);
  assert.equal((await f.request("/api/cloud/momo/v1/self/roster",fixtureJson(input,headers))).status,409);
  assert.equal((await f.request(gatewayPath(f.team),fixtureJson(responseBody,{authorization:`Bearer ${team.models.token}`}))).status,401);
  assert.equal((await f.request("/api/cloud/momo/v1/self/roster",fixtureJson({...input,...f.personal.identity},{authorization:`Bearer ${f.personal.machineToken}`}))).status,403);
  assert.equal((await f.request("/api/cloud/momo/v1/self",fixtureJson({...f.team.identity,teamId:"different"},headers))).status,403);
});

test("Cloud native renewal preserves its reusable model token and revoke failures prevent replacement",{timeout:120_000},async t=>{
  const f=await createCloudModelFixture({serveGateway:false});t.after(()=>f.close());
  const worker=createRuntimeJobWorker({pool:f.pool,gateway:f.gateway,secretKey:f.secretKey});
  const initial=await ready(f,f.personal,worker);
  const original=(await f.pool.query<{id:string;expires_at:Date}>("SELECT id,expires_at FROM momo_runtime_credentials WHERE cloud_home_binding_id=$1 AND status='ready'",[f.personal.subject.bindingId])).rows[0];
  const renewal=new Date(original.expires_at.getTime()-59_000);
  const renewing=createRuntimeJobWorker({pool:f.pool,gateway:f.gateway,secretKey:f.secretKey,now:()=>renewal});
  await renewing.runOnce();await renewing.runOnce();
  const renewed=await ready(f,f.personal,worker);assert.equal(renewed.models.token,initial.models.token);
  assert.equal((await f.pool.query("SELECT status FROM momo_runtime_credentials WHERE id=$1",[original.id])).rows[0].status,"revoked");
  const nextToken=`mch_${randomBytes(32).toString("base64url")}`;
  await rotateCloudHome(f.pool,{machineId:f.personal.identity.machineId,expectedGeneration:1,machineToken:nextToken,bootstrapSecret:f.personal.bootstrapSecret},f.secretKey);
  const broken=createRuntimeJobWorker({pool:f.pool,secretKey:f.secretKey,gateway:{...f.gateway,async revokeKey(){throw new NewApiGatewayError("unavailable");}}});
  await broken.runOnce();
  assert.equal((await f.pool.query("SELECT id FROM momo_runtime_credentials WHERE cloud_home_binding_id=$1 AND status IN ('pending','ready','delivered')",[f.personal.subject.bindingId])).rowCount,0);
  f.personal.machineToken=nextToken;
  assert.equal((await (await f.self(f.personal)).json()).models.status,"pending");
  await f.pool.query("UPDATE momo_runtime_jobs SET next_attempt_at=clock_timestamp() WHERE completed_at IS NULL");
  const recovered=await ready(f,f.personal,worker);assert.equal(recovered.generation,2);assert.notEqual(recovered.models.token,initial.models.token);
  assert.equal((await f.gateway.listKeys(f.personal.accountId)).items.filter(key=>key.status==="active").length,1);
});

test("a directory result obtained before a team change cannot publish an old Cloud model lease",{timeout:120_000},async t=>{
  const f=await createCloudModelFixture({serveGateway:false});t.after(()=>f.close());
  await ready(f,f.team,createRuntimeJobWorker({pool:f.pool,gateway:f.gateway,secretKey:f.secretKey}));
  const response=await f.self(f.team,{gateway:{...f.gateway,async listModels(account,page){
    await changeMember(f.pool,f.owner.userId,f.organizationId,f.member.userId,"admin");
    return f.gateway.listModels(account,page);
  }}});
  assert.equal(response.status,409);
  assert.equal((await f.pool.query("SELECT model_lease_expires_at FROM momo_cloud_homes WHERE binding_id=$1",[f.team.subject.bindingId])).rows[0].model_lease_expires_at,null);
  assert.equal((await f.pool.query("SELECT id FROM momo_model_bearers WHERE cloud_home_binding_id=$1 AND revoked_at IS NULL",[f.team.subject.bindingId])).rowCount,0);
});

for(const failAfter of ["create-response","create-commit","deliver","persist-ciphertext","acknowledge","acknowledge-commit","expired-delivery"] as const){
  test(`Cloud native credential recovers ${failAfter} against its personal wallet`,{timeout:120_000},async()=>{
    const phases:string[]=[];
    const result=await exerciseCredentialRecovery({failAfter,phases,async createFixture(){const f=await createCloudModelFixture({serveGateway:false});return {...f,subject:f.personal.subject,accountId:f.personal.accountId};}});
    assert.equal(result.status,"ready");assert.equal(result.nativeKeys,failAfter==="expired-delivery"?2:1);assert.equal(result.activeKeys,1);
    assert.ok(result.encrypted&&result.deliveryAcknowledged);
  });
}
