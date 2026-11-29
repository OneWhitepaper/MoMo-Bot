import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const owner = '11111111-1111-4111-8111-111111111111';
const entry = fileURLToPath(new URL('./cloud-home-linux-proof.mjs', import.meta.url));
const session = { pid: 126, ppid: 125, group: 125, session: 125, startTime: '1260' };
const anchor = { pid: 127, ppid: 126, group: 127, session: 127, startTime: '1270', namespace: 'net:[7]', executable: '/usr/local/bin/node' };
const readiness = { owner, anchor, tls: { status: 200, owner, tlsAuthorized: true },
  listeners: [21000, 21001].map((port, index) => ({ local: { host: '127.0.0.1', port }, state: '0A', inode: String(201 + index), pid: 126 })),
  lifetime: { version: 1, rootNamespace: 'net:[7]', sharedPids: [125], sessionId: 127, sessionLeader: anchor, dedicated: [session, anchor],
    sessionMembers: [127], socketDescriptors: [201, 202].map((inode, index) => ({ pid: 126, startTime: '1260', fd: index + 3, inode: String(inode) })),
    exclusiveSocketInodes: ['201', '202'], sharedSocketInodes: [] },
};
const model = { provider: 'openai', path: '/api/cloud/momo/v1/gateway/fixture-home/openai/v1/responses',
  momoRequestId: '22222222-2222-4222-8222-222222222222', nativeRequestId: 'fixture_request_1', tlsProtocol: 'TLSv1.3', loopback: { localPort: 21000, peerPort: 41003 } };

function observe(scenario = '') {
  const preload = `import fs from 'node:fs/promises';import cp from 'node:child_process';import { syncBuiltinESMExports } from 'node:module';
const owner=${JSON.stringify(owner)},scenario=${JSON.stringify(scenario)},root='/var/lib/momo-h5-control/'+owner;
Object.defineProperty(process,'platform',{value:'linux'});process.getuid=()=>0;
const bridgePath='/run/momo-h5-'+owner+'/tls.sock', gatePath='/opt/momo-h5-'+owner+'/home/box/egress.sock';
const processes=new Map([[126,[125,125,125,7,'/usr/sbin/sshd',[201,202,703]]],[127,[126,127,127,7,'/usr/local/bin/node',[]]],
 [300,[1,300,300,8,'/usr/local/bin/node',[501,801,802]]],[301,[300,300,300,10,'/usr/bin/socat',[803]]],[400,[1,400,400,9,'/usr/bin/socat',[905]]],[401,[400,400,400,9,'/usr/bin/socat',[601,602]]],
 [402,[1,402,402,7,'/usr/bin/socat',[906]]],[403,[402,402,402,7,'/usr/bin/socat',[701,702]]]]);
const snapshot=(pid)=>{const row=processes.get(pid);if(!row)throw new Error('Unexpected process');return row;};
if(scenario==='socat-symlink')for(const pid of [301,400,401,402,403])processes.get(pid)[4]='/usr/bin/socat1';
if(scenario==='other-forwarder-executable')processes.get(400)[4]='/usr/bin/other';
if(scenario==='foreign-ssh')processes.get(126)[5]=[201,202];
if(scenario==='unix-fd-not-held')processes.get(403)[5]=[702];
if(scenario==='sandbox-fd-not-held')processes.get(301)[5]=[];
if(scenario==='unrelated-sandbox')processes.get(301)[0]=1;
let inspectedSandbox=false;
const leader=(pid)=>({pid,group:pid,session:pid,startTime:String(pid*10),namespace:'net:['+snapshot(pid)[3]+']'});
const config={owner,edgePort:21000};
const state={status:'prepared',config,namespaces:{runtime:{ino:'8'},tls:{ino:'9'}},processes:[{id:'tls-peer',receipt:leader(400)},{id:'tls-root',receipt:leader(402)}],sockets:{[bridgePath]:{dev:'42',ino:'44',uid:0,mode:384}}};
const header=' sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode';
const address=(host,port)=>host.split('.').reverse().map(x=>Number(x).toString(16).padStart(2,'0')).join('').toUpperCase()+':'+port.toString(16).toUpperCase().padStart(4,'0');
const tcp=(a,p,b,q,state,inode)=>'0: '+address(a,p)+' '+address(b,q)+' '+state+' 00000000:00000000 00:00000000 00000000 0 0 '+inode;
const v4={7:[tcp('127.0.0.1',21000,'0.0.0.0',0,'0A',201),tcp('127.0.0.1',21001,'0.0.0.0',0,'0A',202),tcp('127.0.0.1',41002,'127.0.0.1',21000,'01',702),tcp('127.0.0.1',21000,'127.0.0.1',41002,'01',703)],
 8:[tcp('11.77.0.1',41001,'11.77.0.2',21000,'01',501)],9:[tcp('11.77.0.2',21000,'11.77.0.1',scenario==='tcp-mismatch'?41002:41001,'01',601)]};
if(scenario==='duplicate-ssh-channel')v4[7].push(tcp('127.0.0.1',21000,'127.0.0.1',41004,'01',704));
fs.readFile=async path=>{
 if(path===root+'/network-config.json')return JSON.stringify(config);
 if(path===root+'/network/state.json')return JSON.stringify(state);
 const parts=path.split('/'),p=Number(parts[2]);
 if(parts[3]==='stat'){const row=snapshot(p),f=Array(22).fill('0');f[0]='S';f[1]=row[0];f[2]=row[1];f[3]=row[2];f[19]=String(p*10+(scenario==='reused-ssh-pid'&&p===126||scenario==='reused-sandbox-pid'&&p===301&&inspectedSandbox?1:0));return p+' (fixture) '+f.join(' ');}
 if(parts[3]==='task')return p===300?'301 ':p===400?'401 ':p===402?'403 ':'';
 if(path.endsWith('/net/tcp'))return header+'\\n'+v4[parts[2]==='self'?7:snapshot(p)[3]].join('\\n');
 throw new Error('Unexpected read '+path);
};
fs.readlink=async path=>{const parts=path.split('/'),p=Number(parts[2]);if(path==='/proc/self/ns/net')return 'net:[7]';const row=snapshot(p);
 if(path.endsWith('/ns/net'))return 'net:['+row[3]+']';if(path.endsWith('/exe'))return row[4];if(parts[3]==='fd')return 'socket:['+row[5][Number(parts[4])-3]+']';throw new Error('Unexpected link '+path);};
fs.realpath=async path=>{if(path!=='/usr/bin/socat')throw new Error('Unexpected executable path');return scenario==='socat-symlink'?'/usr/bin/socat1':path;};
fs.readdir=async path=>{const parts=path.split('/'),p=Number(parts[2]);return parts[3]==='task'?[String(p)]:snapshot(p)[5].map((_,i)=>String(i+3));};
fs.open=async(path,flags)=>{if(path!=='/proc/301/ns/net'||flags!=='r')throw new Error('Unexpected namespace handle');return {fd:13,stat:async()=>({ino:scenario==='wrong-sandbox-handle'?11n:10n}),close:async()=>{}};};
fs.lstat=async path=>{if(path!==bridgePath)throw new Error('Unexpected stat '+path);return {isSocket:()=>true,dev:42n,ino:scenario==='socket-replaced'?45n:44n,uid:0n,mode:384n};};
cp.execFileSync=(file,args)=>{
 if(file!=='/usr/bin/ss')throw new Error('Unexpected executable');
 const ns=args[args.indexOf('-N')+1];
 if(ns==='momo-h5-'+owner+'-t')return 'u_str ESTAB 0 0 * 602 '+bridgePath+' 701\\nu_str ESTAB 0 0 '+bridgePath+' 701 * '+(scenario==='different-unix-peer'?603:602)+'\\n';
 if(ns==='momo-h5-'+owner+'-r')return 'u_str LISTEN 0 511 '+gatePath+' 801 * 0\\n';
 throw new Error('Unexpected namespace');
};
cp.spawnSync=(file,args,options)=>{
 if(file!=='/usr/bin/nsenter'||args.join(' ')!=='--net=/proc/self/fd/3 -- /usr/bin/ss -H -n -x -a'||options.stdio[3]!==13)throw new Error('Unexpected sandbox observer');
 inspectedSandbox=true;
 const peer=scenario==='wrong-sandbox-peer'?804:803;
 return {status:0,stdout:'u_str ESTAB 0 0 '+gatePath+' 802 * 803\\nu_str ESTAB 0 0 * '+peer+' '+gatePath+' 802\\n',stderr:''};
};
syncBuiltinESMExports();`;
  const args = ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, entry, 'runtime', owner, '300', '21001', 'home',
    JSON.stringify({ anchorPid: anchor.pid, readiness, model })];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 128 * 1024, env: { PATH: '/usr/bin:/bin' } });
  assert.ifError(result.error);
  return result;
}

