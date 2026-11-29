import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const owner = '11111111-1111-4111-8111-111111111111';
const entry = fileURLToPath(new URL('./cloud-home-linux-proof.mjs', import.meta.url));
const processRow = (pid, ppid, group, session) => ({ pid, ppid, group, session, startTime: String(pid * 10) });
const identity = (pid, ppid, group, session, executable) => ({ ...processRow(pid, ppid, group, session), namespace: 'net:[7]', executable });
function readiness() {
  const anchor = identity(127, 126, 127, 127, '/synthetic/node');
  return {
    owner, anchor, chain: [anchor, identity(126, 125, 125, 125, '/usr/sbin/sshd'), identity(125, 1, 125, 125, '/usr/sbin/sshd')],
    listeners: [21000, 21001].map((port, index) => ({ local: { host: '127.0.0.1', port }, peer: { host: '0.0.0.0', port: 0 }, state: '0A', inode: String(201 + index), pid: 126 })),
    tls: { status: 200, owner, tlsAuthorized: true },
    lifetime: {
      version: 1, rootNamespace: 'net:[7]', sharedPids: [125], sessionId: 127,
      sessionLeader: processRow(127, 126, 127, 127), dedicated: [processRow(126, 125, 125, 125), processRow(127, 126, 127, 127)], sessionMembers: [127],
      socketDescriptors: [201, 202, 203, 999].map((inode, index) => ({ pid: 126, startTime: '1260', fd: index + 3, inode: String(inode) })),
      exclusiveSocketInodes: ['201', '202', '203'], sharedSocketInodes: ['999'],
    },
  };
}

