import {request as https} from 'node:https';
import {request as http} from 'node:http';
import {isIP,type Socket} from 'node:net';
import {createHash,X509Certificate} from 'node:crypto';
import {readFileSync,readlinkSync,readdirSync,statSync,lstatSync,realpathSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {withDiagnosticJoin} from './fleet-diagnostic-join.ts';
import {readFleetProvisionRootFile,sameFleetProvisionFile} from './fleet-provision-assets.ts';
const fail=():never=>{throw Error('diagnostic_closed_route_unproven');};
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export function verifyClosedRouteGraph(data:unknown,host:string){
 const config=data as {apps?:{http?:{servers?:Record<string,{listen?:string[];routes?:{match?:{host?:string[]}[];handle?:unknown[];terminal?:boolean}[];errors?:unknown}>}}};
 const sites=Object.values(config.apps?.http?.servers??{}).filter(server=>server.listen?.some(l=>l.endsWith(':443')));if(sites.length!==1||sites[0]!.errors)fail();
 const root=sites[0]!.routes;if(!Array.isArray(root))return fail();let matches=0;
 for(const r of root){if(!r.match||r.match.length!==1||!Array.isArray(r.match[0]?.host)||Object.keys(r.match[0]).join()!=='host')fail();const names=r.match![0]!.host!;if(names.some(name=>!/^([a-z0-9-]+\.)+[a-z0-9-]+$/u.test(name)))fail();if(!names.includes(host))continue;
  const reply={handler:'static_response',body:'This workspace is not available.',status_code:503},sub={handler:'subroute',routes:[{handle:[reply]}]};
  if(!same(Object.keys(r).sort(),['handle','match','terminal'])||!same(names,[host])||r.terminal!==true||!same(r.handle,[sub])&&!same(r.handle,[reply]))fail();matches++;
 }if(matches!==1)fail();
}
function caddy(){const path='/sys/fs/cgroup/system.slice/caddy.service/cgroup.procs',read=(p:string)=>readFileSync(p,'utf8'),pids=read(path);if(!/^[1-9][0-9]{0,8}\n$/u.test(pids))return fail();const pid=Number(pids),base='/proc/'+pid+'/',exe='/usr/bin/caddy';const stat=()=>{const raw=read(base+'stat');return raw.slice(raw.lastIndexOf(')')+2).split(' ')[19];};const start=stat(),st=statSync(exe,{bigint:true});const current=()=>{const processExe=statSync(base+'exe',{bigint:true});if(read(path)!==pids||read(base+'cgroup')!=='0::/system.slice/caddy.service\n'||readlinkSync(base+'exe')!==exe||processExe.dev!==st.dev||processExe.ino!==st.ino||readlinkSync(base+'ns/net')!==readlinkSync('/proc/self/ns/net')||!start||stat()!==start)fail();};current();
 const peer=(s:Socket,port:number)=>{current();if(s.localAddress!=='127.0.0.1'||!s.localPort||s.remoteAddress!=='127.0.0.1'||s.remotePort!==port)fail();const hexPort=(n:number)=>n.toString(16).toUpperCase().padStart(4,'0');const matches:string[]=[];
  for(const [name,addr] of [['tcp','0100007F'],['tcp6','0000000000000000FFFF00000100007F']] as const){for(const row of read(base+'net/'+name).trim().split('\n').slice(1)){const f=row.trim().split(/\s+/u);if(f[1]===addr+':'+hexPort(port)&&f[2]===addr+':'+hexPort(s.localPort!)&&f[3]==='01')matches.push(f[9]!);}}
  if(matches.length!==1||! /^[1-9][0-9]*$/u.test(matches[0]!))fail();const fds=readdirSync(base+'fd');if(fds.length>8192||!fds.some(fd=>{try{return readlinkSync(base+'fd/'+fd)==='socket:['+matches[0]+']';}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return false;throw e;}}))fail();current();};return {current,peer,exe};}
