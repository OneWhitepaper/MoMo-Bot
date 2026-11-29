import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
const hexadecimal = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const exactVersion = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value);
const integrity = value => typeof value === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(value) && Buffer.from(value.slice(7), 'base64').length === 64;
function relativePath(value) {
  assert.ok(typeof value === 'string' && value.length > 0 && value.length <= 2048 && !value.includes('\\') && ![...value].some(character => character.codePointAt(0) < 32 || character.codePointAt(0) === 127) && !value.startsWith('/') && value.split('/').every(part => part && part !== '.' && part !== '..'), 'Invalid manifest path');
  return value;
}
export function validateLock(lock, archiveIntegrity) {
  assert.ok(lock?.lockfileVersion === 3 && lock.packages && typeof lock.packages === 'object', 'Unsupported npm lock');
  assert.ok(integrity(archiveIntegrity), 'Invalid archive integrity');
  assert.equal(lock.packages['']?.dependencies?.momobot, 'file:./momo-candidate.tgz', 'Unexpected archive dependency');
  const application = lock.packages['node_modules/momobot'];
  assert.ok(application && application.resolved === 'file:momo-candidate.tgz' && application.integrity === archiveIntegrity && exactVersion(application.version), 'Unexpected application archive identity');
  const registry = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === '' || path === 'node_modules/momobot') continue;
    relativePath(path);
    assert.ok(path.startsWith('node_modules/') && !entry.link && exactVersion(entry.version), 'Invalid locked package');
    assert.ok(integrity(entry.integrity), 'Missing exact sha512 integrity');
    const url = new URL(entry.resolved);
    assert.ok(url.protocol === 'https:' && url.hostname === 'registry.npmjs.org' && !url.port && !url.username && !url.password && !url.search && !url.hash && url.pathname.endsWith('.tgz'), 'Nonofficial registry tarball');
    registry.push({ path, version: entry.version, resolved: url.href, integrity: entry.integrity, optional: entry.optional === true });
  }
  return registry.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}
export function lockFleetApplication(template, application, archiveIntegrity) {
  assert.ok(template?.packages && !Object.hasOwn(template.packages, 'node_modules/momobot'), 'Fixed lock must omit the local application entry');
  assert.ok(application?.name === 'momobot' && application.private === true && application.type === 'module'
    && application.license === 'Apache-2.0' && exactVersion(application.version) && application.engines?.node === '>=24', 'Invalid MoMo npm application');
  assert.deepEqual(application.bin, { momobot: 'cli.js' });
  assert.ok(application.dependencies && Object.keys(application.dependencies).length > 0, 'Missing direct application dependencies');
  for (const [name, version] of Object.entries(application.dependencies)) {
    assert.ok(exactVersion(version) && template.packages[`node_modules/${name}`]?.version === version, `Unexpected locked direct dependency: ${name}`);
  }
  const result = { ...template, packages: { ...template.packages, 'node_modules/momobot': {
    version: application.version, resolved: 'file:momo-candidate.tgz', integrity: archiveIntegrity, license: application.license,
    dependencies: application.dependencies, bin: application.bin, engines: application.engines,
  } } };
  validateLock(result, archiveIntegrity);
  return result;
}
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const MAX_LOCK_BYTES = 8 * 1024 ** 2;
const APP_ROOT = 'payload/node_modules/momobot';
export const FLEET_RUNTIME_LOCK = 'momo-fleet-runtime-lock.json';
export const FLEET_NATIVE_SLOT = 'dist-server/native/fleet-store/linux-arm64-gnu';

export function fleetBuildProvenance(application, runtimeLock) {
  const proof = application?.momoFleetBuild;
  const digests = ['pnpmSha256', 'nodeSha256', 'pnpmLockSha256', 'workspaceConfigSha256', 'runtimeLockSha256', 'nativeSourceSha256', 'nativeManifestSha256'];
  assert.ok(proof?.schemaVersion === 1 && Object.keys(proof).length === 13
    && /^[a-f0-9]{40}$/.test(proof.sourceCommit) && proof.sourceCommit === application.momoFleetSource?.sourceCommit
    && exactVersion(proof.pnpmVersion) && /^v24\.\d+\.\d+$/.test(proof.nodeVersion)
    && ['darwin', 'linux'].includes(proof.platform) && ['arm64', 'x64'].includes(proof.architecture)
    && digests.every(key => hexadecimal(proof[key])), 'Invalid Fleet build provenance');
  assert.equal(sha256(runtimeLock), proof.runtimeLockSha256, 'Fleet source runtime lock digest mismatch');
  return proof;
}

