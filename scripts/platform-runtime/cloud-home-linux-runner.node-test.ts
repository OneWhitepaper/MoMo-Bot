import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { inspectRuntimeArtifact } from "../platform-release/artifact-check.ts";

const runner = new URL("./cloud-home-linux.ts", import.meta.url).href;
const lifecycle = new URL("./cloud-home-lifecycle.ts", import.meta.url).href;
const fixtureOwner = "22222222-2222-4222-8222-222222222222";
const vmOwner = "11111111-1111-4111-8111-111111111111";

async function run(t: TestContext, scenario: "cancel-bootstrap" | "unconfirmed-bootstrap" | "cancel-runtime" | "unconfirmed-runtime" | "unconfirmed-browser") {
  const base = await mkdtemp(join(await realpath(tmpdir()), "momo-linux-runner-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const pkg = join(base, "package"), inventoryPath = join(base, "inventory.json"), profile = join(base, "profile.json");
  await mkdir(join(pkg, "dist-server/bot-box"), { recursive: true });
  await mkdir(join(pkg, "dist"));
  await Promise.all(["cli.js", "LICENSE", "NOTICE", "dist-server/index.js", "dist-server/openmausbot.js", "dist-server/bot-box/egress-gate.js", "dist/index.html"].map(name => writeFile(join(pkg, name), "owned fixture\n")));
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "momobot", private: true, version: "0.1.174", type: "module", license: "Apache-2.0", bin: { momobot: "cli.js" } }));
  await writeFile(inventoryPath, JSON.stringify(await inspectRuntimeArtifact({ directory: pkg, kind: "npm" })));
  await writeFile(profile, JSON.stringify({ version: 1, vmRoot: join(base, "vm"), owner: vmOwner, instance: "momo-fleet-preflight", packageDirectory: pkg, inventoryPath, playwrightDirectory: "/tmp/momo-h5-browser" }));
  const caFile = join(base, "ca.pem"); await writeFile(caFile, "synthetic CA");
  const program = `
import child from 'node:child_process';
import {createHash} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {PassThrough} from 'node:stream';
import {promisify} from 'node:util';
const owner=${JSON.stringify(fixtureOwner)}, vmOwner=${JSON.stringify(vmOwner)}, scenario=${JSON.stringify(scenario)};
const abort=new AbortController(), events=[], evidence={};
const actualSpawn=child.spawn;
const anchor=32165, runtime=32166, launcher=32167;
const tunnelReceipt={owner,anchor:{pid:anchor},tls:{tlsAuthorized:true},lifetime:{version:1}};
let guestRuntimeStarted;
const runtimeStarted=new Promise(done=>{guestRuntimeStarted=done;});
child.execFile=(file,args,options,callback)=>{
  const stdin=new PassThrough(), cmd=args.at(-1);
  if(typeof options==='function')callback=options;
  const success=value=>queueMicrotask(()=>callback(null,JSON.stringify(value),'',''));
  if(file==='/usr/bin/tar')success({});
  else if(file==='/usr/bin/ssh'&&cmd==='sudo cat /var/lib/momo-fixture-owner.json'){
    events.push('vm-identity');success({owner:vmOwner,purpose:'momo-fleet-disposable-preflight'});
  } else if(file==='/usr/bin/ssh'&&cmd.includes('v=json.load(sys.stdin)')){
    events.push('bootstrap-started');let text='';stdin.on('data',chunk=>{text+=chunk});stdin.once('end',()=>{
      if(scenario.endsWith('-bootstrap'))abort.abort(new Error('canceled during owned bootstrap'));
      setImmediate(()=>{
        events.push('bootstrap-finished');const input=JSON.parse(text);
        const modes={'network-config.json':0o600,'ca.pem':0o444,'cloud-home-linux-network.mjs':0o444,'cloud-home-linux-proof.mjs':0o444};
        const entries=Object.entries(input.files).map(([name,row],i)=>[name,{sha256:createHash('sha256').update(Buffer.from(row.base64,'base64')).digest('hex'),mode:modes[name],inode:12+i}]);
        callback(null,JSON.stringify({owner:scenario==='unconfirmed-bootstrap'?vmOwner:owner,root:'/var/lib/momo-h5-control/'+owner,rootInode:10,guestInode:11,files:Object.fromEntries(entries)}),'');
      });
    });
  } else if(file==='/usr/bin/scp'&&cmd.endsWith('/stage.tar')){
    events.push('stage-copy');success({});
  } else if(file==='/usr/bin/ssh'&&cmd.startsWith('tar -xf ')){
    events.push('stage-extract');success({});
  } else if(file==='/usr/bin/ssh'&&cmd.includes(owner+'/identity')){
    events.push('control-identity');queueMicrotask(()=>callback(null,owner,''));
  } else if(file==='/usr/bin/ssh'&&cmd.includes("'--phase' 'prepare'")){
    events.push('network-prepare');success({owner,status:'prepared'});
  } else if(file==='/usr/bin/ssh'&&cmd.includes("'--phase' 'evidence'")){
    events.push('network-evidence');success({owner,status:'observed',evidence:{namespaces:{runtime:{identity:{ino:99}}}}});
  } else if(file==='/usr/bin/ssh'&&cmd.includes("'--phase' 'cleanup'")){
    events.push('network-cleanup');success({owner,status:'cleaned'});
  } else if(file==='/usr/bin/ssh'&&cmd.includes(".mjs' ")&&cmd.includes("'tunnel-absent'")){
    events.push('tunnel-absent');success({owner,pid:anchor,readinessSha256:createHash('sha256').update(JSON.stringify(tunnelReceipt)).digest('hex'),absent:true,sessionAbsent:true,descriptorsAbsent:true,listenersAbsent:true,complete:true});
  } else if(file==='/usr/bin/ssh'&&cmd.includes(".mjs' ")&&cmd.includes("'tunnel'")){
    events.push('tunnel-ready');success(tunnelReceipt);
  } else if(file==='/usr/bin/ssh'&&cmd.includes(".mjs' ")&&cmd.includes("'absent'")){
    const pid=Number(cmd.split("'absent' ")[1].split("'")[3]);
    events.push('pid-absent-'+pid);success({owner,pid,absent:true});
  } else if(file==='/usr/bin/ssh'&&cmd.includes('shutil.rmtree(guest)')){
    events.push('root-remove');success({owner,guestRemoved:true,rootControlRemoved:true});
  } else {
    events.push('unexpected-transport');queueMicrotask(()=>callback(new Error('forbidden offline transport: '+file+' '+cmd.slice(0,300))));
  }
  if(file==='/usr/bin/ssh'||file==='/usr/bin/scp') for(const option of ['ControlMaster=no','ControlPath=none','ControlPersist=no','BatchMode=yes']){
    if(!args.includes(option))events.push('missing-'+option);
  }
  return {stdin};
};
child.execFile[promisify.custom]=(file,args,options)=>new Promise((done,fail)=>child.execFile(file,args,options,(error,stdout,stderr)=>error?fail(error):done({stdout,stderr})));
child.spawn=(file,args)=>{
  if(file!=='/usr/bin/ssh')throw new Error('forbidden offline spawn');
  for(const option of ['ControlMaster=no','ControlPath=none','ControlPersist=no','BatchMode=yes'])if(!args.includes(option))events.push('missing-'+option);
  let source;
  if(args.includes('-R')){
    events.push('tunnel-start');source='console.log('+JSON.stringify(JSON.stringify({pid:anchor}))+');process.stdin.resume();';
  } else if(args.includes('-L')){
    events.push('runtime-start');
    const rows=scenario==='unconfirmed-browser'?[{spawned:true,pid:runtime,launcherPid:launcher},{ready:true,pid:runtime,launcherPid:launcher,launcherNetworkNamespace:'net:[99]',runtimeNetworkNamespace:'net:[99]'}]:[];
    const end=scenario==='unconfirmed-browser'?{stopped:true,pid:runtime,launcherPid:launcher}:{stopped:true,pid:null,launcherPid:launcher};
    source='const readline=require("node:readline").createInterface({input:process.stdin});let first=true;readline.on("line",()=>{if(first){first=false;for(const row of '+JSON.stringify(rows)+')console.log(JSON.stringify(row));console.error("started")}else if('+(scenario!=='unconfirmed-runtime')+')console.log('+JSON.stringify(JSON.stringify(end))+')});';
  } else if(args.at(-1).includes('cloud-home-browser-supervisor.py')){
    assertRole(args.at(-1));events.push('browser-start');source='';
  } else {events.push('unexpected-spawn');throw new Error('forbidden offline spawn');}
  const local=actualSpawn(process.execPath,['-e',source],{stdio:['pipe','pipe','pipe']});
  if(args.includes('-L'))local.stderr.once('data',()=>guestRuntimeStarted());
  local.on('close',()=>events.push(args.includes('-R')?'tunnel-local-closed':args.includes('-L')?'runtime-local-closed':'browser-local-closed'));
  return local;
};
function assertRole(cmd){ if(!cmd.includes("'--role' 'home' '--runtime-pid' '32166'"))throw new Error('wrong browser binding'); }
globalThis.fetch=async value=>{const url=new URL(value);if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||url.pathname!=='/api/health')throw new Error('forbidden offline fetch');return {json:async()=>({app:'openmausbot',pid:runtime})};};
syncBuiltinESMExports();
const {createCloudHomeLifecycle}=await import(${JSON.stringify(lifecycle)});
const {prepareCloudLinux}=await import(${JSON.stringify(runner)});
const life=createCloudHomeLifecycle(abort.signal,async errors=>{events.push('final-receipt');evidence.final={cleanupConfirmed:errors.length===0};});
let error;
try{await life.run(async()=>{const linux=await prepareCloudLinux({ ...life, evidence:${JSON.stringify(base)}, privateDirectory:${JSON.stringify(base)}, manifest:{owner,platformOrigin:'https://127.0.0.1:25701',controlOrigin:'http://127.0.0.1:25702',linuxPlatformOrigin:'https://relay-'+owner+'.homes.example.test:25701',caFile:${JSON.stringify(caFile)}},secrets:[],trackProcess:()=>{},targetRuntime:()=>{events.push('target-runtime');},writeEvidence:async(name,value)=>{events.push(name);evidence[name]=value;} });
const home={role:'home',port:25801,publicOrigin:'https://home.homes.example.test:25701',identity:{},stop:async()=>{events.push('host-stop')},start:async()=>{events.push('host-restart')},call:async()=>({json:async()=>({app:'openmausbot'})})};
const starting=linux.startRuntime(home);starting.catch(()=>{});
if(scenario==='unconfirmed-browser') {const active=await starting;await linux.browser(home.role,active.ready.pid);}
else {await runtimeStarted;abort.abort(new Error('canceled during owned runtime launch'));await starting;}
});}catch(e){error=e.message;}
await life.close();
console.log(JSON.stringify({events,evidence,error}));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", program], { env: { PATH: process.env.PATH, MOMO_CLOUD_LINUX_PROFILE: profile }, timeout: 15_000 }).catch(error => { throw new Error(error.stderr || `Offline runner process failed: ${error.signal ?? error.code}`); });
  return JSON.parse(stdout) as { events: string[]; evidence: Record<string, { cleanupConfirmed: boolean; rootControlRemoved?: boolean }>; error: string };
}

test("cancel drains a dispatched bootstrap receipt before cleanup and disallows stage transfer", async t => {
  const result = await run(t, "cancel-bootstrap");
  assert.equal(result.error, "canceled during owned bootstrap");
  assert.deepEqual(result.events, ["vm-identity", "bootstrap-started", "bootstrap-finished", "linux-root-bootstrap.json", "root-remove", "linux-root-removal.json", "linux-cleanup.json", "final-receipt"]);
  assert.equal(result.evidence.final.cleanupConfirmed, true);
  assert.equal(result.evidence["linux-cleanup.json"].rootControlRemoved, true);
});

test("an unbound bootstrap receipt cannot authorize guest or root control removal", async t => {
  const result = await run(t, "unconfirmed-bootstrap");
  assert.match(result.error, /bootstrap receipt/iu);
  assert.deepEqual(result.events, ["vm-identity", "bootstrap-started", "bootstrap-finished", "linux-cleanup.json", "final-receipt"]);
  assert.equal(result.evidence.final.cleanupConfirmed, false);
  assert.equal(result.evidence["linux-cleanup.json"].rootControlRemoved, false);
});


test("cancel while remote runtime is being started drains its terminal identity before network and tunnel cleanup", async t => {
  const result = await run(t, "cancel-runtime");
  assert.match(result.error, /aborted|canceled during owned runtime launch/iu);
  assert.deepEqual(result.events.slice(result.events.indexOf("runtime-start")), ["runtime-start", "runtime-local-closed", "pid-absent-32167", "target-runtime", "network-cleanup", "linux-network-cleanup.json", "tunnel-local-closed", "tunnel-absent", "root-remove", "linux-root-removal.json", "linux-cleanup.json", "final-receipt"]);
  assert.equal(result.evidence.final.cleanupConfirmed, true);
  assert.ok(!result.events.includes("host-restart"));
});

test("local runtime SSH exit without a terminal receipt does not permit removing the journals", async t => {
  const result = await run(t, "unconfirmed-runtime");
  assert.match(result.error, /aborted|canceled during owned runtime launch/iu);
  assert.ok(result.events.includes("runtime-local-closed"));
  assert.ok(result.events.includes("tunnel-absent"));
  for (const operation of ["host-restart", "network-cleanup", "root-remove"]) assert.ok(!result.events.includes(operation));
  assert.equal(result.evidence.final.cleanupConfirmed, false);
  assert.equal(result.evidence["linux-cleanup.json"].rootControlRemoved, false);
});

test("local browser SSH exit without a supervisor receipt preserves root control even when the runtime stops", async t => {
  const result = await run(t, "unconfirmed-browser");
  assert.match(result.error, /browser cleanup receipt/iu);
  for (const operation of ["browser-local-closed", "runtime-local-closed", "pid-absent-32166", "pid-absent-32167", "tunnel-absent"]) assert.ok(result.events.includes(operation), operation);
  for (const operation of ["home-browser-results.json", "host-restart", "root-remove"]) assert.ok(!result.events.includes(operation));
  assert.equal(result.evidence.final.cleanupConfirmed, false);
  assert.equal(result.evidence["linux-cleanup.json"].rootControlRemoved, false);
});
