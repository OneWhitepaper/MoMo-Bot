import { isDeepStrictEqual as same } from 'node:util';

type Pin = {slug:string;uid:number;gid:number;port:number;dataDir:string;publicOrigin:string;version:string;sha256:string};
type Process = {pid:number;ppid:number;start:string;uid:number[];gid:number[];groups:number[];exe:string;argv:string[];cgroup:string;netns:string;execInode:string;invocation:string;fds:string[]};
type TCP = {family:number;local:string;port:number;remote:string;remotePort:number;state:string;inode:string;uid:number};
type Observation = {unit:string;active:string;sub:string;job:number;boot:string;invocation:string;mainPid:number;startTicks:string;loadedNode:string;pathExecInode:string;netns:string;hostNetns:string;probeNetns:string;client:{address:string;port:number;peer:string;peerPort:number};processes:Process[];tcp:TCP[]};
const block=():never=>{throw new Error('diagnostic_peer_mismatch');};
const decimal=(v:string)=>typeof v==='string'&&/^[1-9][0-9]{0,19}$/u.test(v);
const namespace=(v:string)=>typeof v==='string'&&/^net:\[[1-9][0-9]{0,19}\]$/u.test(v);
export function proveDiagnosticListener(pin:Pin,r:Omit<Observation,'client'>) {
  const {slug,uid,gid,port,version,sha256}=pin;
  if(!/^[a-z][a-z0-9-]{1,30}$/u.test(slug)||!Number.isSafeInteger(uid)||uid<1000||uid>4294967294||gid!==uid||!Number.isSafeInteger(port)||port<1024||port>65534|| !/^[a-zA-Z0-9][a-zA-Z0-9.+-]{0,127}$/u.test(version)|| !/^[a-f0-9]{64}$/u.test(sha256))block();
  const unit=`openmausbot@${slug}.service`, cgroup=`/system.slice/${unit}`;
  const root=`/opt/momo/releases/${version}-${sha256}`,node=root+'/runtime/node',pkg=root+'/payload/node_modules/momobot';
  if(r.unit!==unit||r.active!=='active'||r.sub!=='running'||r.job!==0||r.loadedNode!==node||!decimal(r.startTicks)||!/^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/u.test(r.boot)||! /^[a-f0-9]{32}$/u.test(r.invocation)||/^0+$/.test(r.invocation)||!namespace(r.netns)||!namespace(r.hostNetns)||r.netns===r.hostNetns||r.netns!==r.probeNetns|| !/^[0-9]+:[1-9][0-9]*$/u.test(r.pathExecInode))block();
  const main=r.processes.find(p=>p.pid===r.mainPid),server=r.processes.find(p=>p.ppid===r.mainPid);
  if(!main||!server||main===server||main.ppid!==1||r.processes.length!==2||!Number.isSafeInteger(main.pid)||main.pid<=1||!Number.isSafeInteger(server.pid)||server.pid<=1||main.pid===server.pid||!decimal(main.start)||!decimal(server.start)||BigInt(main.start)>BigInt(server.start)||BigInt(server.start)>BigInt(r.startTicks))return block();
  for(const p of r.processes)if(!same(p.uid,[uid,uid,uid,uid])||!same(p.gid,[gid,gid,gid,gid])||!([0,1].includes(p.groups.length)&&p.groups.every(g=>g===gid))||p.exe!==node||p.execInode!==r.pathExecInode||p.netns!==r.netns||p.invocation!==r.invocation||p.cgroup!==cgroup)block();
  if(!same(main.argv,[node,pkg+'/cli.js','serve','--port',String(port),'--data-dir',pin.dataDir,'--public-url',pin.publicOrigin,'--label',slug,'--no-pair'])||!same(server.argv,[node,pkg+'/dist-server/index.js']))block();
  const matches=r.tcp.filter(t=>t.state==='LISTEN'&&t.port===port);if(matches.length!==1)return block();const l=matches[0]!;
  if(l.family!==4||l.local!=='127.0.0.1'||l.remote!=='0.0.0.0'||l.remotePort!==0||l.uid!==uid||!decimal(l.inode)||!server.fds.includes(l.inode)||main.fds.includes(l.inode))block();
  return {boot:r.boot,invocation:r.invocation,namespace:r.netns,main:main.pid,mainStart:main.start,server:server.pid,serverStart:server.start,executable:r.pathExecInode,listener:l.inode};
}
export function proveDiagnosticPeer(pin:Pin,r:Observation){
  const listener=proveDiagnosticListener(pin,r),{port,uid}=pin,server=r.processes.find(p=>p.pid===listener.server)!,main=r.processes.find(p=>p.pid===listener.main)!;
  const c=r.client,loop='127.0.0.1';if(c.address!==loop||c.peer!==loop||c.peerPort!==port||!Number.isInteger(c.port)||c.port<1||c.port>65535||c.port===port)block();
  const listeners=r.tcp.filter(t=>t.state==='LISTEN'&&t.port===port),peers=r.tcp.filter(t=>t.state==='ESTABLISHED'&&t.port===port&&t.remotePort===c.port);
  if(listeners.length!==1||peers.length!==1)return block();const [l]=listeners,[p]=peers;if(!l||!p||l.remote!=='0.0.0.0'||l.remotePort!==0||p.remote!==loop||p.inode===l.inode)return block();
  for(const t of [p,l])if(t.family!==4||t.local!==loop||t.uid!==uid||!decimal(t.inode)||!server.fds.includes(t.inode)||main.fds.includes(t.inode))block();
  return {boot:r.boot,invocation:r.invocation,namespace:r.netns,main:main.pid,mainStart:main.start,server:server.pid,serverStart:server.start,executable:r.pathExecInode,listener:l.inode,accepted:p.inode};
}