export function fleetBundleIdentity(source, metadata, recipeSha256) {
  assert.ok(source && typeof source === 'object' && Object.keys(source).length === 3
    && typeof source.sourceCommit === 'string' && /^[a-f0-9]{40}$/.test(source.sourceCommit)
    && positiveInteger(source.dataSchema) && Array.isArray(source.readableSchemas)
    && source.readableSchemas.length > 0 && source.readableSchemas.length <= 64
    && [...source.readableSchemas].every(positiveInteger) && new Set(source.readableSchemas).size === source.readableSchemas.length
    && source.readableSchemas.includes(source.dataSchema), 'Invalid Fleet source identity');
  validateMetadata(metadata);
  assert.ok(hexadecimal(recipeSha256), 'Invalid Fleet recipe digest');
  const { sourceCommit, dataSchema, readableSchemas } = source;
  const { platform, architecture, version, nodeVersion, archiveSha256, lockSha256, image } = metadata;
  const identity = [sourceCommit, dataSchema, readableSchemas, version, nodeVersion, archiveSha256, lockSha256, image, recipeSha256];
  return { sourceCommit, buildId: `${platform}-${architecture}-${sha256(JSON.stringify(identity))}`, dataSchema, readableSchemas: [...readableSchemas] };
}
export async function readRegular(path, maximum = 512 * 1024 ** 2) {
  const before = await lstat(path, { bigint: true });
  assert.ok(before.isFile() && before.nlink === 1n && before.size <= BigInt(maximum), 'Expected bounded regular single-link file');
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await fd.stat({ bigint: true });
    assert.equal(opened.dev, before.dev); assert.equal(opened.ino, before.ino);
    const bytes = await fd.readFile();
    const after = await fd.stat({ bigint: true });
    for (const key of ['dev', 'ino', 'size', 'mode', 'nlink', 'mtimeNs', 'ctimeNs']) assert.equal(opened[key], after[key], 'File changed during read');
    assert.equal(BigInt(bytes.length), after.size);
    return { bytes, mode: Number(after.mode & 0o777n) };
  } finally { await fd.close(); }
}
async function inventory(root, ignored) {
  assert.equal(await realpath(root), root, 'Bundle root must be canonical');
  const files = [], directories = []; let total = 0;
  async function visit(base, prefix = '', depth = 0) {
    assert.ok(depth < 32 && files.length + directories.length < 50000, 'Bundle inventory limit');
    for (const name of (await readdir(base)).sort()) {
      if (!prefix && ignored.has(name)) continue;
      const path = relativePath(prefix ? prefix + '/' + name : name), full = join(base, name), stat = await lstat(full);
      if (stat.isDirectory()) {
        assert.equal(stat.mode & 0o777, 0o755, 'Unexpected directory mode');
        directories.push({ path, mode: 0o755 }); await visit(full, path, depth + 1);
      } else {
        const { bytes, mode } = await readRegular(full);
        assert.ok(mode === 0o644 || mode === 0o755, 'Unexpected file mode');
        total += bytes.length; assert.ok(total <= 1536 * 1024 ** 2, 'Bundle size limit');
        files.push({ path, mode, bytes: bytes.length, sha256: sha256(bytes) });
      }
    }
  }
  await visit(root);
  return { directories, files };
}
function validateMetadata(metadata) {
  assert.ok(metadata && metadata.platform === 'linux' && metadata.architecture === 'arm64' && /^v24\.\d+\.\d+$/.test(metadata.nodeVersion) && exactVersion(metadata.version), 'Unsupported runtime metadata');
  for (const key of ['archiveSha256', 'lockSha256']) assert.ok(hexadecimal(metadata[key]), 'Invalid artifact digest');
  assert.ok(/^sha256:[a-f0-9]{64}$/.test(metadata.image), 'Invalid image identity');
}
async function fleetNativeAsset(appRoot, proof) {
  const root = join(appRoot, FLEET_NATIVE_SLOT);
  const names = (await readdir(root)).sort();
  assert.ok(names.every(name => name === 'fleet-store.node' || name === 'manifest.json'), 'Unexpected Fleet native slot file');
  const { bytes: manifestBytes } = await readRegular(join(root, 'manifest.json'), 8192);
  assert.equal(sha256(manifestBytes), proof.nativeManifestSha256, 'Fleet native manifest digest mismatch');
  const native = JSON.parse(manifestBytes);
  assert.ok(native?.schemaVersion === 1 && Object.keys(native).length === 11 && native.kind === 'momo.fleet-store.readonly'
    && native.platform === 'linux' && native.architecture === 'arm64' && native.libc === 'glibc' && native.napiVersion === 8
    && native.sourceSha256 === proof.nativeSourceSha256 && ['headerTreeSha256', 'compilerSha256', 'binarySha256'].every(key => hexadecimal(native[key]))
    && positiveInteger(native.binaryBytes), 'Invalid Fleet native manifest');
  const path = join(root, 'fleet-store.node');
  const { bytes: binary } = await readRegular(path, 64 * 1024 ** 2);
  assert.ok(binary.length === native.binaryBytes && sha256(binary) === native.binarySha256 && binary.length >= 64
    && binary.subarray(0, 7).equals(Buffer.from([127, 69, 76, 70, 2, 1, 1]))
    && binary.readUInt16LE(16) === 3 && binary.readUInt16LE(18) === 183, 'Fleet native binary mismatch');
  return { path: `${APP_ROOT}/${FLEET_NATIVE_SLOT}/fleet-store.node`, bytes: native.binaryBytes, sha256: native.binarySha256 };
}

