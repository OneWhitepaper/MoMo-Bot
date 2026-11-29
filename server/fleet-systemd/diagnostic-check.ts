import {readFleetProvisionRootFile} from '../fleet-provision-assets.ts';
import {runHeldDiagnosticProbe} from '../fleet-diagnostic-held-probe.ts';
import {obtainOriginalDiagnosticLease} from '../fleet-diagnostic-lease.ts';
import {byteDigest} from '../fleet-diagnostic-transition.ts';
import {observeIssuedListener} from '../fleet-diagnostic-proc.ts';
import {setTimeout as delay} from 'node:timers/promises';
import {statSync,readSync} from 'node:fs';
import {systemdInstaller,systemdProcess} from './authority.ts';
import {independentlyMeasure} from '../fleet-diagnostic-independent.ts';
import {createDiagnosticNamespace,readDiagnosticNamespace} from '../fleet-diagnostic-netns.ts';
import {openEffectDirectory,evidenceDigest} from '../fleet-diagnostic-evidence.ts';
const parent=systemdProcess(process.ppid);
if(process.platform!=='linux'||process.geteuid?.()!==0||process.getegid?.()!==0||process.argv.length!==2||parent.executable!==systemdInstaller||parent.cmdline.join('\0')!==systemdInstaller+'\0reopen\0')throw Error('diagnostic_monitor_required');
const buf=Buffer.alloc(1024);let len=0;
while(len<buf.length){const n=readSync(0,buf,len,buf.length-len,null);if(!n)break;len+=n;}
const line=buf.toString('utf8',0,len),lease=/^lease ([a-f0-9-]{36}) ([1-9][0-9]{0,9}) ([0-9a-f]{64})\n$/u.exec(line);
if(lease&&lease[0]===line){const measured=await obtainOriginalDiagnosticLease(lease[1]!,Number(lease[2]),lease[3]!,AbortSignal.timeout(50000));process.stdout.write([measured.expires,measured.bootExpires,measured.grant.inputDigest,measured.seed.materialSha256,byteDigest(measured.seed.token+'\n')].join(' ')+'\n'+JSON.stringify(measured)+'\n');}else{
const [base,context,...extra]=line.trimEnd().split(' @ ');if(extra.length||!base||line!==[base,...(context?[context]:[])].join(' @ ')+'\n')throw Error('diagnostic_frame');
const request=/^(network|check|publish|configured|before|started|probe) ([a-f0-9-]{36}) ([1-9][0-9]{0,9}) (5|7|9|11) ([a-f0-9]{64}) ([a-f0-9]{64}) ([1-9][0-9]{0,15}) ([1-9][0-9]{0,15}) ([a-f0-9]{64}) ([a-f0-9]{64}) ([a-f0-9]{64})$/u.exec(base);
if(!request||request[0]!==base||len===buf.length)throw Error('diagnostic_frame');
const seq=Number(request[4]),signal=AbortSignal.timeout(60000);
const input={child:request[2]!,worker:Number(request[3]),sequence:seq,effect:request[5]!,publication:request[6]!,expires:Number(request[7]),bootExpires:Number(request[8]),grant:request[9]!,seed:request[10]!,tokenHash:request[11]!};
if(request[1]==='probe'){if(seq!==11||!context)throw Error('diagnostic_probe_frame');const receipt=await runHeldDiagnosticProbe(input,context,signal);process.stdout.write(receipt+'\n');}else{
const result=await independentlyMeasure(input,request[1]==='publish'?'publish':'check',signal);
if(!['configured','started'].includes(request[1]!)&&context!==undefined)throw Error('diagnostic_frame');
if(request[1]==='before'||request[1]==='started'){
 if(seq!==9)throw Error('diagnostic_frame');const {identity:i,r,unit,current}=result,store=openEffectDirectory(i.child);try{
 const ns=store.read(6).body as {device:string;inode:string;policy:string;linksRoutes:string},root=`/opt/momo/releases/${i.release.version}-${i.release.archive}`,node=root+'/runtime/node',nodeFile=statSync(node,{bigint:true});
 if(request[1]==='before'){current();process.stdout.write([i.uid,i.port,ns.device,ns.inode,i.gateImage.device,i.gateImage.inode,nodeFile.dev,nodeFile.ino,result.source.seedMetadata.publicOrigin,i.boot,i.owner,i.loader].join(' ')+'\n');}
 else{const m=/^([1-9][0-9]{0,9}) ([1-9][0-9]{0,19}) ([a-f0-9]{32}) ([1-9][0-9]{0,9}) ([1-9][0-9]{0,19}) ([a-f0-9]{64})$/u.exec(context??'');if(!m||m[0]!==context)throw Error('diagnostic_exec_context');
 const [job,cookie,inv,pid,ticks,consumed]=m.slice(1) as [string,string,string,string,string,string],named=await readFleetProvisionRootFile('/var/lib/.momo-diagnostic/'+i.child+'/consumed',4096,[0o400n]);current();if(byteDigest(named)!==consumed)throw Error('diagnostic_consumed_conflict');
 const u={boot:i.boot,unit,active:'active',sub:'running',job:0,invocation:inv,mainPid:Number(pid),loadedNode:node},pin={slug:r.slug,uid:r.uid,gid:r.gid,port:r.port,dataDir:r.dataDir,publicOrigin:result.source.seedMetadata.publicOrigin,version:i.release.version,sha256:i.release.archive};
 const proof=await (async()=>{for(let attempt=0;;attempt++){current();try{return observeIssuedListener(pin,u,`net:[${ns.inode}]`,ticks);}catch(e){if(attempt>=40)throw e;await delay(25,undefined,{signal});}}})();current();
 const receipt=store.publish(10,request[5]!,{boot:i.boot,unit,invocation:inv,managerJob:Number(job),replyCookie:cookie,consumed,listener:proof.listener,main:{pid:Number(pid),start:ticks},server:{pid:proof.server,start:proof.serverStart},cgroup:'/system.slice/'+unit,exe:i.release.node,executableInode:proof.executable,serverScript:i.release.index,cliScript:i.release.cli,uid:r.uid,gid:r.gid,namespace:ns},current);current();process.stdout.write(receipt+'\n');}
 }finally{store.close();}
}else if(request[1]==='configured'){
 if(seq!==7||!context)throw Error('diagnostic_frame');const m=/^([1-9][0-9]{0,19}) ([1-9][0-9]{0,19}) (\/org\/freedesktop\/systemd1\/unit\/[A-Za-z0-9_]+) ([1-9][0-9]{0,19})$/u.exec(context);if(!m||m[0]!==context)throw Error('diagnostic_manager_frame');
 const {current,identity,fragment,unit}=result,store=openEffectDirectory(identity.child);try{const namespace=store.read(6).body,hashes={fragment:fragment.unitSha256,selection:fragment.selectionSha256,isolation:fragment.isolationSha256,gate:fragment.gateSha256};
 current();const hash=store.publish(8,request[5]!,{...hashes,effective:evidenceDigest({unit,...hashes,object:m[3],inventory:identity.inventory}),reload:evidenceDigest({reload:m[1],load:m[2],owner:identity.owner,boot:identity.boot})},current);current();store.publish(9,hash,{boot:identity.boot,unit,...hashes,namespace,observedMonoUs:m[4],mainPid:0,active:'inactive',jobs:0},current);current();process.stdout.write(hash+'\n');}finally{store.close();}
}else if(request[1]==='network'){
 if(seq!==5)throw Error('diagnostic_frame');
 const {current,identity,r}=result,store=openEffectDirectory(identity.child);
 try{current();await createDiagnosticNamespace(r,signal,current);current();const ns=await readDiagnosticNamespace(r,signal,current);current();const hash=store.publish(6,request[5]!,{device:ns.device,inode:ns.inode,linksRoutes:ns.linksRoutes,policy:identity.policy},current);current();process.stdout.write(hash+'\n');}finally{store.close();}
}else{result.current();process.stdout.write([result.unit,result.scope,result.fragment.unitSha256,result.fragment.selectionSha256,result.fragment.isolationSha256,result.fragment.gateSha256,result.identity.release.archive,result.identity.release.version,result.identity.slug,result.identity.expires].join(' ')+'\n');}
}
}
