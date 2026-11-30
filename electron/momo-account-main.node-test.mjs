import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import path from "node:path";
import { createManagedDesktopRelay, createManagedDesktopStore, managedPortalOrigin } from "./managed-desktop.mjs";
import localOrigin from "./local-origin.cjs";
import environments from "./environments.cjs";

test("personal model acknowledgements cannot be swallowed by the organization relay", async () => {
  const sent = [], proc = { postMessage: value => sent.push(value) };
  const company = createManagedDesktopRelay();
  const personal = createManagedDesktopRelay({ messageType: "momobot:personal-models", resultType: "momobot:personal-models-result" });
  const waiting = personal.send(proc, { models: ["fixture-model"] });
  assert.equal(sent[0].type, "momobot:personal-models");
  const reply = { type: "momobot:personal-models-result", requestId: sent[0].requestId, ok: true };
  assert.equal(company.receive(proc, reply), false);
  assert.equal(personal.receive({}, reply), true);
  assert.equal(personal.receive(proc, reply), true);
  await waiting;
});

function preload({ enabled = true, remote = false } = {}) {
  const origin = "http://127.0.0.1:48993", calls = [], listeners = new Map(); let bridge;
  vm.runInNewContext(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), {
    process: { platform: "fixture", argv: [`--omb-local-origin=${origin}`, ...(enabled ? ["--momo-platform-account=1"] : [])] },
    location: { origin: remote ? "https://remote.example.test" : origin }, TextEncoder, localStorage: { getItem: () => null },
    require: () => ({ webUtils: {}, contextBridge: { exposeInMainWorld: (_key, value) => { bridge = value; } },
      ipcRenderer: { on: (key, fn) => listeners.set(key, fn), removeListener: (key, fn) => { if (listeners.get(key) === fn) listeners.delete(key); },
        send() {}, invoke: (...args) => { calls.push(structuredClone(args)); return Promise.resolve(); } } }),
  });
  return { bridge, calls, listeners };
}

test("personal account credentials stay in main and its bridge is absent on remote and unconfigured pages", async () => {
  const f = preload();
  assert.ok(f.bridge.momoAccount, "the configured local page receives the personal account controls");
  for (const method of ["state", "cancel", "refresh", "signOut"]) await f.bridge.momoAccount[method]({ token: "forged", origin: "https://other.example" });
  await f.bridge.momoAccount.sendCode("person@example.test", "forged");
  await f.bridge.momoAccount.verify("48201937", "forged");
  await f.bridge.momoAccount.signIn("person@example.test", "fixture-password", "forged");
  await f.bridge.momoAccount.sendPasswordCode("person@example.test", "register", "forged");
  await f.bridge.momoAccount.sendPasswordCode("person@example.test", "forged");
  await f.bridge.momoAccount.register({ username: "Fixture_24", email: "person@example.test", password: "fixture-password", code: "48201937", token: "forged" });
  await f.bridge.momoAccount.resetPassword({ username: "ignored", email: "person@example.test", password: "fixture-password", code: "48201937", token: "forged" });
  await f.bridge.momoAccount.renameUsername("New_Name", "fixture-password", { accountId: "forged", token: "forged" });
  assert.deepEqual(f.calls, [["momo-account:state"], ["momo-account:cancel"], ["momo-account:refresh"], ["momo-account:signOut"],
    ["momo-account:sendCode", "person@example.test"], ["momo-account:verify", "48201937"],
    ["momo-account:signIn", "person@example.test", "fixture-password"], ["momo-account:sendPasswordCode", "person@example.test", "register"],
    ["momo-account:sendPasswordCode", "person@example.test", ""],
    ["momo-account:register", { username: "Fixture_24", email: "person@example.test", password: "fixture-password", code: "48201937" }],
    ["momo-account:resetPassword", { email: "person@example.test", password: "fixture-password", code: "48201937" }],
    ["momo-account:renameUsername", { username: "New_Name", currentPassword: "fixture-password" }]]);
  assert.equal(f.bridge.momoAccount.connection, undefined);
  assert.equal(preload({ enabled: false }).bridge.momoAccount, undefined);
  assert.equal(preload({ remote: true }).bridge.momoAccount, undefined);
  let state; const off = f.bridge.momoAccount.onState(next => { state = next; });
  f.listeners.get("momo-account:state-changed")({}, { status: "signed-out", models: [], modelsReady: false });
  assert.equal(state.status, "signed-out"); off();
  assert.equal(f.listeners.has("momo-account:state-changed"), false);
});

