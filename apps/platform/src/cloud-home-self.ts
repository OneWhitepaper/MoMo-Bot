import { randomBytes, randomUUID } from "node:crypto";
import type { Pool,PoolClient } from "pg";
import { z } from "zod";
import type { ModelAssignment,ModelCatalog,CloudHomeModelSnapshot,CloudHomeRoster,CloudHomeSelfIdentity } from "@momo/platform-contracts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { hashRuntimeToken,listAssignedModels } from "./model-access.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";
import { cloudHomeMachineActive,cloudHomeSubject,lockCloudHomeMachine } from "./cloud-home-authority.ts";
import type { CloudHomeMachine } from "./cloud-home-authority.ts";
import { credentialDeadline,lockRuntimeAuthority,lockSubjectBearers,lockSubjectCredentials,matchesRuntimeAuthority,scheduleRuntimeCredential } from "./runtime-credentials.ts";
import type { RuntimeCredentialRow } from "./runtime-credentials.ts";
import { openRuntimeSecret,sealRuntimeSecret } from "./runtime-secrets.ts";
import { databaseTime } from "./workspace-access.ts";

export const cloudHomeSelfBodyLimit=16*1024;
const selfPath="/api/cloud/momo/v1/self",rosterPath=`${selfPath}/roster`;
export const isCloudHomeSelfPath=(path:string)=>path===selfPath || path===rosterPath;
const identityFields={machineId:z.string().min(3).max(128),role:z.enum(["home","team"]),publicOrigin:z.string().max(253),teamId:z.string().max(128).nullable()};
const selfInput=z.strictObject(identityFields);
const rosterInput=z.strictObject({...identityFields,subjects:z.array(z.string().min(1).max(256)).max(50).refine(value=>new Set(value).size===value.length),generation:z.number().int().positive(),accessEpoch:z.number().int().positive()});
const invalid=()=>new PlatformError(401,"cloud_home_machine_invalid","Cloud home 机器凭据无效或已过期。");
const changed=()=>new PlatformError(409,"cloud_home_changed","Cloud home 已变更，请重新自检。");
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"cache-control":"no-store","x-content-type-options":"nosniff"}});

export function hasCloudAuthorityHeader(headers: Headers): boolean {
  const fields=new Set(["billingaccount","billingaccountid","accountid","organizationid","orgid","owner","owneruserid","ownerid","walletid","bindingid","teamid"]);
  return [...headers.keys()].some(name=>fields.has(name.toLowerCase().replace(/[-_]/g,"").replace(/^x/,"").replace(/^momo/,"")));
}

function matchesIdentity(row:CloudHomeMachine,identity:CloudHomeSelfIdentity):boolean {
  return row.machine_id===identity.machineId && row.role===identity.role && row.public_origin===identity.publicOrigin && row.team_id===identity.teamId;
}

async function authenticate(client:PoolClient,token:string,identity:CloudHomeSelfIdentity,now:Date):Promise<CloudHomeMachine>{
  if(!/^mch_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(token))throw invalid();
  const hash=hashRuntimeToken(token);
  const binding=(await client.query<{binding_id:string}>("SELECT binding_id FROM momo_cloud_homes WHERE machine_token_hash=$1",[hash])).rows[0];
  const machine=binding?await lockCloudHomeMachine(client,binding.binding_id):null;
  now=new Date(Math.max(now.getTime(),(await databaseTime(client)).getTime()));
  if(!machine || machine.machine_token_hash!==hash || !cloudHomeMachineActive(machine,now))throw invalid();
  if(!matchesIdentity(machine,identity))throw new PlatformError(403,"cloud_home_identity_mismatch","Cloud home 身份与登记信息不一致。");
  return machine;
}

async function assigned(client:PoolClient,bindingId:string):Promise<ModelAssignment|null>{
  const row=(await client.query<{revision:number;catalog:ModelCatalog;credential_quota:number;credential_ttl_seconds:number}>("SELECT * FROM momo_cloud_home_assignments WHERE binding_id=$1 AND cleared_at IS NULL FOR UPDATE",[bindingId])).rows[0];
  return row?{revision:row.revision,catalog:row.catalog,credentialQuota:String(row.credential_quota),credentialTtlSeconds:row.credential_ttl_seconds}:null;
}

function bearerContext(id:string,machine:CloudHomeMachine,expires:Date){
  return {version:1 as const,purpose:"cloud-home-model",subjectId:machine.binding_id,keyId:id,operationId:`${machine.generation}:${machine.model_epoch}`,expiresAt:Math.floor(expires.getTime()/1000)};
}