function observe(scenario = {}, phase = 'tunnel', original = readiness()) {
  const originalJson = JSON.stringify(original);
  const preload = `import fs from 'node:fs/promises';import https from 'node:https';import {EventEmitter} from 'node:events';import {syncBuiltinESMExports} from 'node:module';
const scenario=${JSON.stringify(scenario)},phase=${JSON.stringify(phase)},owner=${JSON.stringify(owner)},after=phase==='tunnel-absent';
Object.defineProperty(process,'platform',{value:'linux'});process.getuid=()=>0;
const calls=[],stats=new Map(),links=new Map();let scans=0,requests=0;
let probeOptions,probeOpened=false,probeClosed=false,probeReleased=false,probeReads=0;
const failure=code=>Object.assign(new Error('Synthetic observation unavailable'),{code});
const row=(pid,ppid,group,session,exe,fds={})=>({pid,ppid,group,session,exe,fds,startTime:String(pid*10)});
const processes=new Map([[1,row(1,0,1,1,'/sbin/init')],[125,row(125,1,125,125,'/usr/sbin/sshd',{3:'socket:[999]'})],
 [process.pid,row(process.pid,scenario.noCommonObserver?1:125,process.pid,process.pid,'/synthetic/observer')]]);
if(scenario.incompleteAncestry)processes.get(125).ppid=124;
if(!after||scenario.survivingOwner)processes.set(126,row(126,125,125,125,'/usr/sbin/sshd',{3:'socket:[201]',4:'socket:[202]',5:'socket:[203]',6:'socket:[999]',9:'/synthetic/file'}));
if(!after||scenario.reusedAnchor)processes.set(127,row(127,126,127,scenario.sharedSession?125:127,'/synthetic/node'));
if(scenario.sharedListener){processes.get(125).fds[4]='socket:[201]';processes.get(125).fds[5]='socket:[202]';delete processes.get(126).fds[3];delete processes.get(126).fds[4];}
if(scenario.unknownHolder)processes.set(128,row(128,1,128,128,'/synthetic/unrelated',{3:'socket:[203]'}));
if(scenario.sessionSurvivor)processes.set(128,row(128,1,128,127,'/synthetic/original-session'));
if(scenario.descriptorSurvivor)processes.set(128,row(128,1,128,128,'/synthetic/descriptor-holder',{3:'socket:[201]'}));
if(scenario.missingProcessMetadata)processes.set(129,row(129,1,129,129,'/synthetic/incomplete'));
if(scenario.zeroStart){const p=row(2,0,0,0,'');p.startTime='0';processes.set(2,p);}
if(scenario.tooManyProcesses)for(let pid=1000;pid<4000;pid++)if(!processes.has(pid))processes.set(pid,row(pid,1,pid,pid,'/synthetic/bounded'));
const tcpHeader='  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const tcpRow=(port,inode,host='0100007F')=>'0: '+host+':'+port.toString(16).toUpperCase().padStart(4,'0')+' 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 '+inode;
const probeRow=()=>{
 if(probeClosed&&!scenario.stuckProbe&&++probeReads===3){delete processes.get(126).fds[8];probeReleased=true;record('probe-released','/proc/126/fd/8');}
 return '0: 0100007F:5208 0100007F:A0A2 '+(probeReleased?'06':'08')+' 00000000:00000000 00:00000000 00000000 1000 0 '+(probeReleased?0:204)+'\\n';
};
const tcp6Row=(port,inode)=>'0: 00000000000000000000000000000000:'+port.toString(16).toUpperCase().padStart(4,'0')+' 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 '+inode;
const record=(method,path)=>{if(calls.length<4000)calls.push({method,path});};
fs.readFile=async path=>{
 record('readFile',path);
 if(path==='/var/lib/momo-h5-control/'+owner+'/network-config.json')return JSON.stringify({owner,edgePort:21000});
 if(path==='/var/lib/momo-h5-control/'+owner+'/ca.pem')return 'synthetic certificate';
 const match=/^\\/proc\\/(\\d+)\\/stat$/.exec(path);
 if(match){const pid=Number(match[1]),p=processes.get(pid);if(!p||scenario.missingProcessMetadata&&pid===129)throw failure('ENOENT');
  const count=(stats.get(pid)||0)+1;stats.set(pid,count);const fields=Array(22).fill('0');fields[0]='S';fields[1]=String(p.ppid);fields[2]=String(p.group);fields[3]=String(p.session);fields[19]=scenario.changedIdentity&&pid===126&&count>1?'999999':p.startTime;
  return String(scenario.mismatchedStatPid&&pid===126?130:pid)+' (synthetic process) '+fields.join(' ');}
 if(/^\\/proc\\/(?:self|\\d+)\\/net\\/tcp6$/.test(path)){if(scenario.tcp6Unavailable)throw failure('EACCES');return tcpHeader+'\\n'+(scenario.ipv6Listener?tcp6Row(21000,301)+'\\n':'');}
 if(/^\\/proc\\/(?:self|\\d+)\\/net\\/tcp$/.test(path))return tcpHeader+'\\n'+(!after||scenario.listenerSurvivor?[tcpRow(21000,201),tcpRow(21001,202)].join('\\n')+'\\n':'')+(scenario.wildcardListener?tcpRow(21001,302,'00000000')+'\\n':'')+((scenario.probeSocket||scenario.stuckProbe)&&probeOpened&&path==='/proc/self/net/tcp'?probeRow():'');
 throw new Error('Unexpected synthetic file');
};
fs.readlink=async path=>{
 record('readlink',path);
 if(path==='/proc/self/ns/net')return scenario.changedNamespace&&scans>0?'net:[8]':'net:[7]';
 const ns=/^\\/proc\\/(\\d+)\\/ns\\/net$/.exec(path);if(ns){if(!processes.has(Number(ns[1])))throw failure('ENOENT');return 'net:[7]';}
 const exe=/^\\/proc\\/(\\d+)\\/exe$/.exec(path);if(exe){const p=processes.get(Number(exe[1]));if(!p)throw failure('ENOENT');return p.exe;}
 const fd=/^\\/proc\\/(\\d+)\\/fd\\/(\\d+)$/.exec(path);
 if(fd){const pid=Number(fd[1]),number=Number(fd[2]),p=processes.get(pid);if(scenario.tooManyDescriptors&&pid===126&&number>=10)return 'pipe:[999]';if(scenario.missingDescriptor&&pid===126&&number===9)throw failure('ENOENT');
  if(!p||!(number in p.fds))throw failure('ENOENT');const count=(links.get(path)||0)+1;links.set(path,count);
  if(scenario.changedDescriptor&&pid===126&&number===5&&count>2)return 'socket:[204]';return p.fds[number];}
 throw new Error('Unexpected synthetic link');
};
fs.readdir=async path=>{record('readdir',path);if(path==='/proc'){scans++;const names=[...processes.keys()].map(String);if(scenario.changedProcessList&&scans>1)names.push('130');return names;}
 const fd=/^\\/proc\\/(\\d+)\\/fd$/.exec(path);if(fd)return Object.keys(processes.get(Number(fd[1])).fds);throw new Error('Unexpected synthetic directory');};
fs.opendir=async path=>{record('opendir',path);const match=/^\\/proc\\/(\\d+)\\/fd$/.exec(path);if(!match)throw new Error('Unexpected synthetic FD directory');const p=processes.get(Number(match[1]));if(!p)throw failure('ENOENT');
 const names=Object.keys(p.fds);if(scenario.tooManyDescriptors&&p.pid===126)for(let i=10;i<5000;i++)names.push(String(i));let index=0;return {read:async()=>index<names.length?{name:names[index++]}:null,close:async()=>{}};};
fs.lstat=async path=>{record('lstat',path);const match=/^\\/proc\\/(\\d+)$/.exec(path);if(!match)throw new Error('Unexpected synthetic PID path');if(scenario.pidPathDenied)throw failure('EACCES');if(!processes.has(Number(match[1])))throw failure('ENOENT');return {isDirectory:()=>true};};
https.request=(options,receive)=>{
 requests++;probeOptions={agent:options.agent,connection:options.headers.connection};const call=new EventEmitter();
 call.setTimeout=()=>call;call.destroy=error=>{if(error)call.emit('error',error);};
 call.end=()=>queueMicrotask(()=>{
  const socket=Object.assign(new EventEmitter(),{authorized:true,localAddress:'127.0.0.1',localPort:41122,remoteAddress:'127.0.0.1',remotePort:21000});
  const response=new EventEmitter();response.statusCode=200;response.socket=socket;
  probeOpened=true;if(scenario.probeSocket||scenario.stuckProbe)processes.get(126).fds[8]='socket:[204]';
  receive(response);response.emit('data',JSON.stringify({owner,fixtureKind:'momo.cloud-home'}));response.emit('end');
  setImmediate(()=>{probeClosed=true;record('probe-closed','identity');socket.emit('close',false);});
 });
 return call;
};
process.once('exit',()=>process.stderr.write('fixture-observations:'+JSON.stringify({calls,requests,probeOptions})+'\\n'));syncBuiltinESMExports();`;
  const args = ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, entry, phase, owner, '127', '21001', 'none'];
  if (phase === 'tunnel-absent') args.push(originalJson);
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 512 * 1024, env: { PATH: '/usr/bin:/bin' } });
  assert.ifError(result.error);
  const trace = result.stderr.split('\n').find(line => line.startsWith('fixture-observations:'));
  assert.ok(trace, 'Owned child must report its synthetic observations');
  return { ...result, observed: JSON.parse(trace.slice('fixture-observations:'.length)), originalJson };
}

