import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectMacCandidate } from './desktop-content-check.mjs';

const rootRequire = createRequire(import.meta.url);
const builderRequire = createRequire(rootRequire.resolve('electron-builder'));
const asar = createRequire(builderRequire.resolve('app-builder-lib'))('@electron/asar');
const notices = ['MoMo-bot-LICENSE.txt', 'MoMo-bot-NOTICE.txt', 'cloudflared-LICENSE.txt', 'cloudflared-README.md',
  'models-dev-LICENSE.txt', 'opencode-LICENSE.txt', 'orca-LICENSE.txt', 't3-code-LICENSE.txt', '1password-sdk-LICENSE.txt',
  'hpke-core-LICENSE.txt', 'hpke-common-LICENSE.txt'];

async function fixture(run, version = '0.1.187') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'momo-desktop-content-test-')));
  await chmod(root, 0o700);
  const app = join(root, 'MoMo bot.app'), resources = join(app, 'Contents', 'Resources'), source = join(root, 'source');
  const put = async (path, bytes) => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, bytes); };
  try {
    await put(join(source, 'package.json'), JSON.stringify({ name: 'momobot', productName: 'MoMo bot', private: true, version, main: 'electron/boot.mjs' }));
    for (const name of ['electron/main.mjs', 'electron/preload.cjs', 'electron/managed-desktop.mjs', 'electron/resources/app-icon.png']) await put(join(source, name), 'fixture content');
    for (const name of ['boot.mjs', 'main-compile-cache.mjs']) await put(join(source, 'electron', name), await readFile(new URL(`../../electron/${name}`, import.meta.url)));
    const pack = async () => { await rm(join(resources, 'app.asar'), { force: true }); await asar.createPackage(source, join(resources, 'app.asar')); };
    await mkdir(resources, { recursive: true }); await pack();
    for (const name of ['index.js', 'openmausbot.js']) await put(join(resources, 'server', name), 'fixture server');
    await put(join(resources, 'server', 'package.json'), '{"type":"module"}');
    await put(join(resources, 'ui', 'index.html'), '<html><title>MoMo bot</title><script src="/assets/main.js"></script></html>');
    await put(join(resources, 'ui', 'assets', 'main.js'), 'fixture renderer');
    for (const name of notices) await put(join(resources, 'licenses', name), `fixture notice ${name}`);
    const plist = { CFBundleIdentifier: 'com.onewhitepaper.momobot', CFBundleName: 'MoMo bot', CFBundleDisplayName: 'MoMo bot',
      CFBundleExecutable: 'MoMo bot', CFBundleShortVersionString: version, CFBundleVersion: version, CFBundleIconFile: 'icon.icns' };
    await put(join(app, 'Contents', 'Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict>${Object.entries(plist).map(([key, value]) => `<key>${key}</key><string>${value}</string>`).join('')}<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>momobot</string></array></dict></array></dict></plist>`);
    const executable = Buffer.alloc(32); executable.writeUInt32LE(0xfeedfacf, 0); executable.writeUInt32LE(0x0100000c, 4);
    await put(join(app, 'Contents', 'MacOS', 'MoMo bot'), executable); await chmod(join(app, 'Contents', 'MacOS', 'MoMo bot'), 0o755);
    await put(join(resources, 'icon.icns'), Buffer.from('icns\0\0\0\x08', 'binary'));
    await run({ app, resources, source, put, pack });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('desktop content binds the separate renderer and bundle launch assets', { skip: process.platform !== 'darwin' }, async () => {
  await fixture(async ({ app }) => {
    const report = await inspectMacCandidate(app);
    assert.deepEqual(report.ui.files.map(file => file.path), ['assets/main.js', 'index.html']);
    assert.equal(report.bundle.identifier, 'com.onewhitepaper.momobot');
    assert.equal(report.bundle.architecture, 'arm64');
    assert.match(report.bundle.executable.sha256, /^[a-f0-9]{64}$/u);
    assert.match(report.bundle.plist.sha256, /^[a-f0-9]{64}$/u);
    assert.match(report.bundle.icon.sha256, /^[a-f0-9]{64}$/u);
    assert.equal(Object.keys(report.licenses).length, 11);
  });
});

test('desktop content refuses a matching invalid archive and bundle version', { skip: process.platform !== 'darwin' }, async () => {
  await fixture(async ({ app }) => { await assert.rejects(inspectMacCandidate(app)); }, 'unknown');
});

for (const name of ['ui', 'ui/index.html', 'licenses/hpke-core-LICENSE.txt', 'licenses/hpke-common-LICENSE.txt', 'licenses/orca-LICENSE.txt', 'icon.icns']) {
  test(`desktop content refuses missing ${name}`, { skip: process.platform !== 'darwin' }, async () => {
    await fixture(async ({ app, resources }) => {
      await rm(join(resources, name), { recursive: true });
      await assert.rejects(inspectMacCandidate(app));
    });
  });
}

for (const name of ['boot.mjs', 'main-compile-cache.mjs']) {
  test(`desktop content refuses missing ${name}`, { skip: process.platform !== 'darwin' }, async () => {
    await fixture(async ({ app, source, pack }) => {
      await rm(join(source, 'electron', name)); await pack();
      await assert.rejects(inspectMacCandidate(app), /Missing desktop entry/u);
    });
  });
}

test('desktop content refuses a legacy direct main entry', { skip: process.platform !== 'darwin' }, async () => {
  await fixture(async ({ app, source, put, pack }) => {
    const path = join(source, 'package.json');
    const metadata = JSON.parse(await readFile(path, 'utf8'));
    await put(path, JSON.stringify({ ...metadata, main: 'electron/main.mjs' })); await pack();
    await assert.rejects(inspectMacCandidate(app));
  });
});

for (const [name, change] of [
  ['missing cache enablement', boot => boot.replace('module.enableCompileCache(root)', 'module.getCompileCacheDir()')],
  ['main loaded before cache enablement', boot => `await import("./main.mjs");\n${boot}`],
  ['missing main import', boot => boot.replace('await import("./main.mjs");', '')],
]) {
  test(`desktop content refuses ${name}`, { skip: process.platform !== 'darwin' }, async () => {
    await fixture(async ({ app, source, put, pack }) => {
      const path = join(source, 'electron', 'boot.mjs');
      await put(path, change(await readFile(path, 'utf8'))); await pack();
      await assert.rejects(inspectMacCandidate(app), /Desktop boot must enable the compile cache before loading main/u);
    });
  });
}

for (const name of ['Info.plist', 'MacOS/MoMo bot']) {
  test(`desktop content refuses missing ${name}`, { skip: process.platform !== 'darwin' }, async () => {
    await fixture(async ({ app }) => {
      await rm(join(app, 'Contents', name));
      await assert.rejects(inspectMacCandidate(app));
    });
  });
}
