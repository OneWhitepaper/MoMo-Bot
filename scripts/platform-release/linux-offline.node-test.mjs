import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile, symlink, link, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { validateLock, makeManifest, verifyBundle } from './linux-offline-core.mjs';
import { installBundle } from './linux-offline-install.mjs';

const sri = 'sha512-' + Buffer.alloc(64, 7).toString('base64');
const lock = () => ({ lockfileVersion: 3, packages: { '': { name: 'momo-linux-offline-build', version: '1.0.0', dependencies: { momobot: 'file:./momo-candidate.tgz' } }, 'node_modules/momobot': { version: '0.1.174', resolved: 'file:momo-candidate.tgz', integrity: sri }, 'node_modules/example': { version: '1.2.3', resolved: 'https://registry.npmjs.org/example/-/example-1.2.3.tgz', integrity: sri } } });
const hash = value => createHash('sha256').update(value).digest('hex');
const meta = { version: '0.1.174', nodeVersion: 'v24.19.0', platform: 'linux', architecture: 'arm64', archiveSha256: 'a'.repeat(64), lockSha256: 'b'.repeat(64), image: 'sha256:' + 'c'.repeat(64) };
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'momo-linux-offline-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'); await mkdir(source, { mode: 0o700 });
  await mkdir(join(source, 'bin')); await writeFile(join(source, 'bin', 'momobot'), 'fixture cli\n', { mode: 0o755 });
  await writeFile(join(source, 'LICENSE'), 'fixture license\n');
  const manifest = await makeManifest(source, meta); await writeFile(join(source, 'manifest.json'), JSON.stringify(manifest) + '\n');
  return { root, source, manifest, target: join(root, 'installed') };
}

test('locks accept exact official registry SRI and the exact local application archive', () => assert.equal(validateLock(lock(), sri).length, 1));
test('locks reject a different archive integrity or an untrusted tarball URL', () => {
  assert.throws(() => validateLock(lock(), 'sha512-' + Buffer.alloc(64, 8).toString('base64')), /archive/);
  const value = lock(); value.packages['node_modules/example'].resolved = 'https://registry.npmjs.org.evil.test/example.tgz';
  assert.throws(() => validateLock(value, sri), /registry/);
});
test('locks reject missing integrity, floating versions and extra local dependencies', () => {
  for (const changed of [{ integrity: undefined }, { version: '*' }, { resolved: 'file:other.tgz' }]) {
    const value = lock(); Object.assign(value.packages['node_modules/example'], changed); assert.throws(() => validateLock(value, sri));
  }
});
test('manifest verification rejects changed bytes and unknown files before installation', async t => {
  const { source, target } = await fixture(t);
  await writeFile(join(source, 'LICENSE'), 'corrupt\n');
  await assert.rejects(verifyBundle(source), /manifest/);
  await assert.rejects(installBundle(source, target), /manifest/);
  await assert.rejects(readFile(join(target, 'LICENSE')), { code: 'ENOENT' });
});
test('inventory refuses symbolic and hard links', async t => {
  const { root, source } = await fixture(t);
  await symlink('/etc/passwd', join(source, 'bad'));
  await assert.rejects(makeManifest(source, meta), /regular|link/);
  await rm(join(source, 'bad')); await writeFile(join(root, 'outside'), 'fixture'); await link(join(root, 'outside'), join(source, 'bad'));
  await assert.rejects(makeManifest(source, meta), /regular|link/);
});
test('manifest paths cannot escape the bundle', async t => {
  const { source, manifest } = await fixture(t);
  for (const path of ['../outside', 'bad\nname', 'bad\\name', 'bad' + String.fromCodePoint(127)]) {
    manifest.files[0].path = path; await writeFile(join(source, 'manifest.json'), JSON.stringify(manifest));
    await assert.rejects(verifyBundle(source), /path/);
  }
});
test('installation preserves an existing destination and installs into a new directory only', async t => {
  const { source, target, manifest } = await fixture(t);
  await mkdir(target); await writeFile(join(target, 'sentinel'), 'keep');
  await assert.rejects(installBundle(source, target), /exist|EEXIST/);
  assert.equal(await readFile(join(target, 'sentinel'), 'utf8'), 'keep');
  await rm(target, { recursive: true });
  const receipt = await installBundle(source, target);
  assert.equal(receipt.manifestSha256, hash(await readFile(join(source, 'manifest.json'))));
  assert.deepEqual((await verifyBundle(target)).manifest, manifest);
  assert.equal(await readFile(join(target, 'LICENSE'), 'utf8'), 'fixture license\n');
});

test('unknown bundle content and destinations inside the source are refused', async t => {
  const { source } = await fixture(t);
  await assert.rejects(installBundle(source, join(source, 'nested')), /outside/);
  await writeFile(join(source, 'unexpected'), 'extra');
  await assert.rejects(verifyBundle(source), /manifest/);
});

