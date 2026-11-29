import {evidenceDigest} from './fleet-diagnostic-evidence.ts';
import { spawn } from 'node:child_process';
import { closeSync,constants,fstatSync,lstatSync,openSync,readlinkSync,statfsSync } from 'node:fs';
import { namespaceName, networkRules, measureNetworkState } from './fleet-diagnostic-network.ts';

type Reservation=Parameters<typeof namespaceName>[0];
const stop=():never=>{throw new Error('diagnostic_namespace_unavailable');};
const ip='/usr/sbin/ip',nft='/usr/sbin/nft',nsenter='/usr/bin/nsenter';
type NamespaceAction='up'|'links'|'addresses'|'routes4'|'routes6'|'createPolicy'|'policy'|'identity';
const commands:Record<NamespaceAction,readonly string[]>={up:[ip,'link','set','dev','lo','up'],links:[ip,'-j','-d','link','show'],addresses:[ip,'-j','addr','show'],routes4:[ip,'-4','-j','route','show','table','all'],routes6:[ip,'-6','-j','route','show','table','all'],createPolicy:[nft,'-f','-'],policy:[nft,'-n','list','ruleset'],identity:['/usr/bin/readlink','/proc/self/ns/net']};
async function child(argv:readonly string[],ns:number|undefined,batch:string|undefined,signal:AbortSignal,check:()=>void) {
  signal.throwIfAborted();check();
  const p=spawn(argv[0]!,argv.slice(1),{cwd:'/',env:{LC_ALL:'C',PATH:'/usr/sbin:/usr/bin'},stdio:['pipe','pipe','pipe',...(ns===undefined?[]:[ns])]});
  return new Promise<string>((resolve,reject)=>{
    let failure:unknown,bytes=0;const chunks:Buffer[]=[];
    const fail=(reason:unknown)=>{if(failure!==undefined)return;failure=reason??new Error('namespace_command');try{p.kill('SIGKILL');}catch{}};
    const cancel=()=>fail(signal.reason);const timeout=setTimeout(()=>fail(new Error('namespace_timeout')),8000);
    const monitor=setInterval(()=>{try{check();signal.throwIfAborted();}catch(e){fail(e);}},50);
    p.once('close',(code,term)=>{clearTimeout(timeout);clearInterval(monitor);signal.removeEventListener('abort',cancel);try{signal.throwIfAborted();check();if(failure!==undefined)throw failure;if(code!==0||term)stop();resolve(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));}catch(e){reject(e);}});
    p.on('error',fail);p.stdout!.on('error',fail);p.stderr!.on('error',fail);p.stdin!.on('error',fail);p.stderr!.on('data',()=>fail(new Error('namespace_stderr')));
    p.stdout!.on('data',(part:Buffer)=>{if((bytes+=part.length)>262144)fail(new Error('namespace_output'));else chunks.push(part);});
    signal.addEventListener('abort',cancel,{once:true});if(signal.aborted)cancel();p.stdin!.end(batch);
  });
}
function exactJSON(text:string):unknown {
  const value:unknown=JSON.parse(text);if(text.replace(/"(?:[^"\\]|\\.)*"|[\r\n\t ]+/gu,s=>s.startsWith('"')?s:'')!==JSON.stringify(value))stop();return value;
}
async function inspect(r:Reservation,signal:AbortSignal,check:()=>void,initialize:boolean){
  if(process.platform!=='linux'||process.geteuid?.()!==0||process.getegid?.()!==0)stop();
  const name=namespaceName(r),path='/run/netns/'+name;
  for(const parent of ['/','/run','/run/netns']){const s=lstatSync(parent);if(!s.isDirectory()||s.uid!==0||s.gid!==0||(s.mode&0o7022)!==0)stop();}
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{
    const st=fstatSync(fd,{bigint:true}),held=`net:[${st.ino}]`,host=readlinkSync('/proc/self/ns/net');
    const current=()=>{signal.throwIfAborted();check();const named=lstatSync(path,{bigint:true});if(!named.isFile()||named.dev!==st.dev||named.ino!==st.ino||named.uid!==0n||named.gid!==0n||statfsSync(path).type!==0x6e736673||host===held||readlinkSync('/proc/self/ns/net')!==host)stop();};
    const run=(action:NamespaceAction)=>child([nsenter,'--net=/proc/self/fd/3','--',...commands[action]],fd,action==='createPolicy'?networkRules(r).batch:undefined,signal,current);
    current();if(initialize){if((await run('policy'))!=='')stop();if((await run('up'))!==''||(await run('createPolicy'))!=='')stop();}
    const identity=await run('identity');if(identity!==held+'\n')stop();
    const links=exactJSON(await run('links')),addresses=exactJSON(await run('addresses')),r4=exactJSON(await run('routes4')),r6=exactJSON(await run('routes6'));if(!Array.isArray(r4)||!Array.isArray(r6))return stop();
    const rules=await run('policy');current();const observed=measureNetworkState(r,{netns:held,hostNetns:host,pinnedNetns:held,links,addresses,routes:[...r4,...r6],rules});return {name:observed.namespace,device:String(st.dev),inode:String(st.ino),linksRoutes:evidenceDigest(observed.linksRoutes)};
  }finally{closeSync(fd);}
}
export async function createDiagnosticNamespace(r:Reservation,signal:AbortSignal,check:()=>void){
  if(process.platform!=='linux'||process.geteuid?.()!==0||process.getegid?.()!==0)stop();
  const name=namespaceName(r);if(await child([ip,'netns','add',name],undefined,undefined,signal,check)!=='')stop();
  await inspect(r,signal,check,true);
}
export const readDiagnosticNamespace=(r:Reservation,signal:AbortSignal,check:()=>void)=>inspect(r,signal,check,false);
