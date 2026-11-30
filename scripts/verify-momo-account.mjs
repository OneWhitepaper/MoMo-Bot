import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { acquireDataDirLease } from "../electron/data-dir-lease.mjs";
import { pollServerIdentity } from "../electron/server-boot-probe.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const flag = "--momo-account-ui-fixture", marker = "MOMO_ACCOUNT_UI_CONTROL ";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await read(); if (value) return value; await sleep(40); }
  throw new Error(`MoMo account fixture timed out: ${label}`);
}
function fixtureOrigin(value) {
  const url = new URL(value);
  assert.equal(url.origin, value); assert.equal(url.protocol, "http:"); assert.equal(url.hostname, "127.0.0.1");
  assert.ok(url.port && !["8799", "18899", "18799", "18802", "18803", "13001"].includes(url.port));
  return value;
}
async function freePort() {
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve)); return port;
}
const redact = text => String(text).replace(/\b(?:sk-|omd_|omg_|omb_install_|momo_runtime_)[A-Za-z0-9_.-]{16,}/g, "[REDACTED]");
const inputFiles = ["scripts/verify-momo-account.mjs", "electron/preload.cjs", "electron/momo-account-main.mjs", "electron/momo-account.mjs", "server/personal-desktop-models.ts", "server/host/personal-desktop-models.ts", "src/components/MomoAccountSettings.tsx", "src/components/MomoAuthGate.tsx", "src/App.tsx"];
const inputHashes = () => Object.fromEntries(inputFiles.map(file => [file, createHash("sha256").update(readFileSync(join(root, file))).digest("hex")]));

