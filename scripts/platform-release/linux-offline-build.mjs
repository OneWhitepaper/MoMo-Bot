import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, writeFile, readdir, lstat, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { FLEET_RUNTIME_LOCK, fleetBuildProvenance, fleetBundleIdentity, lockFleetApplication, makeManifest, sha256, validateLock, verifyBundle } from './linux-offline-core.mjs';

const commands = [];
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
async function run(name, executable, args, timeout = 180000) {
  emit({ stage: name });
  const entry = { name, executable, args, exit: null, signal: null, stdout: '', stderr: '', timedOut: false }; commands.push(entry);
  const child = spawn(executable, args, { cwd: '/work/project', env: process.env, stdio: ['ignore','pipe','pipe'] });
  entry.pid = child.pid;
  let overflow = false, escalation;
  const append = key => data => { if (entry[key].length + data.length > 1024 * 1024) { overflow = true; child.kill('SIGTERM'); } else entry[key] += data.toString(); };
  child.stdout.on('data', append('stdout')); child.stderr.on('data', append('stderr'));
  const timer = setTimeout(() => { entry.timedOut = true; child.kill('SIGTERM'); escalation = setTimeout(() => child.kill('SIGKILL'), 2000); }, timeout);
  try {
    await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', (code, signal) => { entry.exit = code; entry.signal = signal; resolve(); }); });
  } finally { clearTimeout(timer); clearTimeout(escalation); await writeFile('/work/result/commands.json', JSON.stringify(commands, null, 2) + '\n'); }
  assert.ok(entry.exit === 0 && !entry.timedOut && !overflow, name + ': ' + entry.stderr.slice(-4000));
  return entry.stdout;
}
async function normalize(root) {
  for (const name of await readdir(root)) {
    const path = join(root, name), st = await lstat(path);
    assert.ok(st.isDirectory() || st.isFile(), 'Unsupported bundle link or object');
    if (st.isDirectory()) { await chmod(path, 0o755); await normalize(path); }
    else { assert.equal(st.nlink, 1); await chmod(path, st.mode & 0o111 ? 0o755 : 0o644); }
  }
}
async function build() {
  const spec = JSON.parse(await readFile('/input/spec.json', 'utf8'));
  assert.ok(process.platform === 'linux' && process.arch === 'arm64' && process.getuid() === 10001 && process.getgid() === 10001 && process.version === spec.nodeVersion, 'Unexpected build identity');
  assert.ok(['resolve','replay'].includes(spec.mode));
  for (const path of ['home','cache','project','result']) await mkdir('/work/' + path, { mode: 0o700 });
  for (const name of ['empty.npmrc','empty-global.npmrc']) await writeFile('/work/' + name, '', { mode: 0o600 });
  const archive = await readFile('/input/candidate.tgz'); assert.equal(sha256(archive), spec.archiveSha256);
  const archiveSRI = 'sha512-' + createHash('sha512').update(archive).digest('base64');
  const applicationFile = await readFile('/input/application-package.json');
  const application = JSON.parse(applicationFile);
  assert.equal(application.version, spec.version);
  assert.equal(application.momoFleetSource !== undefined || application.momoFleetBuild !== undefined, spec.fleet === true, 'Fleet manifest selection must match the npm application');
  let fleetLock, fleetRecipeSha256, fleetBuild;
  if (spec.fleet) {
    assert.match(spec.controllerSha256, /^[a-f0-9]{64}$/);
    const runtimeLock = await readFile('/input/' + FLEET_RUNTIME_LOCK);
    fleetBuild = fleetBuildProvenance(application, runtimeLock);
    const names = ['linux-offline-build.mjs', 'linux-offline-core.mjs', 'linux-offline-install.mjs', FLEET_RUNTIME_LOCK, 'application-package.json'];
    const recipe = await Promise.all(names.map(async name => sha256(await readFile('/input/' + name))));
    fleetRecipeSha256 = sha256(JSON.stringify([spec.controllerSha256, ...recipe]));
    fleetLock = Buffer.from(JSON.stringify(lockFleetApplication(JSON.parse(runtimeLock), application, archiveSRI), null, 2) + '\n');
  }
  const project = { name: 'momo-linux-offline-build', private: true, version: '1.0.0', dependencies: { momobot: 'file:./momo-candidate.tgz' } };
  await writeFile('/work/project/package.json', JSON.stringify(project, null, 2) + '\n');
  await cp('/input/candidate.tgz', '/work/project/momo-candidate.tgz');
  const npm = (await run('npm-version','/usr/local/bin/npm',['--version'])).trim();
  const flags = ['--ignore-scripts','--no-audit','--no-fund','--include=optional','--fetch-retries=0','--registry=https://registry.npmjs.org/'];
  if (fleetLock) flags.push('--omit=dev');
  if (spec.mode === 'resolve') {
    if (fleetLock) await writeFile('/work/project/package-lock.json', fleetLock);
    else await run('resolve-fixed-lock','/usr/local/bin/npm',['install','--package-lock-only',...flags]);
  } else {
    const lock = await readFile('/input/package-lock.json'); assert.equal(sha256(lock), spec.lockSha256);
    if (fleetLock) assert.deepEqual(lock, fleetLock, 'Replay lock differs from the fixed Fleet lock');
    const cache = await readFile('/input/cache.tgz'); assert.equal(sha256(cache), spec.cacheSha256);
    await writeFile('/work/project/package-lock.json', lock);
    await run('restore-private-cache','/bin/tar',['-xzf','/input/cache.tgz','--no-same-owner','-C','/work/cache']);
  }
  const lockBytes = await readFile('/work/project/package-lock.json'), lock = JSON.parse(lockBytes);
  const registry = validateLock(lock, archiveSRI);
  await writeFile('/work/result/registry-lock.json', JSON.stringify(registry, null, 2) + '\n');
  await run('install-fixed-dependencies','/usr/local/bin/npm',['ci',...flags,...(spec.mode === 'replay' ? ['--offline'] : [])]);
  assert.equal(sha256(await readFile('/work/project/package-lock.json')), sha256(lockBytes), 'npm changed the frozen lock');
  await cp('/work/project/package-lock.json', '/work/result/package-lock.json');
  if (spec.mode === 'resolve') await run('freeze-private-cache','/bin/tar',['-czf','/work/result/cache.tgz','-C','/work/cache','_cacache']);
  const bundle = '/work/result/bundle';
  await mkdir(bundle, { mode: 0o755 });
  for (const name of ['bin','runtime','payload']) await mkdir(join(bundle,name), { mode: 0o755 });
  await cp('/work/project/node_modules', join(bundle,'payload/node_modules'), { recursive: true, dereference: false });
  const bins = await readdir(join(bundle,'payload/node_modules/.bin'));
  assert.deepEqual(bins, ['momobot'], 'Unexpected dependency CLI links');
  await rm(join(bundle,'payload/node_modules/.bin'), { recursive: true });
  await cp('/work/project/package.json', join(bundle,'payload/package.json'));
  await cp('/work/project/package-lock.json', join(bundle,'payload/package-lock.json'));
  await cp('/usr/local/bin/node', join(bundle,'runtime/node'));
  await cp('/usr/local/LICENSE', join(bundle,'runtime/LICENSE'));
  for (const name of ['linux-offline-core.mjs','linux-offline-install.mjs']) await cp('/input/' + name, join(bundle,name));
  await writeFile(join(bundle,'bin/momobot'), '#!/bin/sh\nset -eu\nMOMO_RUNTIME_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)\ntest -f "$MOMO_RUNTIME_ROOT/.installed.json" && test ! -e "$MOMO_RUNTIME_ROOT/.installing" || { echo "Incomplete MoMo installation" >&2; exit 64; }\nexec "$MOMO_RUNTIME_ROOT/runtime/node" "$MOMO_RUNTIME_ROOT/payload/node_modules/momobot/cli.js" "$@"\n', { mode: 0o755 });
  await writeFile(join(bundle,'README.txt'), 'MoMo bot Linux arm64 offline user-directory runtime\n\nVerify the outer archive SHA256 from its release record before extraction.\nUse the included Node runtime:\n  ./runtime/node ./linux-offline-install.mjs --destination /absolute/new-user-owned-directory\nThen run /absolute/new-user-owned-directory/bin/momobot --help\nThe destination parent must already exist, belong to your user, and not be group/world writable. Existing destinations are never overwritten. Failed copies retain a marked incomplete destination; use a new directory.\nNo npm, network, system service or root installation is used on the target.\nThis candidate was qualified only against its exact recorded Linux arm64 glibc image; Linux distributions and shared-library compatibility need separate qualification.\n');
  await normalize(bundle);
  const metadata = { version: spec.version, nodeVersion: process.version, platform: process.platform, architecture: process.arch, archiveSha256: spec.archiveSha256, lockSha256: sha256(lockBytes), image: spec.image };
  const app = await makeManifest(join(bundle,'payload/node_modules/momobot'), metadata);
  const expected = JSON.parse(await readFile('/input/application-files.json','utf8'));
  const compare = items => items.map(({path,bytes,sha256}) => ({path,bytes,sha256})).sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  assert.deepEqual(compare(app.files), compare(expected), 'Installed application differs from frozen archive');
  if (spec.fleet) {
    assert.deepEqual(await readFile(join(bundle, 'payload/node_modules/momobot/package.json')), applicationFile, 'Installed application identity file changed');
    metadata.fleetRecipeSha256 = fleetRecipeSha256;
    metadata.fleet = fleetBundleIdentity(application.momoFleetSource, metadata, fleetRecipeSha256);
  }
  const manifest = await makeManifest(bundle, metadata);
  await writeFile(join(bundle,'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
  const verified = await verifyBundle(bundle);
  const receipt = { mode: spec.mode, npm, node: process.version, uid: process.getuid(), gid: process.getgid(), image: spec.image, archiveSha256: spec.archiveSha256, archiveSRI, lockSha256: sha256(lockBytes), registry, manifestSha256: verified.manifestSha256, fileCount: manifest.files.length, nodeSha256: sha256(await readFile(join(bundle,'runtime/node'))), applicationFiles: app.files.length, nativeFiles: manifest.files.filter(f => /\.(?:node|wasm|so)$/.test(f.path)), osRelease: await readFile('/etc/os-release','utf8'), glibc: process.report.getReport().header.glibcVersionRuntime };
  if (metadata.fleet) Object.assign(receipt, { version: metadata.version, fleet: metadata.fleet, fleetRecipeSha256, fleetBuild, fleetNative: verified.fleetNative });
  await writeFile('/work/result/build-report.json', JSON.stringify(receipt, null, 2) + '\n');
  emit({ ready: true, mode: spec.mode, manifestSha256: receipt.manifestSha256, fileCount: receipt.fileCount });
}
try { await build(); }
catch (error) { await mkdir('/work/result', { recursive: true }); await writeFile('/work/result/failure.json', JSON.stringify({ name:error.name,message:error.message,stack:error.stack },null,2)+'\n'); emit({ failed: true, message:error.message }); }
process.on('SIGTERM', () => process.exit(0));
setTimeout(() => process.exit(3), 300000);
