import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectRuntimeArtifact } from './artifact-check.ts';

const rootRequire = createRequire(import.meta.url);
const builderRequire = createRequire(rootRequire.resolve('electron-builder'));
const appRequire = createRequire(builderRequire.resolve('app-builder-lib'));
const asar = appRequire('@electron/asar');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const forbiddenDirectory = /^(?:enterprise|\.git|\.superpowers|\.codex|node_modules|tests?|testing|__tests__|fixtures?|coverage)$/iu;
const forbiddenFile = /^(?:\.env(?:\..*)?|auth\.json|credentials\.json|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx|log|sqlite3?|db|dump|bak)|.*[.-](?:test|node-test|fixture)[.-].*)$/iu;
const stableFields = ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];

async function boundedFile(path, limit) {
  assert.equal(await realpath(path), path);
  const before = await lstat(path, { bigint: true });
  assert.ok(before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= BigInt(limit), 'Unsafe desktop asset');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const chunks = [];
  let length = 0;
  try {
    const opened = await handle.stat({ bigint: true });
    for (const field of stableFields) assert.equal(opened[field], before[field]);
    for await (const bytes of handle.createReadStream({ autoClose: false })) {
      length += bytes.length;
      assert.ok(length <= limit && length <= Number(before.size), 'Desktop asset exceeded size bound');
      chunks.push(bytes);
    }
    assert.equal(BigInt(length), before.size);
    const after = await lstat(path, { bigint: true });
    for (const field of stableFields) assert.equal(before[field], after[field]);
  } finally { await handle.close(); }
  const bytes = Buffer.concat(chunks);
  return { bytes, record: { bytes: length, mode: Number(before.mode & 0o777n), sha256: digest(bytes) } };
}

async function inspectUi(root) {
  assert.equal(await realpath(root), root);
  const files = [], directories = [];
  let count = 0, total = 0;
  async function visit(path, name) {
    assert.ok(++count <= 10_000 && name.length <= 2048 && !/[\p{Cc}\\]/u.test(name), 'Desktop UI inventory exceeded limits');
    const before = await lstat(path, { bigint: true });
    if (before.isDirectory()) {
      directories.push({ path: name, mode: Number(before.mode & 0o777n) });
      for (const child of (await readdir(path)).sort()) {
        assert.ok(!forbiddenDirectory.test(child) && !forbiddenFile.test(child), 'Forbidden desktop UI entry');
        await visit(join(path, child), name ? `${name}/${child}` : child);
      }
    } else {
      const file = await boundedFile(path, 128 * 1024 ** 2);
      total += file.record.bytes;
      assert.ok(total <= 512 * 1024 ** 2, 'Desktop UI exceeded byte bound');
      files.push({ path: name, ...file.record });
    }
    const after = await lstat(path, { bigint: true });
    for (const field of stableFields) assert.equal(before[field], after[field]);
  }
  await visit(root, '');
  assert.ok(files.some(file => file.path === 'index.html'), 'Missing desktop renderer entry');
  return { treeSha256: digest(JSON.stringify({ directories, files })), files, directories, bytes: total };
}

async function inspectBundle(app, resources, version) {
  const plist = await boundedFile(join(app, 'Contents', 'Info.plist'), 1024 ** 2);
  const metadata = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'],
    { input: plist.bytes, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 ** 2, env: {} }));
  assert.equal(metadata.CFBundleIdentifier, 'com.onewhitepaper.momobot');
  assert.equal(metadata.CFBundleName, 'MoMo bot'); assert.equal(metadata.CFBundleDisplayName, 'MoMo bot');
  assert.equal(metadata.CFBundleExecutable, 'MoMo bot'); assert.equal(metadata.CFBundleIconFile, 'icon.icns');
  assert.equal(metadata.CFBundleShortVersionString, version); assert.equal(metadata.CFBundleVersion, version);
  assert.deepEqual(metadata.CFBundleURLTypes?.flatMap(type => type.CFBundleURLSchemes), ['momobot']);
  const executable = await boundedFile(join(app, 'Contents', 'MacOS', 'MoMo bot'), 256 * 1024 ** 2);
  assert.ok(executable.record.mode & 0o111, 'Desktop launcher is not executable');
  assert.ok(executable.bytes.length >= 32 && executable.bytes.readUInt32LE(0) === 0xfeedfacf, 'Desktop launcher is not a thin Mach-O');
  const cpu = executable.bytes.readUInt32LE(4);
  assert.ok(cpu === 0x0100000c || cpu === 0x01000007, 'Unsupported macOS launcher architecture');
  const icon = await boundedFile(join(resources, 'icon.icns'), 16 * 1024 ** 2);
  assert.ok(icon.bytes.length >= 8 && icon.bytes.subarray(0, 4).toString() === 'icns' && icon.bytes.readUInt32BE(4) === icon.bytes.length, 'Invalid macOS icon');
  return { identifier: metadata.CFBundleIdentifier, name: metadata.CFBundleName, version,
    architecture: cpu === 0x0100000c ? 'arm64' : 'x64', scheme: 'momobot', plist: plist.record, executable: executable.record, icon: icon.record };
}

