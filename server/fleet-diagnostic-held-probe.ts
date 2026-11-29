import {Socket} from 'node:net';
import {lstatSync,readFileSync,readlinkSync,statSync} from 'node:fs';
import {parseFleetParentAdmission,parseFleetReopenRequest,validateFleetWorkerSelector} from './fleet-systemd/reopen-records.ts';
import {systemdBoot,systemdRead,systemdProcess,systemdInstaller} from './fleet-systemd/authority.ts';
import {parseFleetPublication,serializeFleetPublication} from './fleet-publication.ts';
import {parseFleetRegistryV2} from './fleet-registry.ts';
import {diagnosticBootMillis} from './fleet-diagnostic-lease.ts';
import {byteDigest} from './fleet-diagnostic-transition.ts';
import {evidenceDigest,checkEffectChain,openEffectDirectory,parseDiagnosticStartReceipt} from './fleet-diagnostic-evidence.ts';
import {readDiagnosticPeer} from './fleet-diagnostic-proc.ts';
import {openDiagnosticConnection} from './fleet-diagnostic-probe.ts';
import {ownDiagnosticSocket,withDiagnosticJoin} from './fleet-diagnostic-join.ts';
import {readFleetProvisionSourceContext} from './fleet-source-context.ts';
import type {independentlyMeasure} from './fleet-diagnostic-independent.ts';
type Request=Parameters<typeof independentlyMeasure>[0];
const fail=():never=>{throw Error('diagnostic_held_probe_refused');};
function checkWorkerLock(pid:number){
 const path='/var/lib/openmausbot/.fleet/host.lock',s=lstatSync(path,{bigint:true});
 if(!s.isFile()||s.uid!==0n||s.gid!==0n||s.nlink!==1n||s.size!==0n||(s.mode&0o7777n)!==0o600n)fail();
 const major=((s.dev>>8n)&0xfffn)|((s.dev>>32n)&0xfffff000n),minor=(s.dev&0xffn)|((s.dev>>12n)&0xffffff00n);
 const locks=readFileSync('/proc/locks','ascii');if(locks.length>1024*1024)fail();let count=0;
 for(const line of locks.split('\n')){const m=/^\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+(\d+)\s+([0-9a-f]+):([0-9a-f]+):(\d+)\s+0\s+EOF$/iu.exec(line);if(m&&m[1]===String(pid)&&BigInt('0x'+m[2])===major&&BigInt('0x'+m[3])===minor&&BigInt(m[4]!)===s.ino)count++;}
 const now=lstatSync(path,{bigint:true});if(count!==1||now.dev!==s.dev||now.ino!==s.ino||now.ctimeNs!==s.ctimeNs)fail();
}
export function nextDiagnosticAck(prefix:string,part:Buffer,receipt:string){
 const next=prefix+part.toString('latin1');if(next.length>68||!('A1 '+receipt+'\n').startsWith(next))return fail();return next;
}
export async function runHeldDiagnosticProbe(input:Request,exec:string,signal:AbortSignal){
 const activeBytes=systemdRead('/etc/openmausbot/fleet-parent.json',false),active=parseFleetParentAdmission(activeBytes),sel=systemdRead('/etc/momo-fleet-bootstrap/reopen.json','private',512),selector=parseFleetReopenRequest(sel);validateFleetWorkerSelector(active,selector);
 const control=new Socket({fd:3,readable:true,writable:true}),store=openEffectDirectory(input.child);let ack='',waiting=false,receipt='';const denied=()=>control.destroy(Error('diagnostic_probe_control'));
 control.on('data',part=>{if(!waiting||!Buffer.isBuffer(part))return denied();try{ack=nextDiagnosticAck(ack,part,receipt);}catch{denied();}});
 const identity=store.read(5).body as Awaited<ReturnType<typeof import('./fleet-diagnostic-transition.ts').measureTransition>>['identity'];
 const start=parseDiagnosticStartReceipt(store.read(10).body),namespace=`net:[${start.namespace.inode}]`,host=readlinkSync('/proc/'+active.helperPid+'/ns/net');
 const commandPath='/var/lib/openmausbot/.fleet/jobs/'+input.child+'.json',registryPath='/etc/openmausbot/fleet.json',original=systemdRead(commandPath,false,8<<20),registryBytes=systemdRead(registryPath,false,8<<20),child=parseFleetPublication(original);
 const before=()=>{signal.throwIfAborted();checkWorkerLock(input.worker);const me=systemdProcess(process.ppid),w=systemdProcess(input.worker);
  if(input.sequence!==11||input.child!==identity.child||selector.purpose!=='diagnostic'||process.ppid!==identity.monitor.pid||me.pid!==active.helperPid||me.start!==identity.monitor.start||me.executable!==systemdInstaller||me.parentPid!==active.pid||w.start!==identity.worker.start||w.pid!==identity.worker.pid||w.parentPid!==active.pid||systemdBoot()!==identity.boot||active.boot!==identity.boot||input.expires!==identity.expires||input.grant!==identity.grant||input.seed!==identity.seed||Date.now()>=input.expires||diagnosticBootMillis()+10>=input.bootExpires||readlinkSync('/proc/self/ns/net')!==namespace||namespace===host||!systemdRead('/etc/openmausbot/fleet-parent.json',false).equals(activeBytes)||!systemdRead('/etc/momo-fleet-bootstrap/reopen.json','private',512).equals(sel)||!systemdRead(registryPath,false,8<<20).equals(registryBytes))fail();
  const bytes=systemdRead(commandPath,false,8<<20);if(!bytes.equals(original)){if(!waiting||!receipt)fail();const cp=parseFleetPublication(bytes),last=cp.record.checkpoints.at(-1);if(cp.record.checkpoints.length!==12||last?.evidenceSha256!==receipt||checkEffectChain(cp.record.checkpoints,identity.sourcePublication,store)!==receipt||serializeFleetPublication({...cp,record:{...cp.record,checkpoints:cp.record.checkpoints.slice(0,-1)}})!==original.toString())fail();}
  signal.throwIfAborted();if(Date.now()>=input.expires||diagnosticBootMillis()+10>=input.bootExpires)fail();
 };
 const owner=ownDiagnosticSocket(control,signal,before,10000),current=()=>{owner.check();if(control.destroyed||control.readableEnded||!control.writable)fail();};
 try{return await withDiagnosticJoin(async()=>{
  current();if(byteDigest(original)!==input.publication||child.record.checkpoints.length!==11||checkEffectChain(child.record.checkpoints,identity.sourcePublication,store)!==input.effect||byteDigest(registryBytes)!==identity.registry||exec!==[start.managerJob,start.replyCookie,start.invocation,start.main.pid,start.main.start,start.consumed].join(' ')||start.boot!==identity.boot||start.uid!==identity.uid||start.gid!==identity.gid)fail();
  const registry=parseFleetRegistryV2(registryBytes.toString()),row=registry.workspaces[identity.slug],r=row?.reservation;if(!r||row?.activeJobId!==input.child||r.workspaceId!==identity.workspace)return fail();
  const source=await readFleetProvisionSourceContext(identity.source);current();const root=`/opt/momo/releases/${identity.release.version}-${identity.release.archive}`,node=root+'/runtime/node',st=statSync(node,{bigint:true});if(start.executableInode!==`${st.dev}:${st.ino}`)fail();
  const unit={unit:start.unit,boot:start.boot,active:'active',sub:'running',job:0,invocation:start.invocation,mainPid:start.main.pid,loadedNode:node};
  const pin={slug:r.slug,port:r.port,uid:r.uid,gid:r.gid,dataDir:r.dataDir,publicOrigin:source.seedMetadata.publicOrigin,version:identity.release.version,sha256:identity.release.archive};
  const health={workspaceId:r.workspaceId,workspaceSlug:r.slug,bindingId:identity.binding,release:{version:identity.release.version,sourceCommit:identity.release.sourceCommit,buildId:identity.release.buildId,artifactSha256:identity.release.archive}};
  const peer=await openDiagnosticConnection({port:r.port,identity:health,signal,check:current,prove:async socket=>readDiagnosticPeer(pin,unit,socket,namespace,host,start)});
  return withDiagnosticJoin(async()=>{const proof=await peer.proof();await peer.getIdentity();await peer.proof();current();
   receipt=store.publish(12,input.effect,{start:evidenceDigest(store.read(10)),proof:evidenceDigest(proof),response:evidenceDigest({app:'openmausbot',fleet:health}),scope:'diagnostic-identity-v1'},()=>{peer.check();current();});current();waiting=true;
   await new Promise<void>((resolve,reject)=>{const clean=()=>{control.off('data',received);control.off('error',bad);control.off('close',bad);control.off('end',bad);};const bad=()=>{clean();reject(Error('diagnostic_checkpoint_transport'));};const received=()=>{if(ack==='A1 '+receipt+'\n'){clean();resolve();}};control.on('data',received);control.once('error',bad);control.once('end',bad);control.once('close',bad);current();control.write('P1 '+receipt+'\n');});
   current();if(systemdRead(commandPath,false,8<<20).equals(original))fail();await peer.proof();current();return receipt;
  },peer.close,current);
 },owner.close,before);}finally{store.close();}
}