export async function runMomoAccountUi({ platformOrigin, relayOrigin, takeOtp, fundWallet, email = "desktop-electron@example.test", username = "desktop_fixture", model = "gpt-4o",
  expectedReply = "synthetic response", evidenceDirectory, electronBinary = createRequire(import.meta.url)("electron"), runtimeDirectory = join(root, "dist-server"), interactive = false, timeoutMs = interactive ? 7_200_000 : 120_000 }) {
  fixtureOrigin(platformOrigin); fixtureOrigin(relayOrigin);
  assert.equal(typeof takeOtp, "function"); assert.equal(typeof fundWallet, "function");
  assert.match(email, /^[A-Za-z0-9_.+-]+@example\.test$/); assert.match(username, /^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/); assert.ok(isAbsolute(electronBinary) && isAbsolute(runtimeDirectory));
  assert.ok(existsSync(join(runtimeDirectory, "desktop-entry.mjs")), "Build the candidate server before this isolated Electron fixture.");
  const output = mkdtempSync(join(evidenceDirectory ?? (process.platform === "darwin" ? "/tmp" : tmpdir()), "momo-account-ui-"));
  const home = process.platform === "darwin" ? mkdtempSync("/tmp/momo-account-home-") : join(output, "home");
  const profile = join(home, "profile"), privateDirectory = join(output, "private");
  for (const directory of [home, profile, privateDirectory]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  cpSync(runtimeDirectory, join(privateDirectory, "runtime"), { recursive: true });
  const hashes = inputHashes();
  writeFileSync(join(output, "harness-source.mjs"), readFileSync(fileURLToPath(import.meta.url)), { mode: 0o600 });
  writeFileSync(join(output, "attempt-inputs.json"), JSON.stringify(hashes, null, 2), { mode: 0o600 });
  const { createServer: createVite } = await import("vite"), { default: react } = await import("@vitejs/plugin-react"), { default: tailwindcss } = await import("@tailwindcss/vite");
  const ui = await createVite({ configFile: false, root, resolve: { alias: { "@": join(root, "src") } }, define: { __APP_VERSION__: JSON.stringify("fixture") },
    server: { host: "127.0.0.1", port: 0 }, plugins: [react(), tailwindcss(), {
      name: "momo-account-fixture",
      resolveId(id) { if (id === "virtual:momo-account-fixture") return `\0${id}`; },
      load(id) { if (id === "\0virtual:momo-account-fixture") return `import React from 'react'; import {createRoot} from 'react-dom/client'; import {MomoAccountSettings} from '/src/components/MomoAccountSettings.tsx'; import {MomoAuthGate} from '/src/components/MomoAuthGate.tsx'; import {setLocale,loadLocale} from '/src/lib/i18n.ts'; import '/src/styles.css'; ${interactive ? "await loadLocale('zh'); setLocale('zh');" : "setLocale('en');"} createRoot(document.getElementById('root')).render(React.createElement('main',{className:'mx-auto max-w-xl p-4'},${interactive ? `React.createElement('p',{className:'mb-4 text-[13px] leading-relaxed text-ink-secondary'},${JSON.stringify(`测试邮箱：${email}。点击创建账号并设置测试密码，发送验证码后验证码会在系统提示框显示，请手动输入。登录后自动加入合成测试额度，模型使用假上游；关闭窗口即结束本次隔离演示。`)}),` : ""}React.createElement(MomoAuthGate,null,React.createElement('main',{'data-momo-main':true},React.createElement(MomoAccountSettings)))));`; },
      configureServer(server) { server.middlewares.use((req, res, next) => {
        if (req.url !== "/__momo.html") return next();
        void server.transformIndexHtml(req.url, '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Isolated MoMo account</title></head><body class="bg-app"><div id="root"></div><script type="module" src="/@id/virtual:momo-account-fixture"></script></body></html>')
          .then(html => { res.setHeader("content-type", "text/html"); res.end(html); }).catch(next);
      }); },
    }] });
  let child, timer, escalation, childStopped = false, controls = Promise.resolve();
  const logFile = join(output, "electron.log");
  const stop = () => { if (!childStopped) { child?.kill("SIGTERM"); escalation ??= setTimeout(() => child?.kill("SIGKILL"), interactive ? 30_000 : 8000); } };
  try {
    await ui.listen();
    const preview = `${ui.resolvedUrls.local[0]}__momo.html`;
    const configFile = join(privateDirectory, "fixture.json");
    writeFileSync(configFile, JSON.stringify({ platformOrigin, relayOrigin, email, username, model, expectedReply, preview, output, home, profile, privateDirectory, interactive, password: randomBytes(24).toString("base64url") }), { mode: 0o600 });
    child = spawn(electronBinary, [fileURLToPath(import.meta.url), flag, configFile], { cwd: home,
      env: { PATH: dirname(process.execPath), HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
        XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home, APPDATA: home, LOCALAPPDATA: home, DISPLAY: process.env.DISPLAY, SystemRoot: process.env.SystemRoot },
      stdio: ["ignore", "pipe", "pipe"] });
    writeFileSync(join(output, "resources.json"), JSON.stringify({ launcherPid: process.pid, electronPid: child.pid, home, privateDirectory, previewOrigin: new URL(preview).origin, ...(interactive ? { mode: "interactive" } : {}) }), { mode: 0o600 });
    if (interactive) process.stdout.write(`MoMo interactive demo resources: ${output}\n`);
    let tail = "";
    child.stdout.on("data", data => {
      const text = String(data); appendFileSync(logFile, redact(text)); tail += text;
      for (;;) {
        const end = tail.indexOf("\n"); if (end < 0) break;
        const line = tail.slice(0, end); tail = tail.slice(end + 1);
        if (interactive && line.startsWith("MOMO_ACCOUNT_UI_READY ")) process.stdout.write(`${line}\n`);
        if (!line.startsWith(marker)) continue;
        controls = controls.then(async () => {
          const request = JSON.parse(line.slice(marker.length));
          assert.match(request.id, uuid);
          const delivery = join(privateDirectory, `control-${request.id}.json`);
          try {
            if (request.action === "otp") {
              assert.equal(request.email, email);
              const otp = await takeOtp(email); assert.match(otp, /^\d{8}$/);
              writeFileSync(delivery, JSON.stringify({ otp }), { mode: 0o600, flag: "wx" });
            } else {
              assert.equal(request.action, "fund"); assert.match(request.accountId, uuid);
              await fundWallet(request.accountId); writeFileSync(delivery, '{"funded":true}', { mode: 0o600, flag: "wx" });
            }
          } catch { writeFileSync(delivery, '{"failed":true}', { mode: 0o600, flag: "wx" }); }
        }).catch(error => { appendFileSync(logFile, `${redact(error.message)}\n`); stop(); });
      }
    });
    child.stderr.on("data", data => appendFileSync(logFile, redact(data)));
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
    timer = setTimeout(stop, timeoutMs);
    const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    childStopped = true; await controls;
    assert.equal(code, 0, `MoMo Electron fixture failed; inspect ${logFile}`);
    const receipt = JSON.parse(readFileSync(join(output, "receipt.json"), "utf8"));
    if (interactive) { assert.equal(receipt.mode, "interactive"); assert.equal(receipt.outcome, "closed"); assert.equal("passed" in receipt, false); }
    else assert.equal(receipt.passed, true);
    assert.deepEqual(inputHashes(), hashes, "Fixture inputs changed during this attempt; use one candidate.");
    writeFileSync(join(output, "input-binding.json"), JSON.stringify({ source: hashes, runtimeEntry: createHash("sha256").update(readFileSync(join(privateDirectory, "runtime/desktop-entry.mjs"))).digest("hex"), runtimeBundle: createHash("sha256").update(readFileSync(join(privateDirectory, "runtime/index.js"))).digest("hex") }, null, 2), { mode: 0o600 });
    return { ...receipt, evidenceDirectory: output };
  } finally {
    clearTimeout(timer); clearTimeout(escalation); process.off("SIGINT", stop); process.off("SIGTERM", stop);
    await ui.close();
    const childCleanup = existsSync(join(output, "electron-cleanup.json")) ? JSON.parse(readFileSync(join(output, "electron-cleanup.json"), "utf8")) : null;
    let runtimePidGone = childCleanup?.utilityPid === null;
    if (Number.isSafeInteger(childCleanup?.utilityPid)) {
      try { process.kill(childCleanup.utilityPid, 0); runtimePidGone = false; } catch (error) { runtimePidGone = error.code === "ESRCH"; }
    }
    const cleanupConfirmed = !child || (childStopped && childCleanup?.runtimeStopped === true && runtimePidGone);
    if (cleanupConfirmed) {
      rmSync(home, { recursive: true, force: true }); rmSync(privateDirectory, { recursive: true, force: true });
    } else if (!childStopped) stop();
    writeFileSync(join(output, "cleanup.json"), JSON.stringify({ childStopped, runtimePidGone, cleanupConfirmed,
      privateHomeRemoved: !existsSync(home), privateRuntimeRemoved: !existsSync(privateDirectory) }), { mode: 0o600 });
    assert.equal(cleanupConfirmed, true, `Owned Electron/runtime cleanup was not confirmed; retained private fixture resources at ${output}`);
  }
}

if (process.versions.electron && process.argv.includes(flag)) {
  const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf(flag) + 1], "utf8"));
  const { app, BrowserWindow, dialog, ipcMain, session, utilityProcess } = await import("electron");
  const { createMomoAccountMain, installMomoAccountIpc } = await import("../electron/momo-account-main.mjs");
  const local = createRequire(import.meta.url)("../electron/local-origin.cjs");
  const { desktopCapabilities } = createRequire(import.meta.url)("../electron/capabilities.cjs");
  const { DESKTOP_MUTATION_HEADER } = createRequire(import.meta.url)("../electron/desktop-server-auth.cjs");
  const previewOrigin = new URL(config.preview).origin;
  app.setPath("home", config.home); app.setPath("userData", config.profile); app.setPath("sessionData", config.profile);
  app.commandLine.appendSwitch("disable-background-networking"); local.setLocalOrigin(previewOrigin);
  let win, runtime, utilityPid = null, lease, account, runtimeExit, runtimeStopped = false, exiting = false;
  let interactiveActions = Promise.resolve(); const fundedAccounts = new Set();
  const safeRecord = (name, value) => writeFileSync(join(config.output, name), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  const requestParent = async (action, input) => {
    const id = randomUUID(), file = join(config.privateDirectory, `control-${id}.json`);
    console.log(marker + JSON.stringify({ id, action, ...input }));
    await until(() => existsSync(file), `parent ${action}`);
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    const result = JSON.parse(readFileSync(file, "utf8")); rmSync(file);
    assert.notEqual(result.failed, true, `Owned platform fixture could not complete ${action}`); return result;
  };
  const shutdown = async code => {
    if (exiting) return; exiting = true;
    try {
      if (config.interactive && account) await account.client().signOut();
      await account?.close(); win?.destroy();
      if (runtime && !runtimeStopped) {
        runtime.kill();
        if (!await Promise.race([runtimeExit.then(() => true), sleep(7000).then(() => false)])) {
          process.kill(runtime.pid, "SIGKILL");
          assert.equal(await Promise.race([runtimeExit.then(() => true), sleep(3000).then(() => false)]), true);
        }
      }
      lease?.release(); safeRecord("electron-cleanup.json", { runtimeStopped: !runtime || runtimeStopped, utilityPid, leaseReleased: true });
      if (config.interactive && code === 0) safeRecord("receipt.json", { mode: "interactive", outcome: "closed", email: config.email, credentialStorage: "synthetic-aes-256-gcm in isolated profile; OS safeStorage is unaccepted" });
      app.exit(code);
    } catch { app.exit(1); }
  };
  process.once("SIGTERM", () => { void shutdown(config.interactive ? 0 : 1); }); process.once("SIGINT", () => { void shutdown(config.interactive ? 0 : 1); });
  void app.whenReady().then(async () => {
    const dataDirectory = join(config.home, "data"), staticDirectory = join(config.home, "static");
    for (const directory of [dataDirectory, staticDirectory]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(staticDirectory, "index.html"), "<!doctype html><title>Isolated MoMo runtime</title>", { mode: 0o600 });
    writeFileSync(join(dataDirectory, "config.json"), JSON.stringify({ instances: { fixture_disabled: { driver: "openai-compat", enabled: false,
      config: { url: `${config.relayOrigin}/v1`, apiKeyEnv: "MOMO_FIXTURE_UNUSED_KEY", managedModels: [config.model], model: config.model } } } }), { mode: 0o600 });
    const port = await freePort(); let webhookPort; do { webhookPort = await freePort(); } while (webhookPort === port);
    const runtimeOrigin = `http://127.0.0.1:${port}`, mutationToken = randomBytes(32).toString("base64url");
    lease = acquireDataDirLease(dataDirectory);
    const encryptionKey = randomBytes(32);
    const encryption = {
      available: async () => true,
      encrypt: async value => { const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", encryptionKey, nonce); return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]); },
      decrypt: async value => { const cipher = createDecipheriv("aes-256-gcm", encryptionKey, value.subarray(0, 12)); cipher.setAuthTag(value.subarray(-16)); return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()]).toString("utf8"); },
    };
    account = createMomoAccountMain({ env: { MOMO_ACCOUNT_ORIGIN: config.platformOrigin, MOMO_MODEL_ORIGIN: config.relayOrigin }, packaged: true, remote: () => false,
      userData: config.profile, encryption, server: () => runtime, deviceName: "Isolated MoMo acceptance desktop",
      onState: state => {
        if (win && !win.isDestroyed() && win.webContents.getURL().startsWith(`${previewOrigin}/`)) win.webContents.send("momo-account:state-changed", state);
        if (!config.interactive || exiting) return;
        safeRecord("interactive-state.json", { mode: "interactive", status: state.status, email: state.email, modelsReady: state.modelsReady, models: state.models, wallet: state.wallet, problem: state.problem });
        if (state.status !== "signed-in" || state.email !== config.email || state.wallet?.status !== "ready" || state.wallet.quota?.remaining !== "0" || fundedAccounts.has(state.wallet.account.id)) return;
        const accountId = state.wallet.account.id; fundedAccounts.add(accountId);
        interactiveActions = interactiveActions.then(async () => {
          if (exiting) return;
          await requestParent("fund", { accountId });
          if (exiting) return;
          await account.client().refresh();
          if (!exiting && win && !win.isDestroyed()) await dialog.showMessageBox(win, { type: "info", title: "MoMo bot · 测试账号登录演示", message: "测试账号已登录", detail: "已向本次隔离测试钱包加入合成额度，并刷新模型状态。这不是实际充值，模型使用假上游；本演示不验证正式邮件投递或系统加密存储。", buttons: ["继续查看"] });
        }).catch(async error => { safeRecord("failure.json", { error: redact(error.message), stack: redact(error.stack) }); await shutdown(1); });
      } });
    runtime = utilityProcess.fork(join(config.privateDirectory, "runtime/desktop-entry.mjs"), [], { cwd: config.home, stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: config.home, USERPROFILE: config.home, XDG_CONFIG_HOME: config.home, XDG_CACHE_HOME: config.home, XDG_DATA_HOME: config.home,
        APPDATA: config.home, LOCALAPPDATA: config.home, TMPDIR: config.home, TEMP: config.home, TMP: config.home,
        OMB_DATA_DIR: dataDirectory, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(webhookPort), OMB_STATIC_DIR: staticDirectory, OMB_DESKTOP_PARENT: "1",
        OMB_DISABLE_MODEL_MANIFEST_FETCH: "1", OMB_DISABLE_ANNOUNCEMENTS: "1", ...lease.utilityServerLeaseEnvironment() } });
    runtimeExit = new Promise(resolve => runtime.once("exit", code => { runtimeStopped = true; account.rejectProcess(runtime); resolve(code); }));
    const acknowledgements = [];
    runtime.on("message", message => { if (message?.type === "momobot:personal-models-result") acknowledgements.push({ requestId: message.requestId, ok: message.ok }); account.receive(runtime, message); });
    runtime.once("spawn", () => { utilityPid = runtime.pid; safeRecord("runtime-resource.json", { utilityPid, runtimeOrigin, dataDirectory }); runtime.postMessage({ type: "openmausbot:desktop-mutation-token", token: mutationToken }); });
    for (const stream of [runtime.stdout, runtime.stderr]) stream?.on("data", data => appendFileSync(join(config.output, "runtime.log"), redact(data)));
    const identity = await pollServerIdentity({ port, pid: () => runtime.pid, bootTimeoutMs: 40_000, isExited: () => runtimeStopped });
    assert.equal(identity.outcome, "ready"); account.runtimeReady(); await account.start();
    const client = config.interactive ? () => ({ ...account.client(), sendPasswordCode: async (email, purpose) => {
      const controls = account.client();
      if (email.trim().toLowerCase() !== config.email) return controls.sendPasswordCode("", purpose);
      const next = await controls.sendPasswordCode(email, purpose);
      if (next.status === "email-sent" && !next.problem && !exiting) {
        const { otp } = await requestParent("otp", { email: config.email });
        if (!exiting && win && !win.isDestroyed()) await dialog.showMessageBox(win, { type: "info", title: "MoMo bot · 测试邮箱", message: `验证码：${otp}`, detail: `这是 ${config.email} 的隔离测试邮箱。请关闭提示框后，手动输入这组八位验证码。`, buttons: ["返回填写"] });
      }
      return next;
    } }) : account.client;
    installMomoAccountIpc({ ipcMain, client, guard: (channel, handler) => local.localOnly(channel, (event, ...args) => {
      assert.equal(event.sender, win.webContents); assert.equal(event.senderFrame, win.webContents.mainFrame); return handler(event, ...args);
    }) });
    ipcMain.handle("desktop:capabilities", event => {
      assert.equal(event.sender, win.webContents);
      return desktopCapabilities({ remote: false, platform: process.platform, env: {}, packaged: false });
    });
    session.defaultSession.webRequest.onBeforeRequest((details, done) => {
      const url = new URL(details.url); done({ cancel: ![previewOrigin, config.platformOrigin, config.relayOrigin, runtimeOrigin].includes(url.origin) && !["data:", "devtools:", "about:", "ws:"].includes(url.protocol) });
    });
    win = new BrowserWindow({ width: 740, height: 780, show: false, title: config.interactive ? "MoMo bot · 测试账号登录演示" : "Isolated MoMo account", webPreferences: { preload: join(root, "electron/preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true,
      additionalArguments: [`--omb-local-origin=${previewOrigin}`, "--momo-platform-account=1"] } });
    if (config.interactive) {
      win.on("page-title-updated", event => { event.preventDefault(); });
      win.on("close", event => { event.preventDefault(); void shutdown(0); });
      app.on("before-quit", event => { event.preventDefault(); void shutdown(0); });
    }
    const evaluate = source => win.webContents.executeJavaScript(source, true);
    const state = () => evaluate("window.ogb.momoAccount.state()");
    const click = async text => until(() => evaluate(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)});if(!b||b.disabled)return false;b.click();return true})()`), `UI button ${text}`);
    const waitText = text => until(() => evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`), `UI text ${text}`);
    const input = (selector, value) => evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing fixture input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await win.loadURL(config.preview); await waitText(config.interactive ? "登录 MoMo 账号" : "Sign in to MoMo");
    assert.equal((await state()).status, "signed-out");
    if (config.interactive) {
      await input('input[type="email"]', config.email);
      win.show(); win.focus();
      const ready = { mode: "interactive", outcome: "ready", title: win.getTitle(), email: config.email, runtimeOrigin, utilityPid: runtime.pid, signedOut: (await state()).status === "signed-out", evidenceDirectory: config.output };
      safeRecord("interactive-ready.json", ready);
      writeFileSync(join(config.output, "login-ready.png"), (await win.webContents.capturePage()).toPNG());
      console.log("MOMO_ACCOUNT_UI_READY " + JSON.stringify(ready));
      return;
    }
    assert.equal(await evaluate("!!document.querySelector('[data-momo-main]')"), false);
    await evaluate("document.documentElement.dataset.skin='daylight'");
    writeFileSync(join(config.output, "login.png"), (await win.webContents.capturePage()).toPNG());
    win.setSize(390, 760); await evaluate("document.documentElement.dataset.skin='midnight'");
    await until(() => evaluate("document.documentElement.scrollWidth<=innerWidth"), "narrow login layout fits");
    writeFileSync(join(config.output, "login-dark-narrow.png"), (await win.webContents.capturePage()).toPNG());
    win.setSize(740, 780); await evaluate("document.documentElement.dataset.skin='daylight'");
    await click("Create account"); await waitText("Create your MoMo account");
    await input('input[name="username"]', config.username);
    await input('input[name="email"]', config.email);
    writeFileSync(join(config.output, "registration.png"), (await win.webContents.capturePage()).toPNG());
    await input('input[name="password"]', config.password);
    await input('input[name="confirmation"]', config.password);
    await click("Send code");
    await until(async () => (await state()).status === "email-sent", "real platform email code accepted");
    const { otp } = await requestParent("otp", { email: config.email });
    await input('input[autocomplete="one-time-code"]', otp); await click("Create account");
    const zero = await until(async () => { const current = await state(); return current.status === "signed-in" && current.wallet?.status === "ready" && current; }, "zero-wallet account signed in");
    assert.equal(zero.modelsReady, false); assert.equal(zero.wallet?.status, "ready"); assert.equal(BigInt(zero.wallet.quota.remaining), 0n);
    assert.equal(zero.problem, "insufficient-quota");
    assert.equal(zero.user.name, config.username);
    await waitText("Insufficient quota");
    assert.equal(await evaluate("!!document.querySelector('[data-momo-main]')"), true);
    assert.equal(await evaluate("!!document.querySelector('[data-momo-auth-page]')"), false);
    safeRecord("zero-wallet.json", zero);
    const repairedUsername = "desktop_repaired";
    await click("Change username");
    await input('input[name="username"]', repairedUsername);
    writeFileSync(join(config.output, "username-editor.png"), (await win.webContents.capturePage()).toPNG());
    win.setSize(390, 760); await evaluate("document.documentElement.dataset.skin='midnight'");
    await until(() => evaluate("document.documentElement.scrollWidth<=innerWidth"), "narrow username editor fits");
    await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    writeFileSync(join(config.output, "username-editor-dark-narrow.png"), (await win.webContents.capturePage()).toPNG());
    win.setSize(740, 780); await evaluate("document.documentElement.dataset.skin='daylight'");
    await input('input[name="currentPassword"]', config.password); await click("Save username");
    const renamed = await until(async () => { const current = await state(); return current.user?.name === repairedUsername && current; }, "username synchronized from native identity");
    await waitText("Username updated across MoMo and New API.");
    assert.equal(renamed.user.id, zero.user.id); assert.equal(renamed.wallet.account.id, zero.wallet.account.id);
    assert.deepEqual(renamed.wallet.quota, zero.wallet.quota);
    assert.equal(await evaluate("!!document.querySelector('input[name=currentPassword]')"), false);
    assert.equal(readFileSync(join(config.profile, "momo-account.bin")).includes(Buffer.from(config.password)), false);
    await requestParent("fund", { accountId: zero.wallet.account.id }); await click("Refresh");
    const connected = await until(async () => { const current = await state(); return current.modelsReady && current; }, "personal capability acknowledged by real runtime");
    assert.equal(connected.user.email, config.email); assert.ok(connected.models.includes(config.model));
    assert.ok(acknowledgements.some(answer => answer.ok)); await waitText("Models ready");
    writeFileSync(join(config.output, "connected.png"), (await win.webContents.capturePage()).toPNG());
    const fetcher = async (route, options = {}) => {
      const response = await fetch(`${runtimeOrigin}${route}`, { ...options, headers: { "content-type": "application/json", origin: runtimeOrigin, [DESKTOP_MUTATION_HEADER]: mutationToken }, signal: AbortSignal.timeout(10_000) });
      assert.ok(response.ok, `Owned runtime ${route}: ${response.status}`); return response.json();
    };
    const instances = (await fetcher("/api/instances")).instances;
    const instance = instances.find(value => /^momo\.personal\.[a-f0-9]{24}\.openai-compat$/.test(value.instanceId));
    assert.ok(instance); assert.equal(instance.snapshot.state, "available"); assert.equal(instance.readOnly, true);
    const { handleToolCall } = await import(pathToFileURL(join(config.privateDirectory, "runtime/mcp-server.js")));
    const control = (name, args) => handleToolCall(name, args, fetcher);
    const { bot } = await control("create_bot", { name: "MoMo personal Electron fixture", instance_id: instance.instanceId, model: config.model });
    await control("send_bot_message", { bot_id: bot.id, task_id: bot.activeTaskId, text: "synthetic request" });
    const result = await control("wait_for_conversation", { target_type: "bot", target_id: bot.id, task_id: bot.activeTaskId, timeout_seconds: 30 });
    assert.equal(result.status, "settled"); assert.ok(result.messages.some(message => message.role === "bot" && message.text?.includes(config.expectedReply)), "Real runtime chat must retain the native fixture reply.");
    safeRecord("runtime-chat.json", { runtimeOrigin, utilityPid: runtime.pid, instanceId: instance.instanceId, result });
    const privateBytes = readFileSync(join(config.profile, "momo-account.bin"));
    assert.equal(privateBytes.includes(Buffer.from("sk-")), false);
    const storage = await evaluate("(async()=>JSON.stringify({local:{...localStorage},session:{...sessionStorage},state:await window.ogb.momoAccount.state()}))()");
    assert.equal(/(?:sk-|accountSession|accessToken|bearer)/.test(storage), false);
    const cfgText = readFileSync(join(dataDirectory, "config.json"), "utf8");
    assert.equal(cfgText.includes("MOMO_PERSONAL_API_KEY"), false); assert.equal(cfgText.includes("sk-"), false);
    win.setSize(390, 760); await until(() => evaluate("document.documentElement.scrollWidth<=innerWidth"), "narrow layout fits");
    writeFileSync(join(config.output, "connected-narrow.png"), (await win.webContents.capturePage()).toPNG());
    await click("Sign out"); await waitText("Sign in to MoMo");
    assert.equal((await state()).status, "signed-out");
    assert.equal(await evaluate("!!document.querySelector('[data-momo-main]')"), false);
    assert.equal(await evaluate("!!document.querySelector('[data-momo-auth-page]')"), true);
    await input('input[name="email"]', config.email); await input('input[name="password"]', config.password); await click("Sign in");
    await until(async () => (await state()).status === "signed-in", "password re-login"); await waitText("Models ready");
    await click("Sign out"); await waitText("Sign in to MoMo");
    await until(() => !existsSync(join(config.profile, "momo-account.bin")), "sign-out completed encrypted credential cleanup");
    assert.equal(existsSync(join(config.profile, "momo-account.bin")), false);
    assert.equal((await fetcher("/api/instances")).instances.some(value => value.instanceId === instance.instanceId), false);
    await win.loadURL(`${config.platformOrigin}/`);
    assert.equal(await evaluate("typeof window.ogb?.momoAccount"), "undefined"); assert.equal(await evaluate("typeof require"), "undefined");
    const denied = await fetch(`${runtimeOrigin}/api/bots`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"name":"Unauthorized fixture write"}' });
    assert.equal(denied.status, 403);
    safeRecord("receipt.json", { passed: true, email: config.email, username: config.username, repairedUsername, usernameRepairSynchronized: true, accountId: zero.wallet.account.id, model: config.model, instanceId: instance.instanceId, runtimeOrigin, utilityPid: runtime.pid,
      zeroWalletSignedIn: true, actualPrivateCapabilityAck: true, actualRuntimeChat: true, logoutRemovedRuntimeModel: true, logoutDeletedCredential: true, remotePageBridgeAbsent: true,
      unauthenticatedMutationStatus: denied.status, acknowledgements, credentialStorage: "synthetic-aes-256-gcm in isolated profile; OS safeStorage is unaccepted", renderer: "MomoAuthGate + MomoAccountSettings", passwordRegistration: true, passwordRelogin: true, signedOutMainAbsent: true, preload: "electron/preload.cjs", client: "createMomoAccountMain", runtime: "actual Electron utilityProcess + built desktop-entry.mjs" });
    await shutdown(0);
  }).catch(async error => {
    if (win && !win.isDestroyed()) { try { writeFileSync(join(config.output, "failure.png"), (await win.webContents.capturePage()).toPNG()); } catch {} }
    safeRecord("failure.json", { error: redact(error.message), stack: redact(error.stack) }); await shutdown(1);
  });
}