test('active receipt binds the packaged runtime to the recorded SSH session via reciprocal TCP and Unix peers', () => {
  const result = observe(); assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.deepEqual(value.model, model);
  assert.equal(value.runtime.pid, 300);
  assert.equal(value.runtimeEntry.kind, 'egress');
  assert.equal(value.runtimeEntry.sandbox.pid, 301);
  assert.equal(value.runtimeEntry.sandbox.namespace, 'net:[10]');
  assert.equal(value.runtimeEntry.accepted.inode, '802');
  assert.equal(value.runtimeEntry.client.inode, '803');
  assert.deepEqual(value.hops.map(hop => [hop.kind, hop.from.inode, hop.to.inode]), [['runtime-tcp', '501', '601'], ['tls-unix', '602', '701'], ['reverse-tcp', '702', '703']]);
  assert.equal(value.ssh.anchorPid, 127);
  assert.equal(value.payloadObserved, false);
});

test('active receipt matches the resolved Ubuntu socat executable', () => {
  const result = observe('socat-symlink'); assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).hops.length, 3);
});

for (const scenario of ['different-unix-peer', 'unix-fd-not-held', 'tcp-mismatch', 'foreign-ssh', 'reused-ssh-pid', 'socket-replaced', 'duplicate-ssh-channel', 'other-forwarder-executable', 'sandbox-fd-not-held', 'wrong-sandbox-peer', 'wrong-sandbox-handle', 'reused-sandbox-pid', 'unrelated-sandbox']) {
  test(`active receipt refuses ${scenario}`, () => {
    const result = observe(scenario); assert.notEqual(result.status, 0); assert.equal(result.stdout, '');
  });
}