test("personal account IPC uses the exact local main frame and accepts only email or code text", async () => {
  const module = await import("./momo-account-main.mjs").catch(() => null);
  assert.ok(module?.installMomoAccountIpc, "personal account IPC must be installed independently of Cloud and organization");
  const origin = "http://127.0.0.1:48993", handlers = new Map(), calls = [];
  const frame = { url: `${origin}/` }, contents = { mainFrame: frame }, state = { status: "signed-out", models: [], modelsReady: false };
  localOrigin.setLocalOrigin(origin);
  const guard = (channel, handler) => localOrigin.localOnly(channel, (event, ...args) => {
    if (!environments.workspaceSenderAllowed(event, contents, { environments: [], activeId: "local" }, origin)) throw new Error("main window only");
    return handler(event, ...args);
  });
  module.installMomoAccountIpc({ ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }, guard,
    client: () => Object.fromEntries(["state", "sendCode", "verify", "signIn", "sendPasswordCode", "register", "resetPassword", "renameUsername", "cancel", "refresh", "signOut"].map(method =>
      [method, (...args) => { calls.push([method, ...args]); return state; }])) });
  const own = { sender: contents, senderFrame: frame };
  assert.deepEqual(await handlers.get("momo-account:state")(own, { token: "forged" }), state);
  await handlers.get("momo-account:sendCode")(own, { email: "forged" });
  await handlers.get("momo-account:verify")(own, "48201937", "ignored");
  await handlers.get("momo-account:signIn")(own, "person@example.test", "fixture-password", "forged");
  await handlers.get("momo-account:sendPasswordCode")(own, "person@example.test", "reset");
  await handlers.get("momo-account:sendPasswordCode")(own, "person@example.test", "forged");
  await handlers.get("momo-account:register")(own, { username: "Fixture_24", email: "person@example.test", password: "fixture-password", code: "48201937", token: "forged" });
  await handlers.get("momo-account:resetPassword")(own, { email: {}, password: {}, code: {} });
  await handlers.get("momo-account:renameUsername")(own, { username: "New_Name", currentPassword: "fixture-password", accountId: "forged" });
  assert.deepEqual(calls, [["state"], ["sendCode", ""], ["verify", "48201937"], ["signIn", "person@example.test", "fixture-password"],
    ["sendPasswordCode", "person@example.test", "reset"], ["sendPasswordCode", "person@example.test", ""],
    ["register", { username: "Fixture_24", email: "person@example.test", password: "fixture-password", code: "48201937" }], ["resetPassword", { email: "", password: "", code: "" }],
    ["renameUsername", "New_Name", "fixture-password"]]);
  for (const event of [{ sender: contents, senderFrame: { url: `${origin}/subframe` } }, { sender: {}, senderFrame: frame },
    { sender: contents, senderFrame: { url: "https://remote.example.test" } }, { sender: contents }]) {
    for (const method of ["state", "sendCode", "verify", "signIn", "sendPasswordCode", "register", "resetPassword", "renameUsername", "cancel", "refresh", "signOut"]) assert.throws(() => handlers.get(`momo-account:${method}`)(event), /only/);
  }
});