async function bearer(client:PoolClient,machine:CloudHomeMachine,assignment:ModelAssignment,credential:RuntimeCredentialRow,key:Buffer,now:Date):Promise<{token:string;expiresAt:Date}>{
  const existing=(await client.query<{id:string;cloud_home_generation:number;cloud_home_model_epoch:number;assignment_revision:number;token_hash:string;sealed_value:string;expires_at:Date}>(
    "SELECT * FROM momo_model_bearers WHERE cloud_home_binding_id=$1 AND purpose='cloud_home_gateway' AND revoked_at IS NULL",[machine.binding_id])).rows[0];
  if(existing && existing.cloud_home_generation===machine.generation && existing.cloud_home_model_epoch===machine.model_epoch && existing.assignment_revision===assignment.revision
    && existing.expires_at.getTime()>=now.getTime()+60_000 && existing.expires_at<=machine.machine_expires_at){
    const token=openRuntimeSecret(key,bearerContext(existing.id,machine,existing.expires_at),existing.sealed_value);
    if(!/^mchm_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(token) || hashRuntimeToken(token)!==existing.token_hash)throw new PlatformError(503,"cloud_home_unavailable","Cloud home 模型凭据暂时不可用。");
    await client.query("UPDATE momo_model_bearers SET credential_id=$2 WHERE id=$1",[existing.id,credential.id]);
    return {token,expiresAt:existing.expires_at};
  }
  await client.query("UPDATE momo_model_bearers SET revoked_at=$2 WHERE cloud_home_binding_id=$1 AND revoked_at IS NULL",[machine.binding_id,now]);
  const id=randomUUID(),token=`mchm_${randomBytes(32).toString("base64url")}`;
  const expiresAt=new Date(Math.floor(Math.min(now.getTime()+20*60_000,machine.machine_expires_at.getTime())/1000)*1000);
  await client.query(`INSERT INTO momo_model_bearers(id,purpose,organization_id,cloud_home_binding_id,cloud_home_generation,cloud_home_model_epoch,assignment_revision,credential_id,token_hash,sealed_value,expires_at)
    VALUES ($1,'cloud_home_gateway',NULL,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,machine.binding_id,machine.generation,machine.model_epoch,assignment.revision,credential.id,hashRuntimeToken(token),sealRuntimeSecret(key,bearerContext(id,machine,expiresAt),token),expiresAt]);
  return {token,expiresAt};
}

type Context={request:Request;pool:Pool;gateway?:NewApiGateway;secretKey?:Buffer;now?:()=>Date};

async function selfSnapshot({pool,gateway,secretKey,now:clock}:Context,token:string,identity:CloudHomeSelfIdentity):Promise<CloudHomeModelSnapshot>{
  const initial=await transaction(pool,async client=>{
    const now=clock?clock():await databaseTime(client);
    const machine=await authenticate(client,token,identity,now);
    return {machine,assignment:await assigned(client,machine.binding_id)};
  });
  let models:CloudHomeModelSnapshot["models"]={status:"unconfigured"};
  let catalog:ModelCatalog|undefined;
  if(initial.assignment){
    if(!initial.machine.wallet_id)models={status:"wallet_inactive"};
    else if(!gateway || !secretKey)models={status:"unavailable"};
    else {
      try {
        const wallet=await gateway.readAccount(initial.machine.billing_account_id);
        if(wallet.walletId!==initial.machine.wallet_id || BigInt(wallet.quota)<=0)models={status:"unavailable"};
        else {
          catalog=await listAssignedModels(gateway,initial.machine.billing_account_id,initial.assignment);
          models={status:Object.values(catalog).flat().length?"pending":"unavailable"};
        }
      }catch{models={status:"unavailable"};}
    }
  }
  return transaction(pool,async client=>{
    let now=clock?clock():await databaseTime(client);
    const machine=await authenticate(client,token,identity,now);
    if(machine.binding_id!==initial.machine.binding_id || machine.generation!==initial.machine.generation || machine.model_epoch!==initial.machine.model_epoch || machine.access_epoch!==initial.machine.access_epoch || machine.wallet_id!==initial.machine.wallet_id)throw changed();
    let expiresAt=Math.min(now.getTime()+60_000,machine.machine_expires_at.getTime());
    if(models.status==="pending" && catalog && secretKey){
      const subject=cloudHomeSubject(machine);
      let result:Awaited<ReturnType<typeof scheduleRuntimeCredential>>;
      try{result=await scheduleRuntimeCredential(client,subject,now);}
      catch(error){if(!(error instanceof PlatformError) || error.code!=="runtime_key_limit_reached")throw error;result={status:"pending"};models={status:"unavailable"};}
      if(result.status==="ready"){
        const authority=await lockRuntimeAuthority(client,subject,now);
        await lockSubjectBearers(client,subject);
        const credential=(await lockSubjectCredentials(client,subject)).find(row=>row.id===result.credentialId);
        now=new Date(Math.max(now.getTime(),(await databaseTime(client)).getTime()));
        if(credential?.status==="ready" && matchesRuntimeAuthority(credential,authority,now)){
          const access=await bearer(client,machine,authority.assignment,credential,secretKey,now);
          expiresAt=Math.min(now.getTime()+60_000,machine.machine_expires_at.getTime(),access.expiresAt.getTime(),credentialDeadline(credential));
          models={status:"ready",catalog,token:access.token,tokenExpiresAt:access.expiresAt.getTime()};
        }
      }
    }
    now=new Date(Math.max(now.getTime(),(await databaseTime(client)).getTime()));
    if(!cloudHomeMachineActive(machine,now) || expiresAt<=now.getTime())throw invalid();
    await client.query("UPDATE momo_cloud_homes SET last_seen_at=$2,model_lease_expires_at=$3 WHERE binding_id=$1",[machine.binding_id,now,models.status==="ready"?new Date(expiresAt):null]);
    return {...identity,version:1,bindingId:machine.binding_id,generation:machine.generation,accessEpoch:machine.access_epoch,modelEpoch:machine.model_epoch,issuedAt:now.getTime(),expiresAt,models};
  });
}

async function roster(context:Context,token:string,input:z.infer<typeof rosterInput>):Promise<CloudHomeRoster>{
  return transaction(context.pool,async client=>{
    const machine=await authenticate(client,token,input,context.now?context.now():await databaseTime(client));
    if(machine.role!=="team")throw new PlatformError(403,"cloud_home_team_required","此 Cloud home 没有团队名单。");
    if(machine.generation!==input.generation || machine.access_epoch!==input.accessEpoch)throw changed();
    const rows=(await client.query<{user_id:string;role:"owner"|"admin"|"member";authorization_version:number}>(`SELECT m.user_id,m.role,m.authorization_version
      FROM momo_memberships m JOIN "user" u ON u.id=m.user_id AND u."emailVerified"=true
      WHERE m.organization_id=$1 AND m.user_id=ANY($2::text[]) ORDER BY m.user_id`,[machine.organization_id,input.subjects])).rows;
    const members:CloudHomeRoster["members"]=Object.create(null);
    for(const id of input.subjects)members[id]=null;
    for(const row of rows)members[row.user_id]={role:row.role,membershipVersion:row.authorization_version};
    if(!cloudHomeMachineActive(machine,new Date(Math.max(context.now?.().getTime()??0,(await databaseTime(client)).getTime()))))throw invalid();
    return {version:1,bindingId:machine.binding_id,generation:machine.generation,accessEpoch:machine.access_epoch,modelEpoch:machine.model_epoch,members};
  });
}

export async function handleCloudHomeSelf(context:Context):Promise<Response|null>{
  const {request}=context,url=new URL(request.url);
  if(!isCloudHomeSelfPath(url.pathname))return null;
  try{
    if(url.search || url.hash)throw new PlatformError(400,"invalid_target","请求地址无效。");
    if(request.method!=="POST")return new Response(null,{status:405,headers:{allow:"POST","cache-control":"no-store"}});
    const token=/^Bearer (mch_[A-Za-z0-9_-]+)$/.exec(request.headers.get("authorization")??"")?.[1];
    if(!token)throw invalid();
    if(hasCloudAuthorityHeader(request.headers))throw new PlatformError(400,"invalid_cloud_home_metadata","Cloud home 请求不能指定授权主体。");
    if(request.headers.get("content-type")?.split(";",1)[0].trim().toLowerCase()!=="application/json")throw new PlatformError(415,"json_required","请使用 JSON 提交请求。");
    if((request.headers.get("content-encoding")??"identity").toLowerCase()!=="identity")throw new PlatformError(415,"identity_required","Cloud home 请求不能压缩。");
    const text=await request.text();
    if(Buffer.byteLength(text)>cloudHomeSelfBodyLimit)throw new PlatformError(413,"body_too_large","请求内容过大。");
    let value:unknown;
    try{value=JSON.parse(text);}catch{throw new PlatformError(400,"invalid_json","请求 JSON 无效。");}
    if(url.pathname===rosterPath)return json(await roster(context,token,rosterInput.parse(value)));
    return json(await selfSnapshot(context,token,selfInput.parse(value)));
  }catch(error){
    const failure=error instanceof PlatformError?error:error instanceof z.ZodError?new PlatformError(400,"invalid_request","请检查请求字段和格式。"):new PlatformError(503,"cloud_home_unavailable","Cloud home 平台暂时不可用。");
    return json({error:{code:failure.code,message:failure.message}},failure.status);
  }
}