test('Fleet builds bind the npm archive to the fixed production lock', async () => {
  const { lockFleetApplication } = await import('./linux-offline-core.mjs');
  const template = lock();
  delete template.packages['node_modules/momobot'];
  const application = { name: 'momobot', version: '0.1.174', private: true, license: 'Apache-2.0', type: 'module', bin: { momobot: 'cli.js' }, engines: { node: '>=24' }, dependencies: { example: '1.2.3' } };
  const bound = lockFleetApplication(template, application, sri);
  assert.equal(bound.packages['node_modules/momobot'].integrity, sri);
  assert.deepEqual(bound.packages['node_modules/momobot'].dependencies, { example: '1.2.3' });
  assert.equal(validateLock(bound, sri).length, 1);
  assert.equal(template.packages['node_modules/momobot'], undefined);
  assert.throws(() => lockFleetApplication(template, { ...application, dependencies: { example: '^1.2.3' } }, sri), /locked direct dependency/);
  assert.throws(() => lockFleetApplication(template, { ...application, dependencies: { unlisted: '1.2.3' } }, sri), /locked direct dependency/);
  assert.throws(() => lockFleetApplication(lock(), application, sri), /application entry/);
});

const fleetSource = { sourceCommit: '9'.repeat(40), dataSchema: 1, readableSchemas: [1] };
test('Fleet release identity is derived from installed source and exact build inputs', async () => {
  const { fleetBundleIdentity } = await import('./linux-offline-core.mjs');
  const recipe = 'd'.repeat(64), fleet = fleetBundleIdentity(fleetSource, meta, recipe);
  assert.deepEqual(fleet, fleetBundleIdentity(structuredClone(fleetSource), structuredClone(meta), recipe));
  assert.deepEqual({ sourceCommit: fleet.sourceCommit, dataSchema: fleet.dataSchema, readableSchemas: fleet.readableSchemas }, fleetSource);
  assert.match(fleet.buildId, /^linux-arm64-[a-f0-9]{64}$/);
  for (const value of [{ ...meta, archiveSha256: '1'.repeat(64) }, { ...meta, lockSha256: '2'.repeat(64) }, { ...meta, image: 'sha256:' + '3'.repeat(64) }]) {
    assert.notEqual(fleetBundleIdentity(fleetSource, value, recipe).buildId, fleet.buildId);
  }
  assert.notEqual(fleetBundleIdentity(fleetSource, meta, 'e'.repeat(64)).buildId, fleet.buildId);
  assert.throws(() => fleetBundleIdentity(undefined, meta, recipe), /Fleet source identity/);
  for (const source of [{ ...fleetSource, sourceCommit: 'dirty' }, { ...fleetSource, readableSchemas: [2] }, { ...fleetSource, readableSchemas: [1, 1] }, { ...fleetSource, buildId: 'external' }]) {
    assert.throws(() => fleetBundleIdentity(source, meta, recipe), /Fleet source identity/);
  }
});

