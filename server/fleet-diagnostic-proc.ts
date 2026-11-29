import {fstatSync,openSync,closeSync,constants,readFileSync,readdirSync,readlinkSync,statSync} from 'node:fs';
import {isDeepStrictEqual as same} from 'node:util';
import {proveDiagnosticPeer,proveDiagnosticListener} from './fleet-diagnostic-peer.ts';
import {parseDiagnosticStartReceipt} from './fleet-diagnostic-evidence.ts';

type P=Parameters<typeof proveDiagnosticPeer>[0];
type Record=Parameters<typeof proveDiagnosticPeer>[1];
type Unit=Pick<Record,'unit'|'active'|'sub'|'job'|'boot'|'invocation'|'mainPid'|'loadedNode'>;
const fail=():never=>{throw Error('diagnostic_process_unmeasured');};
function text(path:string,limit=131072) {const bytes=readFileSync(path);if(bytes.length>limit)fail();return bytes.toString('utf8');}
const inode=(path:string)=>{const s=statSync(path,{bigint:true});return `${s.dev}:${s.ino}`;};
const ticks=(s:string)=>{const i=s.lastIndexOf(')');if(i<0)return fail();const f=s.slice(i+2).split(' ');if(!/^[1-9][0-9]*$/u.test(f[19]??''))return fail();return{ppid:Number(f[1]),start:f[19]!};};
function proc(pid:number,cgroup:string) {
  if(!Number.isSafeInteger(pid)||pid<=1)return fail();const root=`/proc/${pid}`;
  const held=openSync(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{const path=`/proc/self/fd/${held}`,before=ticks(text(path+'/stat'));
    const status=text(path+'/status').split('\n');const ids=(name:string)=>{const fields=status.filter(s=>s.startsWith(name+':'));if(fields.length!==1)return fail();const tail=fields[0]!.split(':')[1]!.trim();return tail?tail.split(/\s+/u).map(x=>{if(!/^[0-9]+$/u.test(x))return fail();return Number(x);}):[];};
    const exe=readlinkSync(path+'/exe'),execInode=inode(path+'/exe'),argv=text(path+'/cmdline',8192).split('\0');if(argv.pop()!=='')fail();
    const logins=text(path+'/environ',65536).split('\0').filter(x=>x.startsWith('INVOCATION_ID='));if(logins.length!==1)fail();
    const fds=readdirSync(path+'/fd');if(fds.length>4096)fail();const sockets=[];
    for(const fd of fds){try{const f=/^socket:\[([1-9][0-9]*)\]$/u.exec(readlinkSync(path+'/fd/'+fd));if(f)sockets.push(f[1]!);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}}
    const anchor=fstatSync(held,{bigint:true}),named=statSync(root,{bigint:true});if(anchor.dev!==named.dev||anchor.ino!==named.ino||!same(before,ticks(text(path+'/stat')))||text(path+'/cgroup')!==`0::${cgroup}\n`)fail();
    return {pid,...before,uid:ids('Uid'),gid:ids('Gid'),groups:ids('Groups'),exe,argv,cgroup,netns:readlinkSync(path+'/ns/net'),execInode,invocation:logins[0]!.slice('INVOCATION_ID='.length),fds:sockets};
  }finally{closeSync(held);}
}
function tcp(family:4|6,pid:number|string='self'){const rows=text(`/proc/${pid}/net/tcp${family===6?'6':''}`,1048576).trim().split('\n').slice(1);if(rows.length>8192)fail();
  return rows.map(raw=>{const c=raw.trim().split(/\s+/u),ep=(s:string)=>{const [ip,p]=s.split(':');if(!p||!ip||!new RegExp(`^[A-F0-9]{${family===4?8:32}}$`,'u').test(ip)||! /^[0-9A-F]{4}$/u.test(p))return fail();return{address:family===4?[6,4,2,0].map(i=>parseInt(ip.slice(i,i+2),16)).join('.'):ip,port:parseInt(p,16)};};const local=ep(c[1]!),remote=ep(c[2]!);
    if(!/^[0-9]+$/u.test(c[7]??'')||!/^[0-9]+$/u.test(c[9]??''))return fail();return {family,local:local.address,port:local.port,remote:remote.address,remotePort:remote.port,state:c[3]==='01'?'ESTABLISHED':c[3]==='0A'?'LISTEN':c[3]!,inode:c[9]!,uid:Number(c[7])};});}
export function requireIssuedProcesses(start:ReturnType<typeof parseDiagnosticStartReceipt>,unit:Unit,namespace:string,processes:Record['processes'],executable:string){
 const ids=processes.map(({pid,start})=>({pid,start})).sort((a,b)=>a.pid-b.pid);
 if(unit.boot!==start.boot||unit.invocation!==start.invocation||unit.unit!==start.unit||unit.mainPid!==start.main.pid||start.main.pid===start.server.pid||namespace!==`net:[${start.namespace.inode}]`||executable!==start.executableInode||!same(ids,[start.main,start.server].sort((a,b)=>a.pid-b.pid)))fail();
}
export function readDiagnosticPeer(pin:P,unit:Unit,client:Record['client'],namespace:string,hostNetns:string,issued:ReturnType<typeof parseDiagnosticStartReceipt>){
 if(!/^[a-z][a-z0-9-]{1,30}$/u.test(pin.slug)||unit.unit!==`openmausbot@${pin.slug}.service`||readlinkSync('/proc/self/ns/net')!==namespace||namespace===hostNetns)fail();
 const cgroup='/system.slice/'+unit.unit,base='/sys/fs/cgroup'+cgroup;
 if(readdirSync(base,{withFileTypes:true}).some(x=>x.isDirectory()))fail();const ids=()=>text(base+'/cgroup.procs',1024).trim().split('\n').map(Number).sort((a,b)=>a-b);
 const before=ids();if(before.length!==2)fail();const processes=before.map(id=>proc(id,cgroup)),sockets=[...tcp(4),...tcp(6)];if(!same(before,ids())||text('/proc/sys/kernel/random/boot_id').trim()!==unit.boot)fail();
 const start=parseDiagnosticStartReceipt(issued),executable=inode(unit.loadedNode);requireIssuedProcesses(start,unit,namespace,processes,executable);
 const proof=proveDiagnosticPeer(pin,{...unit,startTicks:start.server.start,pathExecInode:executable,netns:namespace,hostNetns,probeNetns:readlinkSync('/proc/self/ns/net'),client,processes,tcp:sockets});if(proof.listener!==start.listener)fail();return proof;
}

export function observeIssuedListener(pin:P,unit:Unit,namespace:string,mainStart:string){
 if(!/^[a-z][a-z0-9-]{1,30}$/u.test(pin.slug)||unit.unit!==`openmausbot@${pin.slug}.service`)return fail();
 const cg='/system.slice/'+unit.unit,base='/sys/fs/cgroup'+cg;
 const ids=()=>text(base+'/cgroup.procs',1024).trim().split('\n').map(Number).sort((a,b)=>a-b);
 if(readdirSync(base,{withFileTypes:true}).some(e=>e.isDirectory()))fail();const before=ids();if(before.length!==2||!before.includes(unit.mainPid))return fail();
 const processes=before.map(p=>proc(p,cg)),server=processes.find(p=>p.ppid===unit.mainPid),main=processes.find(p=>p.pid===unit.mainPid);if(!server||!main||main.start!==mainStart)return fail();
 const sockets=[...tcp(4,main.pid),...tcp(6,main.pid)];if(!same(before,ids())||text('/proc/sys/kernel/random/boot_id').trim()!==unit.boot||!same(ticks(text('/proc/'+main.pid+'/stat')),{ppid:main.ppid,start:main.start})||!same(ticks(text('/proc/'+server.pid+'/stat')),{ppid:server.ppid,start:server.start}))return fail();
 return proveDiagnosticListener(pin,{...unit,startTicks:server.start,pathExecInode:inode(unit.loadedNode),netns:namespace,hostNetns:readlinkSync('/proc/self/ns/net'),probeNetns:readlinkSync('/proc/'+main.pid+'/ns/net'),processes,tcp:sockets});
}