export async function inspectMacCandidate(app) {
  assert.ok(isAbsolute(app) && resolve(app) === app && app.endsWith('.app'));
  assert.equal(await realpath(app), app);
  const resources = join(app, 'Contents', 'Resources');
  assert.equal(await realpath(resources), resources);
  const archive = join(resources, 'app.asar');
  assert.equal(await realpath(archive), archive);
  const before = await lstat(archive, { bigint: true });
  assert.ok(before.isFile() && before.nlink === 1n && before.size < 512n * 1024n ** 2n);
  const entries = asar.listPackage(archive), files = [];
  assert.ok(entries.length < 10_000);
  let total = 0;
  for (const entry of entries) {
    assert.ok(entry.startsWith('/') && !/[\p{Cc}\\]/u.test(entry));
    const parts = entry.slice(1).split('/');
    assert.ok(parts.every(part => part && part !== '.' && part !== '..' && !forbiddenDirectory.test(part)), `Forbidden desktop archive entry: ${entry}`);
    const info = asar.statFile(archive, entry.slice(1), false);
    if (info.files) continue;
    assert.ok(!info.link && !info.unpacked && !forbiddenFile.test(parts.at(-1)), `Forbidden desktop archive file: ${entry}`);
    assert.ok(Number.isSafeInteger(info.size) && info.size >= 0 && info.size < 128 * 1024 ** 2);
    total += info.size;
    assert.ok(total < 512 * 1024 ** 2);
    const bytes = asar.extractFile(archive, entry.slice(1), false);
    assert.equal(bytes.length, info.size);
    files.push({ path: entry.slice(1), bytes: bytes.length, sha256: digest(bytes) });
  }
  for (const name of ['package.json', 'electron/boot.mjs', 'electron/main-compile-cache.mjs', 'electron/main.mjs', 'electron/preload.cjs', 'electron/managed-desktop.mjs', 'electron/resources/app-icon.png']) {
    assert.ok(files.some(file => file.path === name && file.bytes > 0), `Missing desktop entry: ${name}`);
  }
  const metadata = JSON.parse(asar.extractFile(archive, 'package.json', false).toString('utf8'));
  assert.equal(metadata.name, 'momobot'); assert.equal(metadata.productName, 'MoMo bot');
  assert.equal(metadata.main, 'electron/boot.mjs'); assert.equal(metadata.private, true);
  const boot = asar.extractFile(archive, metadata.main, false).toString('utf8');
  assert.match(boot, /import module from ["']node:module["']/u);
  assert.match(boot, /import \{ mainCompileCacheDir, settleCompileCache \} from ["']\.\/main-compile-cache\.mjs["']/u);
  const enableCache = /module\.enableCompileCache\(root\)/u.exec(boot);
  const loadMain = /await import\(["']\.\/main\.mjs["']\)/u.exec(boot);
  assert.ok(enableCache && loadMain && enableCache.index < loadMain.index, 'Desktop boot must enable the compile cache before loading main');
  assert.equal(typeof metadata.version, 'string');
  assert.match(metadata.version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/u);
  const archiveSha256 = digest(await readFile(archive));
  const after = await lstat(archive, { bigint: true });
  for (const field of ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs']) assert.equal(before[field], after[field]);
  const server = await inspectRuntimeArtifact({ directory: join(resources, 'server'), kind: 'server' });
  const ui = await inspectUi(join(resources, 'ui'));
  const bundle = await inspectBundle(app, resources, metadata.version);
  const licenses = {};
  for (const name of ['MoMo-bot-LICENSE.txt', 'MoMo-bot-NOTICE.txt', 'cloudflared-LICENSE.txt', 'cloudflared-README.md', 'models-dev-LICENSE.txt', 'opencode-LICENSE.txt', 'orca-LICENSE.txt', 't3-code-LICENSE.txt', '1password-sdk-LICENSE.txt', 'hpke-core-LICENSE.txt', 'hpke-common-LICENSE.txt']) {
    const path = join(resources, 'licenses', name);
    licenses[name] = (await boundedFile(path, 4 * 1024 ** 2)).record.sha256;
  }
  return { schemaVersion: 1, classification: 'local-candidate', status: 'inspected', appVersion: metadata.version,
    archiveSha256, files, licenses, bundle, ui, serverTreeSha256: server.treeSha256, serverFiles: server.files.length,
    limitations: ['Requires a frozen local build directory', 'Content inventory only; no application launch, OS credential storage or signing/notarization acceptance',
      'Vendor framework and native resource trees are outside this inspector', 'No arbitrary secret or source-license origin audit'] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [app, output] = process.argv.slice(2);
  assert.ok(app && output && isAbsolute(output) && process.argv.length === 4);
  const result = await inspectMacCandidate(app);
  const parent = await realpath(join(output, '..'));
  const canonicalApp = await realpath(app);
  assert.ok(parent !== canonicalApp && !parent.startsWith(canonicalApp + '/'), 'Report must be outside the application');
  await writeFile(join(parent, output.split('/').at(-1)), JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  process.stdout.write(`Desktop content inspected: ${result.files.length} ASAR files; ${result.serverFiles} server files\n`);
}