test('readiness distinguishes the dedicated session from shared sshd ancestry and descriptors', () => {
  const result = observe(); assert.equal(result.status, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.deepEqual(value.lifetime, readiness().lifetime);
  assert.equal(result.observed.requests, 1);
});

test('readiness waits for the probe to close locally and the reciprocal SSH descriptor to be released', () => {
  const result = observe({ probeSocket: true }); assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).lifetime, readiness().lifetime);
  assert.deepEqual(result.observed.probeOptions, { agent: false, connection: 'close' });
  const close = result.observed.calls.findIndex(call => call.method === 'probe-closed');
  const release = result.observed.calls.findIndex(call => call.method === 'probe-released');
  const census = result.observed.calls.findIndex(call => call.method === 'readdir' && call.path === '/proc');
  assert.ok(close >= 0 && close < release && release < census);
});

test('readiness fails closed if SSH still holds the probe socket after local close', () => {
  const result = observe({ stuckProbe: true }); assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /SSH identity probe socket is still held/u);
  assert.equal(result.observed.calls.some(call => call.method === 'readdir' && call.path === '/proc'), false);
});

for (const scenario of ['sharedListener', 'sharedSession', 'unknownHolder', 'mismatchedStatPid', 'missingProcessMetadata', 'missingDescriptor', 'changedIdentity', 'changedDescriptor', 'changedProcessList', 'changedNamespace', 'tooManyProcesses', 'tooManyDescriptors', 'noCommonObserver', 'incompleteAncestry']) {
  test(`readiness rejects ${scenario} instead of admitting incomplete or shared ownership`, () => {
    const result = observe({ [scenario]: true });
    assert.notEqual(result.status, 0); assert.equal(result.stdout, '');
  });
}

test('post-close proof accepts only original dedicated lifetime disappearance while shared sshd stays', () => {
  const result = observe({}, 'tunnel-absent'); assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { owner, pid: 127, readinessSha256: createHash('sha256').update(result.originalJson).digest('hex'),
    absent: true, sessionAbsent: true, descriptorsAbsent: true, listenersAbsent: true, complete: true });
  assert.equal(result.observed.requests, 0);
  assert.ok(result.observed.calls.some(call => call.method === 'readFile' && call.path === '/proc/self/net/tcp6'));
  assert.equal(result.observed.calls.some(call => call.method === 'lstat' && call.path === '/proc/125'), false);
});

test('complete observations allow zero-valued kernel start times and session numbers without executable metadata', () => {
  for (const phase of ['tunnel', 'tunnel-absent']) {
    const result = observe({ zeroStart: true }, phase); assert.equal(result.status, 0, result.stderr);
    assert.equal(result.observed.calls.some(call => call.path === '/proc/2/exe'), false);
  }
});

for (const scenario of ['survivingOwner', 'reusedAnchor', 'sessionSurvivor', 'descriptorSurvivor', 'listenerSurvivor', 'wildcardListener', 'ipv6Listener', 'tcp6Unavailable', 'pidPathDenied', 'missingProcessMetadata', 'changedProcessList', 'changedNamespace', 'tooManyProcesses']) {
  test(`post-close proof refuses ${scenario} and emits no clean receipt`, () => {
    const result = observe({ [scenario]: true }, 'tunnel-absent');
    assert.notEqual(result.status, 0); assert.equal(result.stdout, ''); assert.equal(result.observed.requests, 0);
  });
}

for (const mutate of [value => { value.owner = '22222222-2222-4222-8222-222222222222'; }, value => { delete value.lifetime; },
  value => { value.lifetime.dedicated = []; }, value => { value.lifetime.sessionLeader.pid = 125; },
  value => { value.listeners[0].inode = '999'; }, value => { value.lifetime.sharedPids.push(126); }]) {
  test(`post-close proof rejects an unbound original receipt: ${mutate.toString()}`, () => {
    const original = readiness(); mutate(original);
    const result = observe({}, 'tunnel-absent', original); assert.notEqual(result.status, 0); assert.equal(result.stdout, '');
  });
}
