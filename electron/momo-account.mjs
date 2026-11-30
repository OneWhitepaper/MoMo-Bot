import { randomUUID } from "node:crypto";
import { managedPortalOrigin } from "./managed-desktop.mjs";

const prefix = "/api/platform/v1";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const modelName = /^[A-Za-z0-9][A-Za-z0-9._/:+-]{0,199}$/;
const decimal = /^\d+(?:\.\d+)?$/;
const sources = new Set(["native_cache", "persisted"]);
const week = 7 * 86400_000;
const stale = Symbol("stale-account-operation");
const text = (value, max, empty = false) => typeof value === "string" && (empty || value.length > 0) && value.length <= max &&
  Array.from(value).every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);
const secret = value => text(value, 4096) && !/\s/.test(value);
const emailAddress = value => typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && text(value, 254);
const modelsList = value => Array.isArray(value) && value.length > 0 && value.length <= 50 && value.every(id => typeof id === "string" && modelName.test(id) && !id.includes("::")) && new Set(value).size === value.length;
const problem = code => Object.assign(new Error("MoMo account action could not be completed."), { problem: code });
const failed = (status, retryAt) => Object.assign(problem(status === 429 ? "rate-limited" : "unavailable"), { status, retryAt });
const expiry = value => typeof value === "string" ? Date.parse(value) : NaN;
const copy = value => structuredClone(value);
const validPassword = value => text(value, 72) && Array.from(value).length >= 8 && Buffer.byteLength(value) <= 72;
const validUsername = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/.test(value.trim());
const authProblems = { invalid_credentials: "invalid-credentials", additional_verification_required: "additional-verification-required", password_login_required: "invalid-credentials", invalid_password: "invalid-password", invalid_username: "invalid-username", username_taken: "username-taken", operation_conflict: "operation-conflict", account_exists: "account-exists", invalid_otp: "wrong-code", invalid_code: "wrong-code", verification_failed: "wrong-code", rate_limited: "rate-limited" };

function parseUser(value) {
  if (!value || !text(value.id, 128) || !emailAddress(value.email) || !text(value.name, 200, true)) throw problem("unavailable");
  return { id: value.id, email: value.email.toLowerCase(), name: value.name };
}
function parseWallet(value, accountId) {
  const account = value?.account;
  if (account?.id !== accountId || account.kind !== "personal" || account.organizationId !== null || account.canManage !== true || !text(account.name, 256) ||
      !["inactive", "activating", "unavailable", "ready"].includes(value.status)) throw problem("models-unavailable");
  let quota = null;
  if (value.quota !== null) {
    const raw = value.quota;
    if (!raw || ![raw.remaining, raw.used, raw.quotaPerUnit].every(item => typeof item === "string" && item.length <= 256 && decimal.test(item)) ||
      !sources.has(raw.remainingSource) || raw.usedSource !== "persisted" || !/[1-9]/.test(raw.quotaPerUnit)) throw problem("models-unavailable");
    quota = { remaining: raw.remaining, remainingSource: raw.remainingSource, used: raw.used, usedSource: raw.usedSource, quotaPerUnit: raw.quotaPerUnit };
  }
  if (value.status === "ready" && !quota) throw problem("models-unavailable");
  return { account: { id: account.id, kind: "personal", organizationId: null, name: account.name, canManage: true }, status: value.status, quota };
}
function parseRecord(value, origin, relayOrigin) {
  if (!value || value.version !== 1 || value.origin !== origin || value.relayOrigin !== relayOrigin || !secret(value.bearer) || !emailAddress(value.email) ||
      !["connecting", "ready", "cleanup"].includes(value.phase) || !Number.isSafeInteger(value.sessionExpiresAt) || value.sessionExpiresAt < 0) throw problem("cleanup-required");
  if (value.user && parseUser(value.user).email !== value.email) throw problem("cleanup-required");
  if (![value.acknowledged, value.keyRevoked, value.sessionEnded].every(flag => typeof flag === "boolean")) throw problem("cleanup-required");
  if (value.recovery && (!secret(value.recovery.bearer) || typeof value.recovery.verified !== "boolean")) throw problem("cleanup-required");
  if (value.accountId !== null && !uuid.test(value.accountId)) throw problem("cleanup-required");
  const operation = value.operation;
  if (operation && (!uuid.test(operation.operationId) || !text(operation.name, 50) || Buffer.byteLength(operation.name) > 50 || !modelsList(operation.models) ||
      !/^\d{1,10}$/.test(operation.quota) || BigInt(operation.quota) < 1n || BigInt(operation.quota) > 2147483647n || !Number.isFinite(expiry(operation.expiresAt)) ||
      expiry(operation.expiresAt) > value.sessionExpiresAt || (operation.keyId !== null && !uuid.test(operation.keyId)))) throw problem("cleanup-required");
  const key = value.key;
  if (key && (!operation || key.keyId !== operation.keyId || !secret(key.secret) || !Number.isSafeInteger(key.expiresAt) || key.expiresAt > value.sessionExpiresAt ||
      !modelsList(key.models) || JSON.stringify(key.models) !== JSON.stringify(operation.models))) throw problem("cleanup-required");
  if (value.phase === "ready" && (!value.user || !key || !value.accountId)) throw problem("cleanup-required");
  return copy(value);
}

