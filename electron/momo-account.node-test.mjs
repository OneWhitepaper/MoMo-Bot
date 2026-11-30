import assert from "node:assert/strict";
import { test } from "node:test";
import * as module from "./momo-account.mjs";
import { PersonalDesktopModels } from "../server/personal-desktop-models.ts";

const origin = "https://account.example.test", relayOrigin = "https://models.example.test";
const user = { id: "11111111-1111-4111-8111-111111111111", email: "person@example.test", name: "Fixture person" };
const accountId = "a4dd617a-30d7-48c7-bcea-4faf0bd83d2e", keyId = "0ed2810f-d024-4c8b-81fd-cc28300e16db";
const bearer = "signed-fixture-account.credential", apiKey = "sk-fixture-personal-model-secret";
const clock = Date.parse("2026-11-30T12:00:00Z"), expiresAt = clock + 86400_000;
const deferred = () => { let resolve; let reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const json = (value, status = 200, headers = {}) => Response.json(value, { status, headers });

function fixture(options = {}) {
  let saved = options.saved ?? null, operation, revoked = false, failWrite = false, accountStatus = options.inactive ? "inactive" : "ready", currentUser = structuredClone(user);
  let catalog = options.models ?? ["gpt-fixture", "claude-fixture"];
  const calls = [], states = [], connections = [], events = [];
  const wallet = () => ({ account: { id: accountId, kind: "personal", organizationId: null, name: "个人钱包", canManage: true }, status: accountStatus,
    quota: accountStatus === "ready" ? { remaining: options.remaining ?? "2300.75", remainingSource: "native_cache", used: "25", usedSource: "persisted", quotaPerUnit: "500000" } : null });
  const fetchImpl = async (input, init) => {
    const url = new URL(input), path = url.pathname + url.search;
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const call = { path, method: init.method, body, headers: new Headers(init.headers), init };
    calls.push(call); events.push(`request:${init.method}:${url.pathname}`);
    assert.equal(url.origin, origin);
    assert.equal(init.redirect, "error"); assert.equal(init.credentials, "omit"); assert.equal(call.headers.has("cookie"), false);
    const override = await options.route?.(call);
    if (override !== undefined) return override;
    if (["/api/auth/email-otp/send-verification-otp", "/api/auth/momo-password/send-code", "/api/auth/momo-password/reset"].includes(path)) return json({ success: true });
    if (["/api/auth/momo-password/sign-in", "/api/auth/momo-password/register"].includes(path)) return json({ user }, 200, { "set-auth-token": bearer });
    if (path === "/api/auth/sign-in/email-otp") return json({ token: "unsigned-secret-must-never-be-used", user }, 200, options.unsignedOnly ? {} : { "set-auth-token": bearer });
    assert.equal(call.headers.get("authorization"), `Bearer ${options.authorization?.() ?? bearer}`);
    if (path === "/api/auth/sign-out") return json({ success: true });
    if (path === "/api/platform/v1/session") return json({ user: currentUser, organizations: [], expiresAt: new Date(expiresAt).toISOString(), platformOperator: false });
    if (path === "/api/platform/v1/billing-accounts") return json({ accounts: [wallet().account] });
    const base = `/api/platform/v1/billing-accounts/${accountId}`;
    if (path === base) return json(wallet());
    if (path === `${base}/activate`) { accountStatus = "ready"; return json({ operation: { id: "activation", status: "succeeded", kind: "activate" } }); }
    if (path.startsWith(`${base}/models?`)) return json({ status: "ready", items: catalog.map(id => ({ id, name: id })), nextCursor: null });
    if (path === `${base}/keys` && init.method === "POST") {
      operation = body; revoked = false; return json({ operation: { id: body.operationId, kind: "create_key", status: "succeeded", keyId, errorCode: null, deliveryStatus: "available", createdAt: new Date(clock).toISOString() } });
    }
    if (path.startsWith(`${base}/keys?`)) return json({ status: "ready", items: operation || saved?.key ? [{ id: keyId, name: "MoMo fixture", models: operation?.models ?? saved.key.models,
      createdAt: new Date(clock).toISOString(), expiresAt: operation?.expiresAt ?? new Date(saved.key.expiresAt).toISOString(), remainingQuota: "2300", quotaSource: "native_cache", usedQuota: "0", usedQuotaSource: "persisted", status: revoked ? "revoked" : "active" }] : [], nextCursor: null });
    if (path === `${base}/keys/${keyId}` && init.method === "DELETE") { revoked = true; return json({ status: "revoked" }); }
    if (path.includes("/operations/") && path.endsWith("/delivery")) return json({ keyId, secret: apiKey,
      expiresAt: new Date(Math.min(Date.parse(operation?.expiresAt ?? new Date(saved.key.expiresAt).toISOString()), clock + 290_000)).toISOString() });
    if (path.includes("/operations/") && path.endsWith("/acknowledge")) return new Response(null, { status: 204 });
    if (path.includes("/operations/")) return json({ operation: { id: operation?.operationId ?? saved.operation.operationId, kind: "create_key", status: "succeeded", keyId, errorCode: null, deliveryStatus: "available", createdAt: new Date(clock).toISOString() } });
    throw new Error(`Unexpected fixture request ${init.method} ${path}`);
  };
  const store = {
    async read() { return structuredClone(saved); },
    async write(value) { events.push(value?.key ? "store:key" : value ? "store:session" : "store:clear"); if (failWrite || options.writeFailure?.(value)) throw new Error("keychain fixture secret"); saved = structuredClone(value); },
  };
  assert.equal(typeof module.createMomoAccountClient, "function", "the personal account client is implemented");
  const client = module.createMomoAccountClient({ origin, relayOrigin, store, now: () => clock, deviceName: "fixture", fetchImpl,
    async applyConnection(value) { events.push(value ? "runtime:enable" : "runtime:stop"); connections.push(value); await options.apply?.(value); },
    onState(value) { states.push(value); },
  });
  return { client, calls, states, connections, events, saved: () => structuredClone(saved), setWriteFailure(value) { failWrite = value; }, setRevoked(value) { revoked = value; }, setCatalog(value) { catalog = value; }, setUser(value) { currentUser = structuredClone(value); }, operation: () => operation, wallet };
}
async function login(f) { await f.client.sendCode(user.email); return f.client.verify("12345678"); }
function noSecrets(value) { const text = JSON.stringify(value); for (const secret of [bearer, apiKey, "unsigned-secret-must-never-be-used", "keychain fixture secret"]) assert.equal(text.includes(secret), false); }

test("personal login uses the signed header without an organization and limits key quota and expiry", async () => {
  const f = fixture({ inactive: true, remaining: "999999999999999999999.5", models: Array.from({ length: 65 }, (_, i) => `gpt-fixture-${i}`) });
  const state = await login(f);
  assert.equal(state.status, "signed-in"); assert.equal(state.modelsReady, true); assert.deepEqual(state.user, user);
  assert.equal(state.wallet.account.kind, "personal"); assert.equal(state.models.length, 50);
  assert.equal(f.operation().quota, "2147483647"); assert.equal(f.operation().models.length, 50);
  assert.ok(Date.parse(f.operation().expiresAt) <= expiresAt);
  assert.ok(f.calls.some(call => call.path.endsWith("/activate")));
  assert.ok(f.events.indexOf("store:key") < f.events.findIndex(item => item.endsWith("/acknowledge")));
  assert.ok(f.events.findIndex(item => item.endsWith("/acknowledge")) < f.events.indexOf("runtime:enable"));
  noSecrets(state); noSecrets(f.states);
  state.models.push("mutated"); assert.equal(f.client.state().models.includes("mutated"), false);
  await f.client.close();
});

test("username rename reauthenticates through the current platform session, refreshes the displayed name and never stores the password", async () => {
  const currentPassword = "fixture-current-password";
  const f = fixture({ route: call => {
    if (call.path !== "/api/platform/v1/account/username") return undefined;
    assert.equal(call.method, "POST");
    assert.equal(call.headers.get("authorization"), `Bearer ${bearer}`);
    assert.deepEqual(call.body, { username: "New_Fixture", currentPassword });
    f.setUser({ ...user, name: "New_Fixture" });
    return json({ success: true });
  } });
  const connected = await login(f);
  const renamed = await f.client.renameUsername(" New_Fixture ", currentPassword);
  assert.equal(renamed.status, "signed-in");
  assert.equal(renamed.user.name, "New_Fixture");
  assert.equal(renamed.modelsReady, true);
  assert.deepEqual(f.connections.at(-1), f.connections.at(-2));
  assert.equal(JSON.stringify(f.saved()).includes(currentPassword), false);
  assert.equal(JSON.stringify(f.states).includes(currentPassword), false);
  assert.equal(f.calls.filter(call => call.path === "/api/platform/v1/account/username").length, 1);
  assert.equal(connected.user.name, "Fixture person");
  await f.client.close();
});

test("username rename rejects invalid names locally without contacting the account service", async () => {
  const f = fixture(); await login(f);
  const before = f.calls.length;
  const state = await f.client.renameUsername("bad-name", "fixture-current-password");
  assert.equal(state.problem, "invalid-username");
  assert.equal(f.calls.length, before);
  assert.equal(state.modelsReady, true);
  await f.client.close();
});

test("username rename reports rejected changes without disabling the current model grant", async () => {
  for (const [status, code, issue] of [[409, "username_taken", "username-taken"], [401, "invalid_credentials", "invalid-credentials"], [429, "rate_limited", "rate-limited"], [403, "additional_verification_required", "additional-verification-required"]]) {
    const f = fixture({ route: call => call.path === "/api/platform/v1/account/username" ? json({ error: { code } }, status) : undefined });
    await login(f);
    const state = await f.client.renameUsername("Taken_Name", "fixture-current-password");
    assert.equal(state.problem, issue);
    assert.equal(state.modelsReady, true);
    assert.equal(state.user.name, user.name);
    assert.ok(f.connections.at(-1));
    await f.client.close();
  }
});

test("username rename works without model quota and retains the same personal wallet", async () => {
  const f = fixture({ remaining: "0", route: call => {
    if (call.path !== "/api/platform/v1/account/username") return undefined;
    f.setUser({ ...user, name: "New_Fixture" });
    return json({ success: true });
  } });
  const connected = await login(f);
  const renamed = await f.client.renameUsername("New_Fixture", "fixture-current-password");
  assert.equal(renamed.status, "signed-in"); assert.equal(renamed.user.id, user.id);
  assert.equal(renamed.user.name, "New_Fixture"); assert.equal(renamed.problem, "insufficient-quota");
  assert.equal(renamed.wallet.account.id, connected.wallet.account.id);
  assert.equal(renamed.modelsReady, false); assert.equal(f.connections.some(Boolean), false);
  await f.client.close();
});

test("username rename fences the model grant if its accepted update is followed by an expired session", async () => {
  let renamed = false;
  const f = fixture({ route: call => {
    if (call.path === "/api/platform/v1/account/username") { renamed = true; return json({ success: true }); }
    if (renamed && call.path === "/api/platform/v1/session") return json({ error: { code: "unauthorized" } }, 401);
    return undefined;
  } });
  await login(f);
  const state = await f.client.renameUsername("New_Fixture", "fixture-current-password");
  assert.equal(state.status, "signed-out"); assert.equal(state.modelsReady, false);
  assert.equal(f.connections.at(-1), null); assert.equal(f.saved(), null);
  assert.ok(f.calls.some(call => call.method === "DELETE" && call.path.endsWith(`/keys/${keyId}`)));
  await f.client.close();
});

test("unsigned OTP body token cannot connect or create a model key", async () => {
  const f = fixture({ unsignedOnly: true }); const state = await login(f);
  assert.equal(state.modelsReady, false); assert.equal(state.problem, "unavailable");
  assert.equal(f.calls.some(call => call.path.endsWith("/keys")), false); noSecrets(state);
});

test("models stay disabled until the runtime confirms the personal grant", async () => {
  const ack = deferred(), entered = deferred();
  const f = fixture({ apply: value => { if (value) { entered.resolve(); return ack.promise; } } });
  const verifying = login(f); await entered.promise;
  assert.equal(f.client.state().modelsReady, false); ack.resolve(); assert.equal((await verifying).modelsReady, true);
  await f.client.close();
});

test("a healthy refresh preserves an in-flight generation on the current personal provider", async () => {
  const instances = new Map(), held = deferred();
  let signal, disposed = 0;
  const runtime = new PersonalDesktopModels({ now: () => clock, registry: {
    entries: () => [...instances.keys()].map(instanceId => ({ instanceId })),
    get: id => instances.get(id) ?? null,
    async dispose(id) { const instance = instances.get(id); instances.delete(id); if (instance) await instance.dispose(); },
    async load(configs, decorate) {
      for (const instanceId of Object.keys(configs)) instances.set(instanceId, decorate({
        instanceId, adapter: {}, snapshot: async () => ({ state: "available", authenticated: true }),
        generateText: async (_prompt, options) => {
          signal = options.signal;
          return Promise.race([held.promise, new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
        },
        dispose: async () => { disposed++; },
      }));
    },
  } });
  const f = fixture({ apply: connection => runtime.apply(connection) });
  try {
    assert.equal((await login(f)).modelsReady, true);
    const active = [...instances.values()][0];
    const pending = active.generateText("held synthetic generation", { model: "gpt-fixture" }).then(value => ({ value }), error => ({ error }));
    assert.equal((await f.client.refresh()).modelsReady, true);
    assert.equal(signal.aborted, false);
    assert.equal(disposed, 0);
    assert.equal([...instances.values()][0], active);
    held.resolve("completed synthetic generation");
    assert.deepEqual(await pending, { value: "completed synthetic generation" });
  } finally {
    held.resolve("fixture cleanup");
    await f.client.close(); await runtime.close();
  }
});

test("keychain save failure revokes the new key and signs out before returning safe state", async () => {
  const f = fixture({ writeFailure: value => !!value?.key }); const state = await login(f);
  assert.equal(state.modelsReady, false); assert.equal(state.problem, "storage-unavailable");
  assert.ok(f.calls.some(call => call.method === "DELETE" && call.path.endsWith(`/keys/${keyId}`)));
  assert.ok(f.calls.some(call => call.path === "/api/auth/sign-out"));
  assert.equal(f.connections.some(Boolean), false); assert.equal(f.saved(), null); noSecrets(state); noSecrets(f.states);
});

test("restore revalidates identity, wallet and key before enabling and revoked keys fence the runtime", async () => {
  const original = fixture(); await login(original); const saved = original.saved(); await original.client.close();
  const f = fixture({ saved }); const state = await f.client.start();
  assert.equal(state.modelsReady, true); assert.equal(f.calls.some(call => call.path.startsWith(`/api/platform/v1/billing-accounts/${accountId}/keys?`)), true);
  f.setRevoked(true); const revoked = await f.client.refresh();
  assert.equal(revoked.modelsReady, false); assert.equal(f.connections.at(-1), null); assert.equal(f.saved(), null);
  await f.client.close();
});

test("logout fences first, revokes the model key, signs out and clears encrypted storage", async () => {
  const f = fixture(); await login(f); f.events.length = 0;
  const state = await f.client.signOut(); assert.equal(state.status, "signed-out"); assert.equal(state.modelsReady, false);
  assert.equal(f.events[0], "runtime:stop"); assert.equal(f.saved(), null);
  assert.ok(f.events.findIndex(item => item.includes(`/keys/${keyId}`)) < f.events.indexOf("request:POST:/api/auth/sign-out"));
  noSecrets(state);
});

test("failed remote cleanup is durably retained and blocks switching accounts until it succeeds", async () => {
  let failing = false;
  const f = fixture({ route: call => failing && call.method === "DELETE" ? json({ error: "fixture private detail" }, 503) : undefined });
  await login(f); failing = true; const state = await f.client.signOut();
  assert.equal(state.problem, "cleanup-required"); assert.equal(f.saved().phase, "cleanup");
  const sends = f.calls.filter(call => call.path.endsWith("send-verification-otp")).length;
  assert.equal((await f.client.sendCode("next@example.test")).problem, "cleanup-required");
  assert.equal(f.calls.filter(call => call.path.endsWith("send-verification-otp")).length, sends);
  failing = false; assert.equal((await f.client.signOut()).status, "signed-out"); assert.equal(f.saved(), null); noSecrets(f.states);
});

test("cancel handles an OTP response arriving after cancellation without resurrecting access", async () => {
  const response = deferred(), entered = deferred();
  const f = fixture({ route: call => { if (call.path === "/api/auth/sign-in/email-otp") { entered.resolve(); return response.promise; } } });
  await f.client.sendCode(user.email); const verifying = f.client.verify("12345678"); await entered.promise;
  const cancelling = f.client.cancel(); response.resolve(json({ token: "unsigned" }, 200, { "set-auth-token": bearer }));
  await Promise.all([verifying, cancelling]);
  assert.equal(f.client.state().status, "signed-out"); assert.equal(f.client.state().modelsReady, false);
  assert.equal(f.connections.some(Boolean), false); assert.equal(f.saved(), null);
  assert.ok(f.calls.some(call => call.path === "/api/auth/sign-out")); noSecrets(f.states);
});

test("cancel during runtime ACK waits for a stop and never republishes enabled state", async () => {
  const ack = deferred(), entered = deferred();
  const f = fixture({ apply: value => { if (value) { entered.resolve(); return ack.promise; } } });
  const verifying = login(f); await entered.promise; const from = f.states.length;
  const cancelling = f.client.cancel(); ack.resolve(); await Promise.all([verifying, cancelling]);
  assert.equal(f.connections.at(-1), null); assert.equal(f.states.slice(from).some(state => state.modelsReady), false); assert.equal(f.saved(), null);
});

test("restore rejects an origin change without sending stored credentials to another host", async () => {
  const original = fixture(); await login(original); const saved = original.saved(); await original.client.close();
  saved.origin = "https://other.example.test";
  const f = fixture({ saved }); const state = await f.client.start();
  assert.equal(state.modelsReady, false); assert.equal(state.problem, "cleanup-required"); assert.equal(f.calls.length, 0);
  assert.equal((await f.client.sendCode(user.email)).problem, "cleanup-required"); await f.client.close();
});

test("bounded or redirected responses are reduced to safe account problems", async () => {
  for (const response of [() => new Response("x".repeat(140000), { headers: { "content-type": "application/json" } }), () => new Response(null, { status: 302, headers: { location: "https://other.example.test/private" } })]) {
    const f = fixture({ route: call => call.path.endsWith("send-verification-otp") ? response() : undefined });
    const state = await f.client.sendCode(user.email); assert.equal(state.modelsReady, false); assert.equal(state.problem, "unavailable"); noSecrets(state);
  }
});

test("a lost runtime ACK is followed by a stop before refresh reports disabled models", async () => {
  let rejectConnection = true;
  const f = fixture({ apply: value => { if (value && rejectConnection) throw new Error("runtime synthetic ACK lost"); } });
  const state = await login(f); assert.equal(state.modelsReady, false); assert.equal(state.problem, "models-unavailable");
  assert.equal(f.connections.at(-1), null);
  rejectConnection = false; assert.equal((await f.client.refresh()).modelsReady, true); await f.client.close();
});

test("a second start reports current state after the first start completed signed out", async () => {
  const f = fixture(); await f.client.start(); await login(f);
  const requests = f.calls.length;
  assert.equal((await f.client.start()).modelsReady, true); await f.client.close();
  assert.equal(f.calls.length, requests);
});

test("restoring an unfinished key uses its existing idempotency operation", async () => {
  let pending = true;
  const original = fixture({ route: call => call.method === "POST" && call.path.endsWith("/keys") && pending ? json({ operation: { id: call.body.operationId, kind: "create_key", status: "pending", keyId: null } }, 202) : undefined });
  const state = await login(original); assert.equal(state.modelsReady, false);
  const saved = original.saved(); assert.ok(saved.operation.operationId); await original.client.close(); pending = false;
  const restored = fixture({ saved }); assert.equal((await restored.client.start()).modelsReady, true);
  assert.equal(restored.operation().operationId, saved.operation.operationId); assert.equal(restored.operation().quota, saved.operation.quota); await restored.client.close();
});

test("a response for another restored identity is never enabled and is cleaned up", async () => {
  const original = fixture(); await login(original); const saved = original.saved(); await original.client.close();
  const f = fixture({ saved, route: call => call.path.endsWith("/session") ? json({ user: { ...user, id: "another-user" }, organizations: [], expiresAt: new Date(expiresAt).toISOString() }) : undefined });
  const state = await f.client.start(); assert.equal(state.modelsReady, false); assert.equal(f.connections.some(Boolean), false); assert.equal(f.saved(), null); await f.client.close();
});

test("wallets without positive quota do not receive a fabricated model allowance", async () => {
  for (const remaining of ["0", "0.75"]) {
    const options = { remaining }, f = fixture(options);
    try {
      const state = await login(f);
      assert.equal(state.status, "signed-in"); assert.equal(state.problem, "insufficient-quota");
      assert.equal(state.modelsReady, false); assert.equal(state.wallet.quota.remaining, remaining); assert.equal(f.operation(), undefined);
      assert.equal(f.calls.some(call => call.path.includes("/models?")), false);
      options.remaining = "500000";
      const refreshed = await f.client.refresh();
      assert.equal(refreshed.status, "signed-in"); assert.equal(refreshed.modelsReady, true); assert.equal(refreshed.problem, undefined);
      assert.deepEqual(refreshed.user, state.user); assert.equal(refreshed.wallet.account.id, state.wallet.account.id);
    } finally { await f.client.close(); }
  }
});

test("refresh fences an existing grant when wallet or catalog access becomes unavailable", async () => {
  for (const scenario of ["wallet", "quota", "catalog"]) {
    let unavailable = false;
    const f = fixture({ route: call => {
      if (!unavailable) return;
      if (call.path === `/api/platform/v1/billing-accounts/${accountId}` && scenario !== "catalog") {
        const wallet = f.wallet();
        return json(scenario === "wallet" ? { ...wallet, status: "unavailable", quota: null } : { ...wallet, quota: { ...wallet.quota, remaining: "0" } });
      }
      if (call.path.includes("/models?") && scenario === "catalog") return json({ status: "ready", items: [], nextCursor: null });
    } });
    try {
      assert.equal((await login(f)).modelsReady, true);
      unavailable = true;
      const state = await f.client.refresh();
      assert.equal(state.modelsReady, false); assert.equal(state.problem, scenario === "quota" ? "insufficient-quota" : "models-unavailable");
      assert.equal(f.connections.at(-1), null);
    } finally { await f.client.close(); }
  }
});

test("the key expiry also respects the seven day client ceiling", async () => {
  const f = fixture({ route: call => call.path.endsWith("/session") ? json({ user, organizations: [], expiresAt: new Date(clock + 10 * 86400_000).toISOString() }) : undefined });
  await login(f); assert.equal(Date.parse(f.operation().expiresAt), clock + 7 * 86400_000); await f.client.close();
});

test("failed runtime stopping keeps cleanup pending even after remote revocation succeeds", async () => {
  let failStop = false;
  const f = fixture({ apply: value => { if (!value && failStop) throw new Error("synthetic stop unavailable"); } });
  await login(f); failStop = true;
  const state = await f.client.signOut(); assert.equal(state.problem, "cleanup-required"); assert.equal(f.saved().phase, "cleanup");
  failStop = false; assert.equal((await f.client.signOut()).status, "signed-out"); assert.equal(f.saved(), null);
});

test("a cancelled key creation arriving late is revoked without enabling models", async () => {
  const late = deferred(), entered = deferred();
  const f = fixture({ route: call => {
    if (call.method === "POST" && call.path.endsWith("/keys")) { entered.resolve(call.body); return late.promise; }
  } });
  const verifying = login(f); const input = await entered.promise; const cancelling = f.client.cancel();
  late.resolve(json({ operation: { id: input.operationId, kind: "create_key", status: "succeeded", keyId } }));
  await Promise.all([verifying, cancelling]);
  assert.equal(f.client.state().modelsReady, false); assert.equal(f.connections.some(Boolean), false);
  assert.ok(f.calls.some(call => call.method === "DELETE" && call.path.endsWith(`/keys/${keyId}`))); assert.equal(f.saved(), null);
});

test("an oversized response cannot hold the account action through an unresponsive stream cancel", async () => {
  const never = new Promise(() => {});
  const response = { ok: true, status: 200, headers: new Headers({ "content-type": "application/json" }), body: { getReader: () => ({
    read: async () => ({ done: false, value: new Uint8Array(140000) }), cancel: () => never, releaseLock() {},
  }) } };
  const f = fixture({ route: () => response });
  let timer;
  const state = await Promise.race([f.client.sendCode(user.email), new Promise(resolve => { timer = setTimeout(() => resolve("timed-out"), 100); })]);
  clearTimeout(timer); assert.notEqual(state, "timed-out"); assert.equal(state.problem, "unavailable");
});

test("background refresh preserves an emailed code while the person retrieves it", async () => {
  const f = fixture(); await f.client.start(); await f.client.sendCode(user.email);
  const waiting = await f.client.refresh(); assert.equal(waiting.status, "email-sent"); assert.equal(waiting.email, user.email);
  assert.equal((await f.client.verify("12345678")).modelsReady, true); await f.client.close();
});

test("account mutations carry only the fixed validated platform origin", async () => {
  const f = fixture({ route: call => { assert.equal(call.headers.get("origin"), origin); } });
  assert.equal((await login(f)).modelsReady, true);
  assert.equal((await f.client.signOut()).status, "signed-out");
});

test("a short one-time delivery window does not replace the finite model key expiry", async () => {
  const f = fixture({ route: call => call.path.endsWith("/delivery") ? json({ keyId, secret: apiKey, expiresAt: new Date(clock + 60_000).toISOString() }) : undefined });
  const state = await login(f);
  assert.equal(state.modelsReady, true);
  assert.equal(f.connections.at(-1).expiresAt, Date.parse(f.operation().expiresAt));
  assert.equal(f.saved().key.expiresAt, Date.parse(f.operation().expiresAt));
  assert.ok(f.calls.some(call => call.path.endsWith("/acknowledge")));
  await f.client.close();
});

test("expired or oversized delivery windows never enable a personal model grant", async () => {
  for (const deliveredUntil of [clock - 1, expiresAt + 1]) {
    const f = fixture({ route: call => call.path.endsWith("/delivery") ? json({ keyId, secret: apiKey, expiresAt: new Date(deliveredUntil).toISOString() }) : undefined });
    assert.equal((await login(f)).modelsReady, false);
    assert.equal(f.connections.some(Boolean), false); await f.client.signOut();
  }
});


test("password login shares the existing personal session and never persists the password", async () => {
  const f = fixture();
  const password = "A-fixture-password-42";
  const state = await f.client.signIn(user.email, password);
  assert.equal(state.status, "signed-in"); assert.equal(state.modelsReady, true);
  const call = f.calls.find(value => value.path === "/api/auth/momo-password/sign-in");
  assert.deepEqual(call.body, { email: user.email, password });
  assert.equal(f.operation().quota, "2147483647");
  assert.equal(JSON.stringify(f.saved()).includes(password), false);
  assert.equal(JSON.stringify(f.states).includes(password), false);
  await f.client.close();
});

test("registration and reset use purpose-scoped codes and reset returns signed out", async () => {
  const f = fixture();
  await f.client.sendPasswordCode(user.email, "register");
  assert.deepEqual(f.calls.at(-1).body, { email: user.email, purpose: "register" });
  const password = "Another-fixture-password-24";
  assert.equal((await f.client.register({ username: " Fixture_24 ", email: user.email, password, code: "12345678" })).status, "signed-in");
  assert.deepEqual(f.calls.find(value => value.path === "/api/auth/momo-password/register").body, { username: "Fixture_24", email: user.email, password, otp: "12345678" });
  await f.client.signOut();
  await f.client.sendPasswordCode(user.email, "reset");
  assert.equal((await f.client.resetPassword({ email: user.email, password, code: "87654321" })).status, "signed-out");
  assert.deepEqual(f.calls.find(value => value.path === "/api/auth/momo-password/reset").body, { email: user.email, password, otp: "87654321" });
  assert.equal(f.saved(), null);
  await f.client.close();
});

test("registration rejects invalid usernames before network access and reports username collisions", async () => {
  for (const username of [undefined, "", "xy", "x".repeat(21), "_first", "has-dash", "name@email.test", "用户名"]) {
    const f = fixture();
    try {
      const state = await f.client.register({ username, email: user.email, password: "Fixture-password-42", code: "12345678" });
      assert.equal(state.problem, "invalid-username"); assert.equal(state.status, "signed-out"); assert.equal(f.calls.length, 0);
    } finally { await f.client.close(); }
  }
  for (const [code, issue] of [["username_taken", "username-taken"], ["invalid_username", "invalid-username"], ["operation_conflict", "operation-conflict"]]) {
    const f = fixture({ route: call => call.path === "/api/auth/momo-password/register" ? json({ error: { code } }, code === "invalid_username" ? 400 : 409) : undefined });
    try {
      const state = await f.client.register({ username: "Fixture_24", email: user.email, password: "Fixture-password-42", code: "12345678" });
      assert.equal(state.problem, issue); assert.equal(state.status, "signed-out"); assert.equal(f.saved(), null); noSecrets(state);
      const retry = await f.client.sendPasswordCode(user.email, "register");
      assert.equal(retry.status, "email-sent"); assert.equal(retry.problem, undefined);
    } finally { await f.client.close(); }
  }
});

test("wrong passwords stay safely signed out and do not masquerade as network failure", async () => {
  const f = fixture({ route: call => call.path === "/api/auth/momo-password/sign-in" ? json({ error: { code: "invalid_credentials" } }, 401) : undefined });
  const state = await f.client.signIn(user.email, "Wrong-fixture-password-99");
  assert.equal(state.status, "signed-out"); assert.equal(state.problem, "invalid-credentials");
  assert.equal(f.saved(), null); assert.equal(f.connections.some(Boolean), false);
  await f.client.close();
});

test("password validation requires eight Unicode characters within the gateway UTF-8 byte limit", async () => {
  const f = fixture();
  assert.equal((await f.client.signIn(user.email, "中文密码至少八字")).status, "signed-in");
  await f.client.signOut();
  for (const password of ["1234567", "短密码", "🔒".repeat(4), "密".repeat(25)]) {
    const before = f.calls.length;
    assert.equal((await f.client.signIn(user.email, password)).problem, "invalid-password");
    assert.equal(f.calls.length, before);
  }
  await f.client.close();
});

test("an expired session can recover only through a newly authenticated matching account", async () => {
  let valid = bearer;
  const replacement = "verified-recovery-session";
  const f = fixture({ authorization: () => valid, route: call => {
    if (call.path === "/api/auth/momo-password/sign-in") return json({ user }, 200, { "set-auth-token": valid });
    if (call.headers.get("authorization") === `Bearer ${bearer}` && valid !== bearer) return json({}, 401);
    return undefined;
  } });
  await f.client.signIn(user.email, "Fixture-password-42"); valid = replacement;
  assert.equal((await f.client.refresh()).recoveryEmail, user.email);
  const before = f.calls.length;
  const recovered = await f.client.signIn(user.email, "New-password-42");
  assert.equal(recovered.status, "signed-in"); assert.equal(recovered.modelsReady, true);
  const recoveryCalls = f.calls.slice(before);
  const cleanup = recoveryCalls.findIndex(call => call.method === "DELETE" && call.headers.get("authorization") === `Bearer ${replacement}`);
  const created = recoveryCalls.findIndex(call => call.method === "POST" && call.path.endsWith("/keys"));
  assert.ok(cleanup >= 0 && created > cleanup);
  assert.equal(f.saved().bearer, replacement); assert.equal(f.saved().recovery, undefined);
  assert.equal(JSON.stringify(f.states).includes(replacement), false);
  await f.client.close();
});

test("recovery refuses a different email or authenticated identity and retains the original grant", async () => {
  let valid = bearer;
  const f = fixture({ authorization: () => valid, route: call => {
    if (call.path === "/api/auth/momo-password/sign-in") return json({ user }, 200, { "set-auth-token": valid });
    if (call.headers.get("authorization") === `Bearer ${bearer}` && valid !== bearer) return json({}, 401);
    if (call.path === "/api/platform/v1/session" && valid !== bearer) return json({ user: { ...user, id: "different-user" }, expiresAt: new Date(expiresAt).toISOString() });
    return undefined;
  } });
  await f.client.signIn(user.email, "Fixture-password-42"); valid = "wrong-identity-recovery-session";
  await f.client.refresh(); const before = f.calls.length;
  assert.equal((await f.client.signIn("other@example.test", "New-password-42")).problem, "cleanup-required");
  assert.equal(f.calls.slice(before).some(call => call.path === "/api/auth/momo-password/sign-in"), false);
  assert.equal((await f.client.signIn(user.email, "New-password-42")).problem, "cleanup-required");
  assert.equal(f.saved().bearer, bearer); assert.equal(f.saved().keyRevoked, false); assert.equal(f.saved().recovery, undefined);
  assert.equal(f.calls.some(call => call.method === "DELETE" && call.headers.get("authorization") === `Bearer ${valid}`), false);
  await f.client.close();
});

test("an interrupted matching-account recovery resumes cleanup from its protected record after restart", async () => {
  let valid = bearer, failDelete = true;
  const route = call => {
    if (call.path === "/api/auth/momo-password/sign-in") return json({ user }, 200, { "set-auth-token": valid });
    if (call.headers.get("authorization") === `Bearer ${bearer}` && valid !== bearer) return json({}, 401);
    if (call.method === "DELETE" && failDelete) return json({}, 503);
    return undefined;
  };
  const f = fixture({ authorization: () => valid, route });
  await f.client.signIn(user.email, "Fixture-password-42"); valid = "restart-recovery-session";
  await f.client.refresh();
  assert.equal((await f.client.signIn(user.email, "New-password-42")).problem, "cleanup-required");
  const pending = f.saved(); assert.equal(pending.recovery.bearer, valid); assert.equal(pending.recovery.verified, true);
  await f.client.close(); failDelete = false;
  const restored = fixture({ saved: pending, authorization: () => valid, route });
  assert.equal((await restored.client.start()).status, "signed-out"); assert.equal(restored.saved(), null);
  assert.ok(restored.calls.some(call => call.method === "DELETE" && call.headers.get("authorization") === `Bearer ${valid}`));
  assert.ok(restored.calls.some(call => call.path === "/api/auth/sign-out" && call.headers.get("authorization") === `Bearer ${valid}`));
  await restored.client.close();
});
