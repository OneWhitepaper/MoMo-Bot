import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256, verifyBundle } from './linux-offline-core.mjs';

const report = { status: 'running', checks: [], commands: [], cleanup: null };
const owned = [];
const env = { ...process.env, PATH: '/work/installed/bin:/usr/bin:/bin', HOME: '/work/home', XDG_CONFIG_HOME: '/work/config', XDG_CACHE_HOME: '/work/cache', XDG_DATA_HOME: '/work/data' };
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
function check(name, condition, details) { report.checks.push({ name, passed: Boolean(condition), details }); assert.ok(condition, name); }
function start(name, executable, args) {
  const entry = { name, executable, args, pid: null, exit: null, signal: null, closed: false, stdout: '', stderr: '', truncated: false, spawnError: null };
  report.commands.push(entry);
  const child = spawn(executable, args, { cwd: '/work', env, stdio: ['ignore','pipe','pipe'] }); entry.pid = child.pid;
  for (const field of ['stdout','stderr']) child[field].on('data', data => { if (entry[field].length + data.length > 262144) entry.truncated = true; else entry[field] += data.toString(); });
  child.on('error', error => { entry.spawnError = { code:error.code,message:error.message }; });
  const closed = new Promise(resolve => child.on('close', (code, signal) => { entry.closed = true; entry.exit = code; entry.signal = signal; resolve(); }));
  const item = { child, entry, closed }; owned.push(item); return item;
}
async function wait(item, milliseconds) {
  let timer;
  const result = await Promise.race([item.closed.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), milliseconds); })]);
  clearTimeout(timer); return result;
}
async function stop(item) {
  if (item.entry.closed) return;
  item.child.kill('SIGTERM');
  if (!await wait(item, 5000)) { item.child.kill('SIGKILL'); assert.ok(await wait(item, 3000), 'Owned subprocess did not close'); }
}
async function run(name, executable, args, expected = 0) {
  const item = start(name, executable, args);
  if (!await wait(item, 30000)) { await stop(item); throw new Error(name + ' exceeded deadline'); }
  check(name, item.entry.exit === expected && !item.entry.truncated && !item.entry.spawnError, { exit:item.entry.exit,stderr:item.entry.stderr });
  return item.entry;
}
async function main() {
  const spec = JSON.parse(await readFile('/input/spec.json','utf8'));
  check('ordinary Linux arm64 target', process.platform === 'linux' && process.arch === 'arm64' && process.getuid() === 10001 && process.getgid() === 10001, { node:process.version,uid:process.getuid(),gid:process.getgid() });
  report.mountInfo = await readFile('/proc/self/mountinfo','utf8');
  const workMount = report.mountInfo.split('\n').find(line => line.split(' ')[4] === '/work');
  check('private work tmpfs permits bundled executable', workMount && !workMount.split(' ')[5].split(',').includes('noexec'), workMount);
  const status = await readFile('/proc/self/status','utf8');
  check('zero capabilities and no-new-privileges', /^CapEff:\s+0+$/m.test(status) && /^CapBnd:\s+0+$/m.test(status) && /^NoNewPrivs:\s+1$/m.test(status), status.match(/^(?:CapEff|CapBnd|NoNewPrivs):.*$/gm));
  check('only loopback network interfaces', Object.keys(os.networkInterfaces()).every(name => name === 'lo'), os.networkInterfaces());
  const archive = await readFile('/input/candidate.tgz'); check('delivery archive digest', sha256(archive) === spec.deliverySha256, { sha256:sha256(archive),bytes:archive.length });
  for (const name of ['result','home','cache','config','data','unpacked','runtime-data']) await mkdir('/work/' + name, { mode:0o700 });
  check('empty dependency cache', (await readdir('/work/cache')).length === 0, []);
  const lookup = await run('no system node or npm on user PATH','/bin/sh',['-c','if command -v node || command -v npm; then exit 1; else exit 0; fi']);
  check('no node/npm path output', lookup.stdout === '', { PATH:env.PATH,stdout:lookup.stdout });
  await run('extract delivery','/bin/tar',['-xzf','/input/candidate.tgz','--no-same-owner','--no-same-permissions','-C','/work/unpacked']);
  const source = '/work/unpacked/momo-linux-arm64', destination = '/work/installed';
  const verified = await verifyBundle(source);
  const { version, fleetRecipeSha256 } = verified.manifest.metadata;
  check('delivery type matches invocation', (fleetRecipeSha256 !== undefined) === (spec.fleet === true));
  report.manifest = { metadata:verified.manifest.metadata,sha256:verified.manifestSha256,files:verified.manifest.files.length };
  await run('offline user-directory install', source + '/runtime/node', [source + '/linux-offline-install.mjs','--destination',destination]);
  const installed = await verifyBundle(destination); check('installed bytes match delivery', installed.manifestSha256 === verified.manifestSha256, { manifestSha256:installed.manifestSha256 });
  const repeated = start('existing destination refusal',source + '/runtime/node',[source + '/linux-offline-install.mjs','--destination',destination]);
  assert.ok(await wait(repeated,30000)); check('existing destination is preserved', repeated.entry.exit !== 0 && /EEXIST/.test(repeated.entry.stderr), { exit:repeated.entry.exit });
  const path = await run('installed command PATH lookup','/bin/sh',['-c','command -v momobot']);
  check('PATH resolves installed wrapper', path.stdout.trim() === destination + '/bin/momobot', path.stdout.trim());
  const installedVersion = await run('installed CLI version','momobot',['--version']); check('frozen application version', installedVersion.stdout.trim() === version, installedVersion.stdout.trim());
  const help = await run('installed CLI help','momobot',['--help']); check('help names installed command', /momobot/.test(help.stdout) && /serve/.test(help.stdout), { bytes:Buffer.byteLength(help.stdout) });
  const probe = `import assert from 'node:assert/strict'; import {createRequire} from 'node:module'; import {createHash} from 'node:crypto'; const require=createRequire('/work/installed/payload/package.json'); const sdk=require('@1password/sdk'); const core=require('@1password/sdk-core'); assert.equal(typeof sdk.createClient,'function'); assert.ok(core.__wasm.memory instanceof WebAssembly.Memory); const {DuckDBInstance}=require('@duckdb/node-api'); const instance=await DuckDBInstance.create(':memory:'); const connection=await instance.connect(); const result=await connection.runAndReadAll('SELECT 42::INTEGER AS answer'); const rows=result.getRowObjectsJson(); assert.deepEqual(rows,[{answer:42}]); connection.closeSync(); instance.closeSync(); const {Resvg}=require('@resvg/resvg-js'); const png=new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="#7c3aed"/></svg>',{font:{loadSystemFonts:false}}).render().asPng(); assert.equal(png.subarray(1,4).toString(),'PNG'); console.log(JSON.stringify({node:process.version,execPath:process.execPath,duckdb:rows,resvg:{pngBytes:png.length,sha256:createHash('sha256').update(png).digest('hex')},onePassword:{sdkLoaded:true,wasmInstantiated:true,authenticated:false}}));`;
  const dependencies = await run('offline dependency execution',destination + '/runtime/node',['--input-type=module','-e',probe]);
  report.dependencies = JSON.parse(dependencies.stdout);
  if (spec.fleet) {
    const nativePath = destination + '/' + installed.fleetNative.path;
    const nativeProbe = `
      import assert from 'node:assert/strict';
      import { createHash } from 'node:crypto';
      import { readFileSync, realpathSync } from 'node:fs';
      import { createRequire } from 'node:module';
      const [path, digest, size, node, version] = process.argv.slice(1);
      const require = createRequire(import.meta.url);
      const origin = require.resolve(path);
      assert.equal(realpathSync(origin), path);
      const bytes = readFileSync(origin);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      assert.equal(sha256, digest);
      assert.equal(bytes.length, Number(size));
      assert.equal(process.execPath, node);
      assert.equal(process.version, version);
      assert.equal(typeof require(origin).snapshot, 'function');
      assert.equal(require.cache[origin]?.filename, origin);
      console.log(JSON.stringify({ origin, sha256, bytes: bytes.length, execPath: process.execPath, nodeVersion: process.version, snapshotExport: true }));`;
    const addon = await run('installed Fleet native addon execution', destination + '/runtime/node', ['--input-type=module', '-e', nativeProbe,
      nativePath, installed.fleetNative.sha256, String(installed.fleetNative.bytes), destination + '/runtime/node', spec.nodeVersion]);
    report.fleetNative = JSON.parse(addon.stdout);
    check('bundled Node loaded the exact installed Fleet addon', report.fleetNative.origin === nativePath
      && report.fleetNative.sha256 === verified.fleetNative.sha256 && report.fleetNative.bytes === verified.fleetNative.bytes
      && report.fleetNative.execPath === destination + '/runtime/node' && report.fleetNative.nodeVersion === spec.nodeVersion
      && report.fleetNative.snapshotExport === true, report.fleetNative);
  }
  const runtime = start('installed local server','momobot',['serve','--local','--port','18979','--data-dir','/work/runtime-data','--no-pair']);
  let health;
  const until = Date.now() + 30000;
  while (Date.now() < until && !runtime.entry.closed) {
    try { const response=await fetch('http://127.0.0.1:18979/api/health',{signal:AbortSignal.timeout(500)}); if(response.ok){health=await response.json();break;} } catch {}
    await delay(100);
  }
  check('installed server local health', health?.app === 'openmausbot' && health?.version === version && Number.isSafeInteger(health?.pid), health ?? { stdout:runtime.entry.stdout,stderr:runtime.entry.stderr });
  const serverStatus=await readFile('/proc/'+health.pid+'/status','utf8');
  const command=(await readFile('/proc/'+health.pid+'/cmdline','utf8')).split('\0').filter(Boolean);
  report.runtime={cliPid:runtime.entry.pid,serverPid:health.pid,parent:Number(serverStatus.match(/^PPid:\s+(\d+)/m)?.[1]),uid:serverStatus.match(/^Uid:\s+(.+)$/m)?.[1],command,health};
  check('bundled Node owns direct runtime child', report.runtime.parent===runtime.entry.pid && report.runtime.uid.trim().split(/\s+/).every(id=>id==='10001') && command[0]===destination+'/runtime/node' && command[1]===destination+'/payload/node_modules/momobot/dist-server/index.js',report.runtime);
  const page=await fetch('http://127.0.0.1:18979/',{signal:AbortSignal.timeout(2000)});const html=await page.text();check('local renderer served',page.status===200 && /<html/i.test(html),{status:page.status,bytes:Buffer.byteLength(html),sha256:sha256(html)});
  await stop(runtime);
  let absent=false;try{process.kill(health.pid,0);}catch(error){if(error.code==='ESRCH')absent=true;else throw error;}
  let refused=false;try{await fetch('http://127.0.0.1:18979/api/health',{signal:AbortSignal.timeout(1000)});}catch(error){refused=error.cause?.code==='ECONNREFUSED';}
  check('owned runtime and listener stopped',runtime.entry.closed && runtime.entry.exit===0 && absent && refused,{exit:runtime.entry.exit,absent,refused});
  const after=await verifyBundle(destination);check('installed payload unchanged after use',after.manifestSha256===verified.manifestSha256,{manifestSha256:after.manifestSha256});
  check('dependency cache remains empty',(await readdir('/work/cache')).length===0,await readdir('/work/cache'));
}
try { await main(); report.status='passed'; }
catch(error){report.status='failed';report.failure={name:error.name,message:error.message,stack:error.stack};}
finally {
  const errors=[];for(const item of [...owned].reverse()){try{await stop(item);}catch(error){errors.push({name:item.entry.name,message:error.message});}}
  report.cleanup={processes:owned.map(({entry})=>({name:entry.name,pid:entry.pid,closed:entry.closed,exit:entry.exit,signal:entry.signal})),errors};
  if(errors.length || owned.some(item=>!item.entry.closed))report.status='failed';
  await mkdir('/work/result',{recursive:true});await writeFile('/work/result/target-report.json',JSON.stringify(report,null,2)+'\n');
  if(report.status==='failed')await writeFile('/work/result/failure.json',JSON.stringify(report.failure ?? report.cleanup,null,2)+'\n');
  emit(report.status==='passed'?{ready:true,checks:report.checks.length}:{failed:true,message:report.failure?.message});
}
process.on('SIGTERM',()=>process.exit(0));
setTimeout(()=>process.exit(3),300000);