test('installed Fleet bundle verification binds embedded identity to the source marker and recipe', async t => {
  const { source, metadata, app, files } = await fleetBundleFixture(t);
  const { fleet } = metadata;
  const manifest = await makeManifest(source, metadata);
  const manifestPath = join(source, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  assert.deepEqual((await verifyBundle(source)).manifest.metadata.fleet, fleet);
  await writeFile(manifestPath, JSON.stringify({ ...manifest, metadata: { ...metadata, fleet: { ...fleet, buildId: 'changed' } } }));
  await assert.rejects(verifyBundle(source), /Fleet bundle identity/);
  await writeFile(files.app, JSON.stringify({ name: 'momobot', version: meta.version }));
  await assert.rejects(makeManifest(source, metadata), /Fleet source identity/);
  await writeFile(files.app, JSON.stringify(app));
  await assert.rejects(makeManifest(source, meta), /Fleet release identity/);
});

async function fleetBundleFixture(t) {
  const { fleetBundleIdentity } = await import('./linux-offline-core.mjs');
  const { source } = await fixture(t);
  const appRoot = join(source, 'payload', 'node_modules', 'momobot');
  const nativeRoot = join(appRoot, 'dist-server', 'native', 'fleet-store', 'linux-arm64-gnu');
  await mkdir(nativeRoot, { recursive: true });
  const runtimeLockTemplate = lock();
  delete runtimeLockTemplate.packages['node_modules/momobot'];
  const runtimeLock = JSON.stringify(runtimeLockTemplate);
  const pnpmLock = 'lockfileVersion: 9.0\n';
  const binary = Buffer.alloc(64);
  binary.write('\x7fELF', 0, 'binary');
  binary.set([2, 1, 1], 4);
  binary.writeUInt16LE(3, 16);
  binary.writeUInt16LE(183, 18);
  const native = { schemaVersion: 1, kind: 'momo.fleet-store.readonly', platform: 'linux', architecture: 'arm64', libc: 'glibc', napiVersion: 8,
    sourceSha256: 'e'.repeat(64), headerTreeSha256: 'f'.repeat(64), compilerSha256: '8'.repeat(64), binarySha256: hash(binary), binaryBytes: binary.length };
  const nativeManifest = JSON.stringify(native);
  const provenance = { schemaVersion: 1, sourceCommit: fleetSource.sourceCommit, pnpmVersion: '10.33.0', pnpmSha256: '3'.repeat(64),
    nodeVersion: 'v24.13.0', nodeSha256: '4'.repeat(64), platform: 'darwin', architecture: 'arm64', pnpmLockSha256: hash(pnpmLock),
    workspaceConfigSha256: '5'.repeat(64), runtimeLockSha256: hash(runtimeLock), nativeSourceSha256: native.sourceSha256,
    nativeManifestSha256: hash(nativeManifest) };
  const app = { name: 'momobot', version: meta.version, private: true, license: 'Apache-2.0', type: 'module', bin: { momobot: 'cli.js' },
    engines: { node: '>=24' }, dependencies: { example: '1.2.3' }, momoFleetSource: fleetSource, momoFleetBuild: provenance };
  const { lockFleetApplication } = await import('./linux-offline-core.mjs');
  const payloadLock = JSON.stringify(lockFleetApplication(runtimeLockTemplate, app, sri), null, 2) + '\n';
  const metadata = { ...meta, lockSha256: hash(payloadLock), fleetRecipeSha256: 'd'.repeat(64) };
  metadata.fleet = fleetBundleIdentity(fleetSource, metadata, metadata.fleetRecipeSha256);
  const files = {
    app: join(appRoot, 'package.json'), runtimeLock: join(appRoot, 'momo-fleet-runtime-lock.json'),
    payloadLock: join(source, 'payload', 'package-lock.json'), native: join(nativeRoot, 'fleet-store.node'),
    nativeManifest: join(nativeRoot, 'manifest.json'),
  };
  for (const [key, content] of Object.entries({ app: JSON.stringify(app), runtimeLock, payloadLock, native: binary, nativeManifest })) {
    await writeFile(files[key], content);
  }
  return { source, metadata, files, app, binary, provenance };
}

test('Fleet requires source build provenance and the exact archive-borne lock', async t => {
  const { source, metadata, files, app } = await fleetBundleFixture(t);
  await makeManifest(source, metadata);
  await writeFile(files.app, JSON.stringify({ ...app, momoFleetBuild: undefined }));
  await assert.rejects(makeManifest(source, metadata), /Fleet build provenance/);
  await writeFile(files.app, JSON.stringify(app));
  await writeFile(files.runtimeLock, '{}');
  await assert.rejects(makeManifest(source, metadata), /Fleet source runtime lock/);
});

test('Fleet requires the exact shipped npm lock and rejects a separately rehashed drift', async t => {
  const { fleetBundleIdentity } = await import('./linux-offline-core.mjs');
  const { source, metadata, files } = await fleetBundleFixture(t);
  await makeManifest(source, metadata);
  await writeFile(files.payloadLock, '{}');
  await assert.rejects(makeManifest(source, metadata), /Fleet shipped npm lock digest/);
  metadata.lockSha256 = hash('{}');
  metadata.fleet = fleetBundleIdentity(fleetSource, metadata, metadata.fleetRecipeSha256);
  await assert.rejects(makeManifest(source, metadata), /Fleet shipped npm lock contents/);
});

test('Fleet native slot is bound to the producer manifest and binary', async t => {
  const { source, metadata, files, binary } = await fleetBundleFixture(t);
  await makeManifest(source, metadata);
  const tampered = Buffer.from(binary); tampered[19] = 1;
  await writeFile(files.native, tampered);
  await assert.rejects(makeManifest(source, metadata), /Fleet native binary/);
  await rm(files.native);
  await assert.rejects(makeManifest(source, metadata), /ENOENT.*fleet-store\.node/);
  await writeFile(files.native, binary);
  await writeFile(files.nativeManifest, '{}');
  await assert.rejects(makeManifest(source, metadata), /Fleet native manifest digest/);
});

test('Fleet target refuses to run without its resolve and replay receipts', async t => {
  const { root } = await fixture(t);
  const output = join(root, 'unqualified-target');
  const controller = fileURLToPath(new URL('./linux-offline-run.py', import.meta.url));
  const result = spawnSync('python3', [controller, 'target', '--fleet', '--archive', join(root, 'missing.tgz'), '--archive-sha256', meta.archiveSha256,
    '--image', meta.image, '--endpoint', 'unix:///nonexistent.sock', '--output', output], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Fleet target requires --locked-source and --replay-source/);
  await assert.rejects(readFile(join(output, 'fleet-release.json')), { code: 'ENOENT' });
});