async function verifyFleetIdentity(root, metadata) {
  const appRoot = join(root, APP_ROOT);
  let app;
  try { app = JSON.parse((await readRegular(join(appRoot, 'package.json'), 65536)).bytes); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (app?.momoFleetSource === undefined && app?.momoFleetBuild === undefined && metadata.fleetRecipeSha256 === undefined && metadata.fleet === undefined) return;
  assert.ok(metadata.fleet !== undefined && hexadecimal(metadata.fleetRecipeSha256), 'Missing Fleet release identity');
  assert.ok(app?.name === 'momobot' && app.version === metadata.version, 'Fleet application version mismatch');
  assert.deepEqual(metadata.fleet, fleetBundleIdentity(app.momoFleetSource, metadata, metadata.fleetRecipeSha256), 'Fleet bundle identity mismatch');
  assert.ok(app.momoFleetBuild, 'Missing Fleet build provenance');
  const { bytes: runtimeLock } = await readRegular(join(appRoot, FLEET_RUNTIME_LOCK), MAX_LOCK_BYTES);
  const proof = fleetBuildProvenance(app, runtimeLock);
  const { bytes: shippedLock } = await readRegular(join(root, 'payload', 'package-lock.json'), MAX_LOCK_BYTES);
  assert.equal(sha256(shippedLock), metadata.lockSha256, 'Fleet shipped npm lock digest mismatch');
  const actual = JSON.parse(shippedLock);
  const archiveIntegrity = actual?.packages?.['node_modules/momobot']?.integrity;
  assert.ok(integrity(archiveIntegrity), 'Invalid Fleet shipped npm lock contents');
  assert.deepEqual(actual, lockFleetApplication(JSON.parse(runtimeLock), app, archiveIntegrity), 'Fleet shipped npm lock contents mismatch');
  return fleetNativeAsset(appRoot, proof);
}
export async function makeManifest(root, metadata) {
  validateMetadata(metadata);
  root = resolve(root);
  const contents = await inventory(root, new Set(['manifest.json']));
  await verifyFleetIdentity(root, metadata);
  return { schemaVersion: 1, metadata, ...contents };
}
export async function verifyBundle(root) {
  root = resolve(root);
  const raw = (await readRegular(join(root, 'manifest.json'), 8 * 1024 ** 2)).bytes;
  const manifest = JSON.parse(raw);
  assert.ok(manifest.schemaVersion === 1 && Array.isArray(manifest.files) && Array.isArray(manifest.directories), 'Invalid manifest');
  validateMetadata(manifest.metadata);
  const names = new Set();
  for (const entry of [...manifest.directories, ...manifest.files]) {
    relativePath(entry.path); assert.ok(!names.has(entry.path) && !['manifest.json', '.installed.json', '.installing'].includes(entry.path), 'Duplicate or reserved manifest path'); names.add(entry.path);
  }
  for (const entry of manifest.files) assert.ok(hexadecimal(entry.sha256) && Number.isSafeInteger(entry.bytes) && entry.bytes >= 0 && entry.bytes <= 512 * 1024 ** 2, 'Invalid manifest file');
  const ignored = new Set(['manifest.json']);
  try {
    const installed = JSON.parse((await readRegular(join(root, '.installed.json'), 8192)).bytes);
    assert.ok(installed.schemaVersion === 1 && installed.complete === true && installed.destination === root && installed.manifestSha256 === sha256(raw), 'Invalid installation receipt');
    ignored.add('.installed.json');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const observed = await inventory(root, ignored);
  assert.deepEqual(observed.directories, manifest.directories, 'Directory manifest mismatch');
  assert.deepEqual(observed.files, manifest.files, 'File manifest mismatch');
  const fleetNative = await verifyFleetIdentity(root, manifest.metadata);
  return { manifest, manifestBytes: raw, manifestSha256: sha256(raw), fleetNative };
}