function siteHost(origin:string){const u=new URL(origin);if(u.origin!==origin||u.protocol!=='https:'||u.port||u.username||u.password||isIP(u.hostname)||! /^[a-z][a-z0-9-]{1,30}\.[a-z0-9.-]+$/u.test(u.hostname))return fail();return u.hostname;}
export function parseClosedRouteAdmission(host:string,receipt:Buffer,ca?:Buffer){
 const p=JSON.parse(receipt.toString()),digest=/^[a-f0-9]{64}$/u;
 if(!p||![1,2].includes(p.version)||p.host!==host||typeof p.executable!=='string'||!digest.test(p.executable)||typeof p.config!=='string'||!digest.test(p.config))fail();
 const canonical={version:p.version,host,executable:p.executable,config:p.config,...(p.version===2?{caSha256:p.caSha256}:{})};
 if(!receipt.equals(Buffer.from(JSON.stringify(canonical)+'\n')))fail();
 if(p.version===2){if(!ca||ca.length>8192||sha(ca)!==p.caSha256||!/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n$/u.test(ca.toString('latin1'))||!new X509Certificate(ca).ca)fail();}else if(ca!==undefined)fail();
 return {identity:sha(Buffer.from('momo.fleet.closed-site-trust.v1\n'+sha(receipt)+'\n'+(ca?sha(ca):'public')+'\n')),config:p.config as string,executable:p.executable as string,tls:{servername:host,rejectUnauthorized:true,...(ca?{ca}:{})}};
}
async function openSiteAdmission(origin:string,check:()=>void){
 const host=siteHost(origin),base='/etc/momo-fleet-bootstrap/diagnostic-caddy/'+host;
 const file=async(path:string,limit:number)=>{const before=lstatSync(path,{bigint:true});const bytes=await readFleetProvisionRootFile(path,limit,[0o400n]);const current=()=>{if(realpathSync(path)!==path||!sameFleetProvisionFile(before,lstatSync(path,{bigint:true})))fail();};current();check();return {bytes,current};};
 const receipt=await file(base+'.json',1024),version=JSON.parse(receipt.bytes.toString()).version;
 const ca=version===2?await file(base+'.ca.pem',8192):undefined;const admission=parseClosedRouteAdmission(host,receipt.bytes,ca?.bytes),current=()=>{receipt.current();ca?.current();check();};current();return {...admission,host,current};
}
export async function closedSiteTrustIdentity(origin:string,check:()=>void){return (await openSiteAdmission(origin,check)).identity;}
export async function readClosedDiagnosticSite(origin:string,signal:AbortSignal,check:()=>void,trustIdentity:string){
 const expected=await openSiteAdmission(origin,check),host=expected.host;if(expected.identity!==trustIdentity)fail();
 const proc=caddy(),current=()=>{expected.current();signal.throwIfAborted();proc.current();};current();const exe=sha(await readFleetProvisionRootFile(proc.exe,256<<20,[0o755n]));current();if(expected.executable!==exe)fail();
 const read=async(tls:boolean)=>{current();const port=tls?443:2019,req=(tls?https:http)({hostname:'127.0.0.1',port,...(tls?expected.tls:{}),path:tls?'/':'/config/',method:'GET',headers:{host:tls?host:'localhost:2019','accept-encoding':'identity','connection':'keep-alive'},signal,agent:false});const done=new Promise<void>(r=>req.once('close',r));let fault:unknown;req.on('error',e=>{fault??=e;});const timer=setTimeout(()=>req.destroy(Error('diagnostic_site_timeout')),3000);
 return withDiagnosticJoin(()=>new Promise<Buffer>((resolve,reject)=>{req.once('error',reject);req.once('response',res=>{const chunks:Buffer[]=[];let size=0;res.once('error',reject);try{current();proc.peer(res.socket,port);if(res.statusCode!==(tls?503:200)||res.headers.location||res.headers['content-encoding'])fail();}catch(e){reject(e);return;}res.on('data',(b:Buffer)=>{if((size+=b.length)>(tls?128:1<<20))req.destroy(Error('diagnostic_site_body'));else chunks.push(b);});res.once('end',()=>{try{if(!res.complete)fail();current();resolve(Buffer.concat(chunks));}catch(e){reject(e);}});});current();req.end();}),async()=>{clearTimeout(timer);req.destroy();await done;if(fault!==undefined)throw fault;},current);};
 const config=await read(false);if(sha(config)!==expected.config)fail();verifyClosedRouteGraph(JSON.parse(config.toString()),host);if((await read(true)).toString()!=='This workspace is not available.'||!config.equals(await read(false)))fail();current();
}
