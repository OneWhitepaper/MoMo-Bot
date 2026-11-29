import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const owner = '11111111-1111-4111-8111-111111111111', attempt = '22222222-2222-4222-8222-222222222222';
const script = fileURLToPath(new URL('./cloud-home-browser-supervisor.py', import.meta.url));

function runPython(source, args, onStarted) {
  const child = spawn('/usr/bin/python3', ['-I', '-B', '-c', source, ...args], { env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});
  let stdout = '', stderr = '';
  let notified = false;
  child.stdout.on('data', chunk => {
    stdout += chunk;
    if (!notified && stdout.includes('"started"')) { notified = true; onStarted?.(child); }
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  return new Promise((done, fail) => {
    child.on('error', fail);
    child.on('close', (code, signal) => done({ stdout, stderr, code, signal }));
  });
}

const harness = `import importlib.util,sys,os
spec=importlib.util.spec_from_file_location('momo_h5',sys.argv[1]); s=importlib.util.module_from_spec(spec);spec.loader.exec_module(s)
assert s.OwnedChildren.__module__ == 'momo_h5'
root,owner,attempt,mode=sys.argv[2:]
report=s.supervise(owner,attempt,[sys.executable,'-I','-c',('import sys;sys.exit(7)' if mode=='return' else 'import time; time.sleep(60)')],{'PATH':'/usr/bin:/bin','LANG':'C'},root,subreap=False)
assert report['childrenReaped'] is True`;

test('the supervisor reports the exited browser Node and its actual status', async t => {
  const root = await mkdtemp(join(tmpdir(), 'momo-h5-browser-supervisor-')); t.after(() => rm(root, { recursive: true, force: true }));
  const result = await runPython(harness, [script, root, owner, attempt, 'return']);
  assert.equal(result.code, 0, result.stderr);
  const [started, stopped] = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(started, { version: 1, phase: 'started', owner, attempt, supervisorPid: started.supervisorPid });
  assert.deepEqual(stopped, { ...started, phase: 'stopped', browserPid: stopped.browserPid, exitCode: 7, cancelled: false, childrenReaped: true });
  assert.throws(() => process.kill(stopped.browserPid, 0), { code: 'ESRCH' });
});

test('controller cancellation closes and reaps a real owned local process', async t => {
  const root = await mkdtemp(join(tmpdir(), 'momo-h5-browser-supervisor-')); t.after(() => rm(root, { recursive: true, force: true }));
  const result = await runPython(harness, [script, root, owner, attempt, 'cancel'], child => child.stdin.end('stop\n'));
  assert.equal(result.code, 0, result.stderr);
  const [, stopped] = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(stopped.cancelled, true);
  assert.ok(stopped.exitCode === -15 || stopped.exitCode === -9);
  assert.equal(stopped.childrenReaped, true);
  if (stopped.browserPid) assert.throws(() => process.kill(stopped.browserPid, 0), { code: 'ESRCH' });
});