export function createMomoAccountClient({ origin: configuredOrigin, relayOrigin: configuredRelay, store, applyConnection, onState = () => {}, fetchImpl = fetch, deviceName = "desktop", now = Date.now }) {
  const origin = managedPortalOrigin(configuredOrigin), relayOrigin = managedPortalOrigin(configuredRelay);
  if (!store || typeof store.read !== "function" || typeof store.write !== "function" || typeof applyConnection !== "function") throw problem("storage-unavailable");
  let state = { status: "signed-out", models: [], modelsReady: false }, record = null;
  let generation = 0, controller = new AbortController(), tail = Promise.resolve(), runtimeTail = Promise.resolve();
  let loaded = false, blocked = false, closed = false, started = false, timer, starting, refreshing;
  const snapshot = () => copy(state);
  const current = stamp => !closed && generation === stamp;
  const check = stamp => { if (!current(stamp)) throw stale; };
  const publish = (next, stamp = generation) => {
    if (!current(stamp)) return snapshot();
    state = copy(next);
    try { onState(snapshot()); } catch {}
    return snapshot();
  };
  const reset = () => { generation++; controller.abort(); controller = new AbortController(); return generation; };
  const enqueue = action => {
    const task = tail.then(action, action); tail = task.catch(() => {}); return task;
  };
  const apply = (connection, stamp = generation) => {
    const task = runtimeTail.then(async () => {
      if (connection && !current(stamp)) return false;
      if (await applyConnection(connection ? copy(connection) : null) === false) throw problem("models-unavailable");
      return !connection || current(stamp);
    });
    runtimeTail = task.catch(() => {});
    return task;
  };
  const fence = () => {
    if (!closed) publish({ ...state, modelsReady: false });
    return apply(null).then(() => true, () => false);
  };
  async function request(path, { method = "GET", body, token, cleanup = false } = {}) {
    const deadline = new AbortController();
    const signal = cleanup ? deadline.signal : AbortSignal.any([controller.signal, deadline.signal]);
    let timeout, response, reader;
    const timedOut = new Promise((_, reject) => {
      timeout = setTimeout(() => { deadline.abort(); void reader?.cancel().catch(() => {}); reject(problem("unavailable")); }, 12_000); timeout.unref?.();
    });
    const operation = (async () => {
      response = await fetchImpl(`${origin}${path}`, { method, redirect: "error", credentials: "omit", cache: "no-store", signal,
        headers: { accept: "application/json", origin, ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (response.status >= 300 && response.status < 400) throw problem("unavailable");
      const cap = response.ok ? 128 * 1024 : 16 * 1024;
      if (Number(response.headers.get("content-length")) > cap) throw problem("unavailable");
      reader = response.body?.getReader();
      const chunks = []; let length = 0;
      if (reader) while (true) {
        const { done, value } = await reader.read(); if (done) break;
        length += value.byteLength; if (length > cap) throw problem("unavailable"); chunks.push(value);
      }
      if (!response.ok) {
        const retry = Number(response.headers.get("retry-after"));
        const failure = failed(response.status, response.status === 429 ? now() + Math.min(3600, Number.isFinite(retry) && retry > 0 ? retry : 60) * 1000 : undefined);
        try {
          const detail = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
          const issue = authProblems[detail?.code ?? detail?.error?.code];
          if (issue) failure.problem = issue;
        } catch {}
        throw failure;
      }
      if (response.status === 204) return { data: null, headers: response.headers };
      if (!response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) throw problem("unavailable");
      let data;
      try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { throw problem("unavailable"); }
      return { data, headers: response.headers };
    })();
    try { return await Promise.race([operation, timedOut]); }
    finally {
      clearTimeout(timeout);
      if (reader) { try { void Promise.resolve(reader.cancel()).catch(() => {}); } catch {} try { reader.releaseLock(); } catch {} }
    }
  }
  const save = async () => { try { await store.write(copy(record)); } catch { throw problem("storage-unavailable"); } };
  async function load() {
    if (loaded || blocked) return;
    let value;
    try { value = await store.read(); } catch { throw problem("storage-unavailable"); }
    if (value !== null && value !== undefined) {
      try { record = parseRecord(value, origin, relayOrigin); }
      catch { blocked = true; throw problem("cleanup-required"); }
    }
    loaded = true;
  }
  const accountPath = () => `${prefix}/billing-accounts/${record.accountId}`;
  const cleanupState = (issue = "cleanup-required") => ({ status: "signed-out", ...(record?.email ? { email: record.email } : {}),
    ...(record?.user && record?.accountId ? { recoveryEmail: record.email } : {}), models: [], modelsReady: false, problem: issue });
  async function endRecoverySession() {
    if (!record?.recovery) return true;
    try {
      try { await request("/api/auth/sign-out", { method: "POST", body: {}, token: record.recovery.bearer, cleanup: true }); }
      catch (error) { if (error?.status !== 401) throw error; }
      delete record.recovery; await save(); return true;
    } catch { return false; }
  }
  async function verifyRecoverySession() {
    const token = record.recovery.bearer;
    const { data: session } = await request(`${prefix}/session`, { token, cleanup: true });
    const user = parseUser(session?.user);
    if (!record.user || user.id !== record.user.id || user.email !== record.email || !Number.isSafeInteger(expiry(session.expiresAt)) || expiry(session.expiresAt) <= now()) throw problem("cleanup-required");
    const { data } = await request(`${prefix}/billing-accounts`, { token, cleanup: true });
    if (!Array.isArray(data?.accounts) || !data.accounts.some(account => account.id === record.accountId && account.kind === "personal" && account.organizationId === null && account.canManage === true)) throw problem("cleanup-required");
  }
  async function cleanup(runtimeStopped = true, preserveRecovery = false) {
    if (blocked) return false;
    if (!record) return runtimeStopped;
    record.phase = "cleanup";
    try { await save(); } catch {}
    try {
      if (record.recovery) {
        if (!record.recovery.verified) { if (!await endRecoverySession()) throw problem("cleanup-required"); }
        else try { await verifyRecoverySession(); }
        catch (error) { await endRecoverySession(); throw error; }
      }
      const managementToken = record.recovery?.bearer ?? record.bearer;
      const operation = record.operation;
      if (operation && !record.keyRevoked && expiry(operation.expiresAt) > now()) {
        if (!operation.keyId) {
          let response;
          try { response = await request(`${accountPath()}/operations/${operation.operationId}`, { token: managementToken, cleanup: true }); }
          catch (error) {
            if (error?.status !== 404) throw error;
            response = await request(`${accountPath()}/keys`, { method: "POST", body: { ...operation, keyId: undefined }, token: managementToken, cleanup: true });
          }
          const result = response.data?.operation;
          if (result?.id !== operation.operationId || result.kind !== "create_key") throw problem("cleanup-required");
          if (result.status === "failed") record.keyRevoked = true;
          else if (result.status === "succeeded" && uuid.test(result.keyId)) operation.keyId = result.keyId;
          else throw problem("cleanup-required");
        }
        if (!record.keyRevoked) {
          const { data } = await request(`${accountPath()}/keys/${operation.keyId}`, { method: "DELETE", token: managementToken, cleanup: true });
          if (data?.status !== "revoked") throw problem("cleanup-required");
          record.keyRevoked = true;
        }
      }
      if (!record.sessionEnded) {
        try { await request("/api/auth/sign-out", { method: "POST", body: {}, token: record.bearer, cleanup: true }); }
        catch (error) { if (error?.status !== 401) throw error; }
        record.sessionEnded = true;
      }
      if (!runtimeStopped) throw problem("cleanup-required");
      if (preserveRecovery) return true;
      if (!await endRecoverySession()) throw problem("cleanup-required");
      try { await store.write(null); } catch { throw problem("storage-unavailable"); }
      record = null;
      return true;
    } catch {
      try { await save(); } catch {}
      return false;
    }
  }
  function publicAccount(wallet, models = [], ready = false, issue) {
    return { status: "signed-in", email: record.email, user: copy(record.user), ...(wallet ? { wallet } : {}), models: [...models], modelsReady: ready, ...(issue ? { problem: issue } : {}) };
  }
  async function modelsUnavailable(wallet, models, stamp, issue = "models-unavailable") {
    if (!await fence()) throw problem("models-unavailable");
    check(stamp);
    return publish(publicAccount(wallet, models, false, issue), stamp);
  }
  async function pages(route, stamp, inspect) {
    const cursors = new Set(); let cursor;
    for (let page = 0; page < 100; page++) {
      const { data } = await request(`${accountPath()}${route}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { token: record.bearer }); check(stamp);
      if (data?.status !== "ready" || !Array.isArray(data.items)) throw problem("models-unavailable");
      const result = inspect(data.items); if (result !== undefined) return result;
      if (data.nextCursor === null) return undefined;
      if (!text(data.nextCursor, 1024) || cursors.has(data.nextCursor)) throw problem("models-unavailable");
      cursor = data.nextCursor; cursors.add(cursor);
    }
    throw problem("models-unavailable");
  }
  async function synchronize(stamp) {
    check(stamp);
    if (!record || record.phase === "cleanup") {
      if (!await fence()) throw problem("models-unavailable"); check(stamp);
      if (record && !await cleanup()) return publish(cleanupState(), stamp);
      return publish({ status: "signed-out", models: [], modelsReady: false }, stamp);
    }
    const { data: session } = await request(`${prefix}/session`, { token: record.bearer }); check(stamp);
    const user = parseUser(session?.user), sessionExpiresAt = expiry(session.expiresAt);
    if (user.email !== record.email || (record.user && record.user.id !== user.id) || !Number.isSafeInteger(sessionExpiresAt) || sessionExpiresAt <= now()) throw failed(401);
    record.user = user; record.sessionExpiresAt = Math.min(sessionExpiresAt, record.sessionExpiresAt || sessionExpiresAt);
    const { data: accounts } = await request(`${prefix}/billing-accounts`, { token: record.bearer }); check(stamp);
    if (!Array.isArray(accounts?.accounts)) throw problem("models-unavailable");
    const personal = accounts.accounts.find(account => account.kind === "personal" && account.organizationId === null && account.canManage === true && uuid.test(account.id));
    if (!personal || (record.accountId && record.accountId !== personal.id)) throw failed(401);
    record.accountId = personal.id;
    let wallet = parseWallet((await request(accountPath(), { token: record.bearer })).data, record.accountId); check(stamp);
    if (wallet.status === "inactive" || wallet.status === "activating") {
      await request(`${accountPath()}/activate`, { method: "POST", body: {}, token: record.bearer }); check(stamp);
      wallet = parseWallet((await request(accountPath(), { token: record.bearer })).data, record.accountId); check(stamp);
    }
    await save(); check(stamp);
    if (wallet.status !== "ready") return modelsUnavailable(wallet, [], stamp);
    const remaining = BigInt(wallet.quota.remaining.split(".")[0]);
    if (remaining < 1n) return modelsUnavailable(wallet, [], stamp, "insufficient-quota");
    const { data: catalog } = await request(`${accountPath()}/models?limit=50`, { token: record.bearer }); check(stamp);
    if (catalog?.status !== "ready" || !Array.isArray(catalog.items)) throw problem("models-unavailable");
    const models = [...new Set(catalog.items.map(item => item?.id).filter(id => typeof id === "string" && modelName.test(id) && !id.includes("::")))].slice(0, 50);
    if (!models.length) return modelsUnavailable(wallet, [], stamp);
    if (!record.operation) {
      let name = `MoMo ${text(deviceName, 100) ? deviceName : "desktop"}`;
      while (Buffer.byteLength(name) > 50) name = Array.from(name).slice(0, -1).join("");
      const ends = Math.floor(Math.min(record.sessionExpiresAt, now() + week) / 1000) * 1000;
      if (ends <= now()) throw failed(401);
      record.operation = { operationId: randomUUID(), name, models, expiresAt: new Date(ends).toISOString(), quota: "2147483647", keyId: null };
      await save(); check(stamp);
    }
    const operation = record.operation;
    if (expiry(operation.expiresAt) <= now()) throw failed(401);
    if (!record.key) {
      const input = { operationId: operation.operationId, name: operation.name, models: operation.models, expiresAt: operation.expiresAt, quota: operation.quota };
      const { data } = await request(`${accountPath()}/keys`, { method: "POST", body: input, token: record.bearer }); check(stamp);
      const result = data?.operation;
      if (result?.id !== operation.operationId || result.kind !== "create_key" || !["pending", "succeeded", "failed"].includes(result.status)) throw problem("models-unavailable");
      if (result.status === "pending") return modelsUnavailable(wallet, models, stamp);
      if (result.status === "failed" || !uuid.test(result.keyId)) throw problem("models-unavailable");
      operation.keyId = result.keyId;
      await save(); check(stamp);
      const { data: delivered } = await request(`${accountPath()}/operations/${operation.operationId}/delivery`, { method: "POST", body: {}, token: record.bearer });
      if (delivered?.keyId !== operation.keyId || !secret(delivered.secret) || !Number.isSafeInteger(expiry(delivered.expiresAt)) || expiry(delivered.expiresAt) <= now() || expiry(delivered.expiresAt) > expiry(operation.expiresAt)) throw problem("models-unavailable");
      record.key = { keyId: operation.keyId, secret: delivered.secret, expiresAt: expiry(operation.expiresAt), models: [...operation.models] };
      await save(); check(stamp);
    }
    const key = record.key;
    if (key.expiresAt <= now()) throw failed(401);
    const remote = await pages("/keys", stamp, items => items.find(item => item?.id === key.keyId));
    if (!remote || remote.status !== "active" || expiry(remote.expiresAt) !== key.expiresAt || !modelsList(remote.models) ||
        [...remote.models].sort().join("\0") !== [...key.models].sort().join("\0") || !decimal.test(remote.remainingQuota) || BigInt(remote.remainingQuota.split(".")[0]) < 1n) {
      if (remote?.status === "revoked" || expiry(remote?.expiresAt) <= now()) record.keyRevoked = true;
      throw failed(401);
    }
    if (!record.acknowledged) {
      await request(`${accountPath()}/operations/${operation.operationId}/acknowledge`, { method: "POST", body: {}, token: record.bearer }); check(stamp);
      record.acknowledged = true; await save(); check(stamp);
    }
    const allowed = key.models.filter(id => models.includes(id));
    if (!allowed.length) throw problem("models-unavailable");
    const connection = { origin, relayOrigin, userId: user.id, email: user.email, accountId: record.accountId, keyId: key.keyId, apiKey: key.secret, expiresAt: Math.min(key.expiresAt, record.sessionExpiresAt), models: allowed };
    if (!await apply(connection, stamp)) throw stale;
    check(stamp); record.phase = "ready"; await save(); check(stamp);
    return publish(publicAccount(wallet, allowed, true), stamp);
  }
  async function actionFailure(error, stamp, verify = false) {
    if (error === stale || !current(stamp)) return snapshot();
    const stopped = record ? await fence() : true;
    if (!current(stamp)) return snapshot();
    if (!record && ["invalid-credentials", "invalid-password", "invalid-username", "username-taken", "operation-conflict", "account-exists", "wrong-code", "additional-verification-required"].includes(error?.problem)) {
      return publish({ status: state.status === "email-sent" ? "email-sent" : "signed-out", ...(state.email ? { email: state.email } : {}), models: [], modelsReady: false, problem: error.problem }, stamp);
    }
    if (error?.problem === "storage-unavailable" || error?.status === 401) {
      const cleaned = await cleanup(stopped);
      if (!current(stamp)) return snapshot();
      return publish(cleaned ? { status: "signed-out", models: [], modelsReady: false, problem: error?.problem === "storage-unavailable" ? "storage-unavailable" : "models-unavailable" } : cleanupState(), stamp);
    }
    if (!stopped) {
      await cleanup(false);
      return publish(cleanupState(), stamp);
    }
    const issue = error?.problem === "rate-limited" ? "rate-limited" : verify && error?.status === 400 ? "wrong-code" : record?.user ? "models-unavailable" : "unavailable";
    const next = record?.user ? publicAccount(state.wallet, state.models, false, issue) : { status: state.email ? "email-sent" : "signed-out", ...(state.email ? { email: state.email } : {}), models: [], modelsReady: false, problem: issue };
    if (issue === "rate-limited" && Number.isSafeInteger(error.retryAt)) next.retryAt = error.retryAt;
    return publish(next, stamp);
  }
  const refresh = () => {
    if (closed) return Promise.resolve(snapshot());
    if (!record && state.status === "email-sent") return Promise.resolve(snapshot());
    if (state.status === "connecting") return tail.then(snapshot);
    if (refreshing) return refreshing;
    const stamp = generation;
    const task = enqueue(async () => {
      try { await load(); check(stamp); return await synchronize(stamp); }
      catch (error) { if (blocked) return publish({ status: "signed-out", models: [], modelsReady: false, problem: "cleanup-required" }, stamp); return actionFailure(error, stamp); }
    });
    refreshing = task;
    void task.finally(() => { if (refreshing === task) refreshing = undefined; }).catch(() => {});
    return task;
  };
  const stop = () => {
    if (closed) return Promise.resolve(snapshot());
    const stamp = reset(), stopped = fence();
    publish({ status: "signed-out", models: [], modelsReady: false }, stamp);
    return enqueue(async () => {
      try { await load(); check(stamp); const cleaned = await cleanup(await stopped); return publish(cleaned ? { status: "signed-out", models: [], modelsReady: false } : cleanupState(), stamp); }
      catch (error) { return actionFailure(error, stamp); }
    });
  };
  async function connectAuthenticated(path, body, stamp, email) {
    const { headers } = await request(path, { method: "POST", body });
    const bearer = headers.get("set-auth-token"); if (!secret(bearer)) throw problem("unavailable");
    return connectBearer(bearer, stamp, email);
  }
  async function connectBearer(bearer, stamp, email) {
    record = { version: 1, origin, relayOrigin, bearer, email, user: null, sessionExpiresAt: 0, accountId: null, operation: null, key: null, acknowledged: false, keyRevoked: false, sessionEnded: false, phase: current(stamp) ? "connecting" : "cleanup" };
    await save(); check(stamp);
    return synchronize(stamp);
  }
  function passwordAction(kind, input) {
    if (closed) return Promise.resolve(snapshot());
    if (typeof input?.email !== "string" || input.email.trim().length > 50 || !emailAddress(input.email.trim())) return Promise.resolve(publish({ ...state, problem: "invalid-email" }));
    if (kind === "register" && !validUsername(input.username)) return Promise.resolve(publish({ ...state, problem: "invalid-username" }));
    if (!validPassword(input.password)) return Promise.resolve(publish({ ...state, problem: "invalid-password" }));
    if (kind !== "sign-in" && (typeof input.code !== "string" || !/^\d{8}$/.test(input.code))) return Promise.resolve(publish({ ...state, problem: "wrong-code" }));
    const email = input.email.trim().toLowerCase(), stamp = reset(), stopped = fence();
    publish({ status: "connecting", email, models: [], modelsReady: false }, stamp);
    return enqueue(async () => {
      try {
        await load(); check(stamp);
        const runtimeStopped = await stopped;
        if (blocked) return publish(cleanupState(), stamp);
        if (!await cleanup(runtimeStopped)) {
          check(stamp);
          if (kind !== "sign-in" || !runtimeStopped || record?.email !== email || !record?.user || !record?.accountId || record.recovery) return publish(cleanupState(), stamp);
          try {
            const { headers } = await request("/api/auth/momo-password/sign-in", { method: "POST", body: { email, password: input.password } });
            const bearer = headers.get("set-auth-token"); if (!secret(bearer)) throw problem("unavailable");
            record.recovery = { bearer, verified: false }; await save(); check(stamp);
            await verifyRecoverySession(); check(stamp); record.recovery.verified = true; await save(); check(stamp);
            if (!await cleanup(runtimeStopped, true)) return publish(cleanupState(), stamp);
            check(stamp); return await connectBearer(bearer, stamp, email);
          } catch (error) {
            if (error === stale || !current(stamp)) return snapshot();
            await endRecoverySession();
            return publish(cleanupState(error?.problem === "invalid-credentials" ? "invalid-credentials" : "cleanup-required"), stamp);
          }
        }
        check(stamp);
        const body = { email, password: input.password, ...(kind === "sign-in" ? {} : { otp: input.code }), ...(kind === "register" ? { username: input.username.trim() } : {}) };
        if (kind === "reset") {
          await request("/api/auth/momo-password/reset", { method: "POST", body }); check(stamp);
          return publish({ status: "signed-out", email, models: [], modelsReady: false }, stamp);
        }
        return await connectAuthenticated(`/api/auth/momo-password/${kind}`, body, stamp, email);
      } catch (error) { return actionFailure(error, stamp); }
    });
  }
  return {
    state: snapshot,
    signIn: (email, password) => passwordAction("sign-in", { email, password }),
    register: input => passwordAction("register", input),
    resetPassword: input => passwordAction("reset", input),
    sendPasswordCode(input, purpose) {
      if (closed) return Promise.resolve(snapshot());
      if (typeof input !== "string" || input.trim().length > 50 || !emailAddress(input.trim())) return Promise.resolve(publish({ ...state, problem: "invalid-email" }));
      if (purpose !== "register" && purpose !== "reset") return Promise.resolve(publish({ ...state, problem: "unavailable" }));
      const email = input.trim().toLowerCase(), stamp = reset(), stopped = fence();
      return enqueue(async () => {
        try {
          await load(); check(stamp);
          if (blocked || !await cleanup(await stopped)) return publish(cleanupState(), stamp);
          check(stamp);
          await request("/api/auth/momo-password/send-code", { method: "POST", body: { email, purpose } }); check(stamp);
          return publish({ status: "email-sent", email, models: [], modelsReady: false }, stamp);
        } catch (error) { return actionFailure(error, stamp); }
      });
    },
    sendCode(input) {
      if (closed) return Promise.resolve(snapshot());
      if (typeof input !== "string" || !emailAddress(input.trim())) return Promise.resolve(publish({ ...state, problem: "invalid-email" }));
      const email = input.trim().toLowerCase(), stamp = reset(), stopped = fence();
      return enqueue(async () => {
        try {
          await load(); check(stamp);
          if (blocked || !await cleanup(await stopped)) return publish(cleanupState(), stamp);
          check(stamp);
          await request("/api/auth/email-otp/send-verification-otp", { method: "POST", body: { email, type: "sign-in" } }); check(stamp);
          return publish({ status: "email-sent", email, models: [], modelsReady: false }, stamp);
        } catch (error) { return actionFailure(error, stamp); }
      });
    },
    verify(code) {
      if (closed || state.status !== "email-sent") return Promise.resolve(snapshot());
      if (typeof code !== "string" || !/^\d{8}$/.test(code)) return Promise.resolve(publish({ ...state, problem: "wrong-code" }));
      const stamp = generation, email = state.email;
      publish({ status: "connecting", email, models: [], modelsReady: false }, stamp);
      return enqueue(async () => {
        try {
          check(stamp);
          return await connectAuthenticated("/api/auth/sign-in/email-otp", { email, otp: code }, stamp, email);
        } catch (error) { return actionFailure(error, stamp, true); }
      });
    },
    renameUsername(input, currentPassword) {
      if (closed) return Promise.resolve(snapshot());
      if (!validUsername(input)) return Promise.resolve(publish({ ...state, problem: "invalid-username" }));
      if (!validPassword(currentPassword)) return Promise.resolve(publish({ ...state, problem: "invalid-password" }));
      if (state.status !== "signed-in" || !record?.user || !secret(record.bearer)) return Promise.resolve(publish({ ...state, problem: "unavailable" }));
      const username = input.trim(), stamp = generation;
      return enqueue(async () => {
        let accepted = false;
        try {
          await load(); check(stamp);
          if (!record?.user || record.phase === "cleanup") throw problem("unavailable");
          await request(`${prefix}/account/username`, { method: "POST", body: { username, currentPassword }, token: record.bearer }); check(stamp);
          accepted = true;
          return await synchronize(stamp);
        } catch (error) {
          if (error === stale || !current(stamp)) return snapshot();
          if (accepted || (error?.status === 401 && error?.problem !== "invalid-credentials")) return actionFailure(error, stamp);
          const issue = ["invalid-credentials", "invalid-username", "username-taken", "additional-verification-required", "rate-limited"].includes(error?.problem)
            ? error.problem : "unavailable";
          return publish({ ...state, problem: issue }, stamp);
        }
      });
    },
    cancel: stop,
    refresh,
    signOut: stop,
    start() {
      if (!started && !closed) {
        started = true;
        starting = refresh(); timer = setInterval(() => { void refresh(); }, 60_000); timer.unref?.();
        const first = starting;
        void first.finally(() => { if (starting === first) starting = undefined; }).catch(() => {});
        return first;
      }
      return starting ?? Promise.resolve(snapshot());
    },
    async close() {
      if (closed) return snapshot();
      clearInterval(timer); reset(); closed = true; state = { ...state, modelsReady: false };
      const stopped = fence(); await tail; await stopped;
      return snapshot();
    },
  };
}