test("personal account target requires two trusted HTTPS or loopback origins and a local installed app", async () => {
  const module = await import("./momo-account-main.mjs").catch(() => null);
  assert.ok(module?.momoAccountTarget, "personal account configuration has one eligibility boundary");
  const env = { MOMO_ACCOUNT_ORIGIN: "https://account.example.test", MOMO_MODEL_ORIGIN: "https://models.example.test" };
  assert.deepEqual(module.momoAccountTarget({ env, packaged: true, remote: false }), { origin: env.MOMO_ACCOUNT_ORIGIN, relayOrigin: env.MOMO_MODEL_ORIGIN });
  assert.equal(module.momoAccountTarget({ env, packaged: false, remote: false }), null);
  assert.equal(module.momoAccountTarget({ env, packaged: true, remote: true }), null);
  for (const bad of [undefined, "", "http://example.test", "https://user@example.test", "https://account.example.test/path", "https://account.example.test?forged=1"]) {
    assert.equal(module.momoAccountTarget({ env: { ...env, MOMO_ACCOUNT_ORIGIN: bad }, packaged: true, remote: false }), null);
    assert.equal(module.momoAccountTarget({ env: { ...env, MOMO_MODEL_ORIGIN: bad }, packaged: true, remote: false }), null);
  }
  assert.deepEqual(module.momoAccountTarget({ env: { MOMO_ACCOUNT_ORIGIN: "http://127.0.0.1:4010", MOMO_MODEL_ORIGIN: "http://127.0.0.1:4020" }, packaged: true, remote: false }),
    { origin: "http://127.0.0.1:4010", relayOrigin: "http://127.0.0.1:4020" });
});

test("a runtime replacement removes model readiness until its own acknowledgement arrives", async () => {
  const source = readFileSync(new URL("./momo-account-main.mjs", import.meta.url), "utf8").replace(/^import .*;\n/gm, "").replaceAll("export function ", "function ");
  const sent = [], events = [];
  const first = { postMessage: value => sent.push({ proc: first, value }) }, second = { postMessage: value => sent.push({ proc: second, value }) };
  let proc = first;
  const connected = { status: "signed-in", email: "person@example.test", models: ["fixture-model"], modelsReady: true };
  const context = vm.createContext({ path, createManagedDesktopRelay, createManagedDesktopStore, managedPortalOrigin, Promise, Error,
    createMomoAccountClient: options => ({ state: () => connected, start: async () => connected, close: async () => connected,
      async refresh() { await options.applyConnection({ models: ["fixture-model"] }); options.onState(connected); return connected; } }) });
  vm.runInContext(source, context);
  const controller = context.createMomoAccountMain({ env: { MOMO_ACCOUNT_ORIGIN: "https://account.example.test", MOMO_MODEL_ORIGIN: "https://models.example.test" },
    packaged: true, remote: () => false, userData: "/unused-fixture", encryption: {}, server: () => proc, deviceName: "Fixture", onState: value => events.push(value) });
  const client = controller.client();
  assert.equal(client.state().modelsReady, false);
  const refreshing = client.refresh();
  assert.equal(sent[0].value.type, "momobot:personal-models");
  controller.receive(first, { type: "momobot:personal-models-result", requestId: sent[0].value.requestId, ok: true });
  assert.equal((await refreshing).modelsReady, true);
  proc = null; controller.runtimeUnavailable();
  assert.equal(client.state().modelsReady, false); assert.equal(events.at(-1).modelsReady, false);
  proc = second; controller.runtimeReady();
  assert.equal(client.state().modelsReady, false);
  const message = sent.at(-1).value;
  controller.receive(first, { type: "momobot:personal-models-result", requestId: message.requestId, ok: true });
  assert.equal(client.state().modelsReady, false);
  controller.receive(second, { type: "momobot:personal-models-result", requestId: message.requestId, ok: true });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(client.state().modelsReady, true);
  assert.equal(events.at(-1).modelsReady, true);
  await controller.close();
});
