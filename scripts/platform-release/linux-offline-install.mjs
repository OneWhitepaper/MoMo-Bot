import assert from 'node:assert/strict';
import { mkdir, writeFile, lstat, realpath, unlink } from 'node:fs/promises';
import { dirname, basename, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRegular, sha256, verifyBundle } from './linux-offline-core.mjs';

export async function installBundle(source, destination) {
  source = resolve(source);
  assert.ok(destination !== source && !destination.startsWith(source + '/'), 'Destination must be outside the source bundle');
  assert.ok(destination.startsWith('/') && resolve(destination) === destination && basename(destination) !== '.', 'Use a canonical absolute destination');
  const parent = dirname(destination);
  assert.equal(await realpath(parent), parent, 'Installation parent must be canonical');
  const parentStat = await lstat(parent);
  assert.ok(parentStat.isDirectory() && parentStat.uid === process.getuid() && (parentStat.mode & 0o022) === 0, 'Use a private user-owned parent directory');
  const verified = await verifyBundle(source);
  await mkdir(destination, { mode: 0o700 });
  await writeFile(join(destination, '.installing'), verified.manifestSha256 + '\n', { flag: 'wx', mode: 0o600 });
  for (const entry of verified.manifest.directories) await mkdir(join(destination, entry.path), { mode: 0o755 });
  for (const entry of verified.manifest.files) {
    const { bytes, mode } = await readRegular(join(source, entry.path));
    assert.ok(bytes.length === entry.bytes && mode === entry.mode && sha256(bytes) === entry.sha256, 'Source changed since manifest verification');
    await writeFile(join(destination, entry.path), bytes, { flag: 'wx', mode: entry.mode });
  }
  await writeFile(join(destination, 'manifest.json'), verified.manifestBytes, { flag: 'wx', mode: 0o644 });
  const receipt = { schemaVersion: 1, complete: true, destination, manifestSha256: verified.manifestSha256 };
  await unlink(join(destination, '.installing'));
  await verifyBundle(destination);
  await writeFile(join(destination, '.installed.json'), JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o644 });
  return receipt;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.ok(process.getuid() !== 0 && process.platform === 'linux' && process.arch === 'arm64', 'Installer requires an ordinary Linux arm64 user');
  assert.ok(process.argv.length === 4 && process.argv[2] === '--destination', 'Usage: runtime/node linux-offline-install.mjs --destination /absolute/new-user-directory');
  const source = dirname(fileURLToPath(import.meta.url));
  const { manifest } = await verifyBundle(source);
  assert.equal(process.version, manifest.metadata.nodeVersion, 'Run the included Node executable');
  process.stdout.write(JSON.stringify(await installBundle(source, process.argv[3])) + '\n');
}
