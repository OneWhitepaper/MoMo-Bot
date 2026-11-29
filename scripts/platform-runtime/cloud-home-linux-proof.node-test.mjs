import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const owner = '11111111-1111-4111-8111-111111111111';
const pid = 12345;
const entry = fileURLToPath(new URL('./cloud-home-linux-proof.mjs', import.meta.url));

function observe(scenario) {
  const preload = `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const scenario=${JSON.stringify(scenario)},owner=${JSON.stringify(owner)},pid=${pid},calls=[];
const failure=code=>Object.assign(new Error('Synthetic process metadata unavailable'),{code});
Object.defineProperty(process,'platform',{value:'linux'});process.getuid=()=>0;
const record=(method,path)=>{calls.push({method,path});};
process.once('exit',()=>process.stderr.write('fixture-observations:'+JSON.stringify(calls)+'\\n'));
fs.lstat=async path=>{
 record('lstat',path);if(path!=='/proc/'+pid)throw new Error('Unexpected process path');
 if(scenario.pathError)throw failure(scenario.pathError);
 return {isDirectory:()=>scenario.pathKind!=='file'&&scenario.pathKind!=='symlink'};
};
fs.readFile=async path=>{
 record('readFile',path);
 if(path==='/var/lib/momo-h5-control/'+owner+'/network-config.json')return JSON.stringify({owner});
 if(path==='/proc/'+pid+'/stat'){
  if(scenario.statError)throw failure(scenario.statError);
  const fields=Array(22).fill('0');fields[0]=scenario.state??'S';fields[1]='1';fields[2]=String(pid);fields[3]=String(pid);fields[19]=scenario.startTime??'100';
  return String(scenario.statPid??pid)+' (synthetic fixture) '+fields.join(' ');
 }
 throw new Error('Unexpected file read');
};
fs.readlink=async path=>{
 record('readlink',path);
 if(path==='/proc/'+pid+'/ns/net'){if(scenario.namespaceError)throw failure(scenario.namespaceError);return 'net:[123]';}
 if(path==='/proc/'+pid+'/exe'){if(scenario.executableError)throw failure(scenario.executableError);return '/synthetic/node';}
 throw new Error('Unexpected metadata read');
};
fs.readdir=async()=>{throw new Error('Unexpected directory scan');};
syncBuiltinESMExports();`;
  const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, entry,
    'absent', owner, String(pid), '12346', 'none'], { encoding: 'utf8', timeout: 3000, maxBuffer: 128 * 1024, env: { PATH: '/usr/bin:/bin' } });
  assert.equal(result.error, undefined);
  const trace = result.stderr.split('\n').find(line => line.startsWith('fixture-observations:'));
  assert.ok(trace, 'Owned process must report its synthetic observations');
  return { ...result, calls: JSON.parse(trace.slice('fixture-observations:'.length)) };
}

for (const pathError of ['ENOENT']) {
  test(`absence requires an observed ${pathError} from the exact PID directory`, () => {
    const result = observe({ pathError, statError: pathError });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { owner, pid, absent: true });
    assert.deepEqual(result.calls.filter(call => call.path.startsWith('/proc/')), [{ method: 'lstat', path: `/proc/${pid}` }]);
  });
}

for (const [field, code] of [['statError', 'ENOENT'], ['statError', 'ESRCH'], ['namespaceError', 'ENOENT'],
  ['namespaceError', 'ESRCH'], ['executableError', 'ENOENT'], ['executableError', 'ESRCH']]) {
  test(`a present PID with ${field}=${code} cannot produce an absence receipt`, () => {
    const result = observe({ [field]: code });
    assert.notEqual(result.status, 0, 'Incomplete process metadata must not establish absence');
    assert.equal(result.stdout, '');
    assert.ok(result.calls.some(call => call.method === 'lstat' && call.path === `/proc/${pid}`));
  });
}

for (const scenario of [{ startTime: '99999999999999999999' }, { state: 'Z', executableError: 'ENOENT' }, { statPid: pid + 1 }]) {
  test(`a present or reused PID stays present for ${JSON.stringify(scenario)}`, () => {
    const result = observe(scenario);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.deepEqual(result.calls.filter(call => call.path.startsWith('/proc/')), [{ method: 'lstat', path: `/proc/${pid}` }]);
  });
}

for (const pathError of ['ESRCH', 'EPERM', 'EACCES', 'EIO', 'ENOTDIR']) {
  test(`an exact PID directory ${pathError} remains an error`, () => {
    const result = observe({ pathError });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.ok(result.calls.some(call => call.method === 'lstat' && call.path === `/proc/${pid}`));
  });
}

for (const pathKind of ['file', 'symlink']) {
  test(`an unexpected PID path kind ${pathKind} cannot establish absence`, () => {
    const result = observe({ pathKind });
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout, '');
    assert.ok(result.calls.some(call => call.method === 'lstat' && call.path === `/proc/${pid}`));
  });
}

test('the privileged proof still imports only its fixed built-in dependencies', async () => {
  const source = await readFile(entry, 'utf8');
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gmu)].map(match => match[1]).sort();
  assert.deepEqual(imports, ['node:assert/strict', 'node:child_process', 'node:crypto', 'node:fs/promises', 'node:https']);
  assert.equal(/\bimport\s*\(/u.test(source), false);
});
