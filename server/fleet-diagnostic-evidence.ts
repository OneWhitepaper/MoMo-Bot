import {createHash,randomUUID} from 'node:crypto';
import {constants,closeSync,fstatSync,fsyncSync,linkSync,lstatSync,mkdirSync,openSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {z} from 'zod';
import {canonicalFleetJSON} from '../packages/platform-contracts/src/fleet-command-fingerprint.ts';
const digest=z.string().regex(/^[a-f0-9]{64}$/u),uuid=z.uuid(),counter=z.string().regex(/^[1-9][0-9]{0,19}$/u),integer=z.number().int().positive().safe();
const proc=z.strictObject({pid:integer,start:counter});
const namespace=z.strictObject({device:counter,inode:counter,policy:digest,linksRoutes:digest});
const release=z.strictObject({version:z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/u),architecture:z.literal('arm64'),sourceCommit:z.string().regex(/^[a-f0-9]{40}$/u),buildId:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u),archive:digest,manifest:digest,qualified:digest,node:digest,cli:digest,index:digest,entry:digest});
const scope=z.strictObject({host:uuid,generation:uuid,revision:integer,source:uuid,child:uuid,sourceCommand:digest,sourcePublication:digest,observation:digest,childCommand:digest,claim:uuid,grant:digest,seed:digest,seedRef:uuid,materialRevision:integer,expires:integer,workspace:uuid,binding:uuid,slug:z.string().regex(/^[a-z][a-z0-9-]{1,30}$/u),uid:integer.min(1000).max(4294967294),gid:integer,port:integer.min(1024).max(65534),webhook:integer,registry:digest,boot:uuid,parent:proc,worker:proc,monitor:proc,owner:digest,siteTrust:digest,loader:digest,gateImage:z.strictObject({abi:z.literal('aarch64-linux-static-v1'),path:z.literal('/usr/libexec/momo-fleet/diagnostic-gate-v1'),sha256:digest,device:counter,inode:counter}),release,privateAssets:digest,sourceUnit:digest,derivedUnit:digest,selection:digest,isolation:digest,gate:digest,inventory:digest,transform:z.literal('cold-to-gated-named-v2'),transformSha256:digest,policy:digest,hostFence:digest}).refine(s=>s.child!==s.source&&s.uid===s.gid&&s.webhook===s.port+1&&new Set([s.parent.pid,s.worker.pid,s.monitor.pid]).size===3);
const invocation=z.strictObject({boot:uuid,unit:z.string().regex(/^openmausbot@[a-z][a-z0-9-]{1,30}\.service$/u),invocation:z.string().regex(/^(?!0{32}$)[0-9a-f]{32}$/u),managerJob:integer,replyCookie:counter,consumed:digest,listener:counter,main:proc,server:proc,cgroup:z.string().regex(/^\/system.slice\/openmausbot@[a-z][a-z0-9-]{1,30}\.service$/u),exe:digest,executableInode:z.string().regex(/^\d+:[1-9]\d*$/u),serverScript:digest,cliScript:digest,uid:integer,gid:integer,namespace});
export function parseDiagnosticStartReceipt(body:unknown){return invocation.parse(body);}
const inactive=z.strictObject({boot:uuid,unit:z.string(),fragment:digest,selection:digest,isolation:digest,gate:digest,namespace,observedMonoUs:counter,mainPid:z.literal(0),active:z.literal('inactive'),jobs:z.literal(0)});
const data=[scope,namespace,z.strictObject({transition:digest,namespace,fragment:digest,selection:digest,isolation:digest,gate:digest,inventory:digest}),z.strictObject({effective:digest,fragment:digest,selection:digest,isolation:digest,gate:digest,reload:digest}),inactive,invocation,z.strictObject({start:digest,scope:z.literal('diagnostic-identity-v1')}),z.strictObject({start:digest,proof:digest,response:digest,scope:z.literal('diagnostic-identity-v1')})] as const;
const fail=():never=>{throw Error('diagnostic_evidence_conflict');};
export const evidenceDigest=(value:unknown)=>createHash('sha256').update('momo.fleet.contained-start.v1\n').update(canonicalFleetJSON(value)).digest('hex');
export function effectRecord(seq:number,predecessor:string,input:unknown){
 if(!Number.isSafeInteger(seq)||seq<5||seq>12||!digest.safeParse(predecessor).success)return fail();const body=data[seq-5]!.parse(input);return {version:1,seq,predecessor,body};
}
const dirs=constants.O_DIRECTORY|constants.O_RDONLY|constants.O_NOFOLLOW;
export function bindEffectDirectory(directory:string,uid:number){
 const state=lstatSync(directory,{bigint:true}),held=openSync(directory,dirs);const current=()=>{const observed=fstatSync(held,{bigint:true}),named=lstatSync(directory,{bigint:true});if(observed.dev!==state.dev||observed.ino!==state.ino||named.dev!==state.dev||named.ino!==state.ino||!named.isDirectory()||named.uid!==BigInt(uid)||(named.mode&0o7777n)!==0o700n)fail();};
 const path=(seq:number)=>{if(!Number.isSafeInteger(seq)||seq<5||seq>12)fail();return `${directory}/${seq}.json`;};
 const read=(seq:number)=>{current();const name=path(seq),fd=openSync(name,constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK);try{const s=fstatSync(fd,{bigint:true});if(!s.isFile()||s.uid!==BigInt(uid)||(s.mode&0o7777n)!==0o400n||s.nlink!==1n||s.size<2n||s.size>16384n)fail();const raw=readFileSync(fd,'utf8');const parsed=JSON.parse(raw);const actual=effectRecord(seq,parsed.predecessor,parsed.body);if(raw!==canonicalFleetJSON(actual)+'\n')fail();const after=lstatSync(name,{bigint:true});if(s.dev!==after.dev||s.ino!==after.ino||s.ctimeNs!==after.ctimeNs||s.size!==after.size)fail();current();return actual;}finally{closeSync(fd);}};
 try{current();}catch(e){closeSync(held);throw e;}
 return {read,close:()=>closeSync(held),publish(seq:number,prior:string,input:unknown,authorize?:()=>void){current();const record=effectRecord(seq,prior,input),name=path(seq),tmp=`${directory}/.new-${randomUUID()}`;const fd=openSync(tmp,constants.O_NOFOLLOW|constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY,0o400);try{writeFileSync(fd,canonicalFleetJSON(record)+'\n');fsyncSync(fd);current();authorize?.();linkSync(tmp,name);}finally{try{closeSync(fd);}finally{unlinkSync(tmp);}}fsyncSync(held);authorize?.();if(evidenceDigest(read(seq))!==evidenceDigest(record))fail();return evidenceDigest(record);}};
}
export function openEffectDirectory(child:string){
 uuid.parse(child);const root='/var/lib/.momo-diagnostic';for(const p of ['/','/var',dirname(root)]){const s=lstatSync(p);if(!s.isDirectory()||s.uid!==0||s.gid!==0||s.mode&0o022)fail();}
 for(const p of [root,root+'/'+child]){try{mkdirSync(p,{mode:0o700});const fd=openSync(dirname(p),dirs);try{fsyncSync(fd);}finally{closeSync(fd);}}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}const s=lstatSync(p);if(!s.isDirectory()||s.uid!==0||s.gid!==0||(s.mode&0o7777)!==0o700)fail();}
 return bindEffectDirectory(root+'/'+child,0);
}

export function checkEffectChain(records:readonly {sequence:number;evidenceSha256?:string}[],source:string,store:Pick<ReturnType<typeof bindEffectDirectory>,'read'>){
  let prior=source;for(let seq=5;seq<=records.length;seq++){const cp=records[seq-1]!,file=store.read(seq);if(cp.sequence!==seq||file.predecessor!==prior||evidenceDigest(file)!==cp.evidenceSha256)fail();prior=cp.evidenceSha256!;}return prior;
}
