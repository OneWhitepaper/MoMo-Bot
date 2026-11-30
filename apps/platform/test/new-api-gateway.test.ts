import assert from "node:assert/strict";
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { test } from "node:test";
import { createNewApiGateway, NewApiGatewayError } from "../src/new-api-gateway.ts";

const serviceCredential = "synthetic-management-service-identity";
const wallet = { external_account_id: "acct-one", wallet_id: "9007199254740999", quota: "0", used_quota: "9007199254741999", quota_per_unit: "500000.25", quota_source: "native_cache", used_quota_source: "persisted" };
const key = {
  key_id: "9", external_account_id: "acct-one", name: "Example", models: ["fake-model"], created_at: 1795212000,
  expires_at: 1795218000, remaining_quota: "123", used_quota: "0", quota_source: "native_cache", used_quota_source: "native_cache", status: "active",
};

async function fixture(t: { after: (cleanup: () => Promise<void>) => void }, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) {
  const server = createServer((req, res) => void Promise.resolve(handler(req, res)).catch(err => res.destroy(err as Error)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}

test("adapts the private v1 contract and keeps metadata separate from delivery", async t => {
  const requests: Array<{ method?: string; url?: string; body?: unknown }> = [];
  const origin = await fixture(t, async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${serviceCredential}`);
    let text = "";
    for await (const chunk of req) text += String(chunk);
    const body: unknown = text ? JSON.parse(text) : undefined;
    requests.push({ method: req.method, url: req.url, body });
    if (req.method === "POST") assert.equal(req.headers["content-type"], "application/json");
    if (req.url?.includes("/models?")) return json(res, 200, { items: [{ id: "fake-model" }], next_cursor: "" });
    if (req.url?.includes("/usage?")) return json(res, 200, {
      items: [{ id: "1795212111:req-7", model: "fake-model", created_at: 1795212111, quota: "9007199254740399", prompt_tokens: 19, completion_tokens: 11, request_id: "req-7" }],
      next_cursor: "more-usage",
    });
    if (req.url?.includes("/keys?")) return json(res, 200, { items: [key], next_cursor: "" });
    if (req.url?.endsWith("/keys")) return json(res, 200, { ...key, secret: "sk-unexpected" });
    if (req.url?.endsWith("/operation-two")) return json(res, 200, {
      operation_id: "operation-two", kind: "key_create", status: "succeeded", external_account_id: "acct-one", resource_id: "9",
      ciphertext: "synthetic-must-not-escape", secret: "sk-unexpected",
    });
    if (req.url?.endsWith("/delivery")) return json(res, 200, { key_id: "9", secret: "sk-example", expires_at: 1795212300 });
    if (req.url?.endsWith("/acknowledge")) { res.writeHead(204).end(); return; }
    if (req.method === "DELETE") return json(res, 200, { ...key, status: "revoked" });
    json(res, 200, wallet);
  });
  const gateway = createNewApiGateway({ origin, serviceCredential });
  const created = await gateway.createAccount("operation-one", "acct-one");
  assert.deepEqual(created, { externalAccountId: "acct-one", walletId: "9007199254740999", quota: "0", usedQuota: "9007199254741999", quotaPerUnit: "500000.25", quotaSource: "native_cache", usedQuotaSource: "persisted" });
  assert.deepEqual(await gateway.readAccount("acct-one"), created);
  assert.deepEqual(await gateway.listModels("acct-one", { limit: 37, cursor: "opaque +/=?&" }), { items: [{ id: "fake-model" }], nextCursor: null });
  const createdKey = await gateway.createKey("acct-one", { operationId: "operation-two", creatorId: "creator-one", name: "Example", models: ["fake-model"],
    expiresAt: 1795218000, quota: "123", replacesKeyId: "8" });
  assert.equal(createdKey.keyId, "9");
  assert.equal(createdKey.quotaSource, "native_cache");
  assert.equal(createdKey.usedQuotaSource, "native_cache");
  assert(!("secret" in createdKey));
  assert.deepEqual(await gateway.listKeys("acct-one"), { items: [createdKey], nextCursor: null });
  assert.deepEqual(await gateway.readOperation("operation-two"), { operationId: "operation-two", kind: "key_create", status: "succeeded", externalAccountId: "acct-one", resourceId: "9" });
  assert.deepEqual(await gateway.deliverKey("operation-two", "creator-one"), { keyId: "9", secret: "sk-example", expiresAt: 1795212300 });
  await gateway.acknowledgeKey("operation-two", "creator-one");
  assert.equal((await gateway.revokeKey("acct-one", "9")).status, "revoked");
  assert.deepEqual(await gateway.listUsage("acct-one"), {
    items: [{ id: "1795212111:req-7", model: "fake-model", createdAt: 1795212111, quota: "9007199254740399", promptTokens: 19, completionTokens: 11, requestId: "req-7" }], nextCursor: "more-usage",
  });
  const prefix = "/internal/momo/v1";
  assert.deepEqual(requests.map(v => [v.method, v.url?.slice(prefix.length), v.body]), [
    ["POST", "/accounts", { operation_id: "operation-one", external_account_id: "acct-one" }],
    ["GET", "/accounts/acct-one", undefined],
    ["GET", "/accounts/acct-one/models?limit=37&cursor=opaque+%2B%2F%3D%3F%26", undefined],
    ["POST", "/accounts/acct-one/keys", { operation_id: "operation-two", creator_id: "creator-one", name: "Example", models: ["fake-model"],
      expires_at: 1795218000, quota: "123", replaces_key_id: "8" }],
    ["GET", "/accounts/acct-one/keys?limit=50", undefined],
    ["GET", "/operations/operation-two", undefined],
    ["POST", "/operations/operation-two/delivery", { creator_id: "creator-one" }],
    ["POST", "/operations/operation-two/acknowledge", { creator_id: "creator-one" }],
    ["DELETE", "/accounts/acct-one/keys/9", undefined],
    ["GET", "/accounts/acct-one/usage?limit=50", undefined],
  ]);
});

const gatewayError = (code: string) => (error: unknown) => error instanceof NewApiGatewayError && error.code === code && error.message === code;

test("distinguishes absence, unknown writes and retryable revocation; never exposes upstream errors", async t => {
  const requests: string[] = [];
  const origin = await fixture(t, (req, res) => {
    requests.push(req.url ?? "");
    if (req.method === "POST" && req.url?.endsWith("/accounts")) return void req.socket.destroy();
    if (req.url?.endsWith("/missing-operation")) return json(res, 404, { error: { code: "not_found", message: "synthetic-secret" } });
    if (req.url?.endsWith("/conflict")) return json(res, 409, { error: { code: "operation_conflict" } });
    if (req.url?.endsWith("/key-limit")) return json(res, 409, { error: { code: "key_limit_reached" } });
    if (req.method === "DELETE" && req.url?.endsWith("/9")) return json(res, 503, { error: { code: "revocation_pending" } });
    if (req.method === "DELETE" && req.url?.endsWith("/8")) return json(res, 200, { ...key, key_id: "8", status: "revocation_pending" });
    if (req.url?.includes("/usage?")) return json(res, 503, { error: { code: "usage_unavailable", message: "synthetic-secret" } });
    if (req.url?.endsWith("/missing-quota-source")) return json(res, 200, { ...wallet, external_account_id: "missing-quota-source", quota_source: undefined });
    if (req.url?.endsWith("/wrong-account")) return json(res, 200, wallet);
    if (req.url?.endsWith("/acct-one")) return json(res, 200, { ...wallet, quota: Number(wallet.used_quota) });
    return json(res, 503, { error: { code: "fake-secret-value" } });
  });
  const gateway = createNewApiGateway({ origin, serviceCredential });
  await assert.rejects(gateway.createAccount("unknown-write", "acct-one"), gatewayError("unavailable"));
  assert.equal(requests.length, 1);
  assert.equal(await gateway.readOperation("missing-operation"), null);
  await assert.rejects(gateway.readOperation("conflict"), gatewayError("operation_conflict"));
  await assert.rejects(gateway.readOperation("key-limit"), gatewayError("key_limit_reached"));
  await assert.rejects(gateway.revokeKey("acct-one", "9"), gatewayError("revocation_pending"));
  await assert.rejects(gateway.revokeKey("acct-one", "8"), gatewayError("unavailable"));
  await assert.rejects(gateway.listUsage("acct-one"), gatewayError("usage_unavailable"));
  await assert.rejects(gateway.readAccount("missing-quota-source"), gatewayError("unavailable"));
  await assert.rejects(gateway.readAccount("wrong-account"), gatewayError("unavailable"));
  await assert.rejects(gateway.readAccount("acct-one"), gatewayError("unavailable"));
  await assert.rejects(gateway.readAccount("upstream-error"), gatewayError("unavailable"));
});

test("requires a secure origin and never follows redirects or leaks credentials", async t => {
  for (const origin of ["http://gateway.example", "https://example.invalid/path", "https://user:pass@example.invalid", "https://example.invalid?param=1"]) {
    assert.throws(() => createNewApiGateway({ origin, serviceCredential }), /gateway origin/i);
  }
  assert.throws(() => createNewApiGateway({ origin: "https://example.invalid", serviceCredential: "break\r\nheader" }), /credential/i);
  let redirected = false;
  const origin = await fixture(t, (req, res) => {
    if (req.url === "/destination") { redirected = true; return json(res, 200, wallet); }
    res.writeHead(302, { Location: "/destination" }).end();
  });
  const gateway = createNewApiGateway({ origin, serviceCredential });
  await assert.rejects(gateway.readAccount("acct-one"), gatewayError("unavailable"));
  assert.equal(redirected, false);
});

test("bounds a stalled response and rejects oversized or malformed wire data", async t => {
  const origin = await fixture(t, (req, res) => {
    if (req.url?.endsWith("/timeout")) return;
    if (req.url?.endsWith("/large")) return json(res, 200, { field: "*".repeat(1024 * 1024 + 1) });
    if (req.url?.endsWith("/broken")) { res.writeHead(200, { "Content-Type": "application/json" }).end("{not-json"); return; }
    json(res, 200, { ...wallet, external_account_id: "bad-ratio", quota_per_unit: "0.00" });
  });
  const gateway = createNewApiGateway({ origin, serviceCredential });
  const timeBound = createNewApiGateway({ origin, serviceCredential, timeoutMs: 100 });
  await assert.rejects(timeBound.readAccount("timeout"), gatewayError("unavailable"));
  await assert.rejects(gateway.readOperation("timeout", AbortSignal.timeout(100)), gatewayError("unavailable"));
  for (const account of ["large", "broken", "bad-ratio"]) {
    await assert.rejects(gateway.readAccount(account), gatewayError("unavailable"));
  }
});

test("native password verification uses its own origin and preserves encrypted login and challenges", async t => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let result: unknown = { success: true, data: { access_token: "synthetic-session-token", token_type: "Bearer", user: { id: 7, email: "fixture@example.test", status: 1 } } };
  let status = 200;
  const managementOrigin = await fixture(t, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${serviceCredential}`);
    json(res, 200, { external_account_id: "acct-one", wallet_id: "7", email: "fixture@example.test" });
  });
  const relayOrigin = await fixture(t, async (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    if (req.url === "/api/user/login/encryption-key") return json(res, 200, { success: true, data: { enabled: true, kid: "fixture-key", public_key: publicKey.export({ type: "spki", format: "pem" }) } });
    assert.equal(req.url, "/api/user/login");
    let text = ""; for await (const chunk of req) text += String(chunk);
    const body = JSON.parse(text);
    assert.equal(body.password, undefined);
    assert.equal(body.username, "fixture@example.test");
    assert.equal(body.encryption_key_id, "fixture-key");
    assert.equal(privateDecrypt({ key: privateKey, oaepHash: "sha256", padding: constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(body.password_encrypted, "base64")).toString(), "synthetic-password");
    json(res, status, result);
  });
  const gateway = createNewApiGateway({ origin: managementOrigin, serviceCredential, relayOrigin });
  assert.deepEqual(await gateway.readIdentity("acct-one"), { externalAccountId: "acct-one", walletId: "7", email: "fixture@example.test" });
  assert.deepEqual(await gateway.nativeSignIn("fixture@example.test", "synthetic-password"), { id: "7", email: "fixture@example.test" });
  result = { success: true, data: { require_2fa: true } };
  await assert.rejects(gateway.nativeSignIn("fixture@example.test", "synthetic-password"), gatewayError("additional_verification_required"));
  result = { success: false, message: "synthetic-sensitive-message" };
  await assert.rejects(gateway.nativeSignIn("fixture@example.test", "synthetic-password"), gatewayError("invalid_credentials"));
  status = 429;
  await assert.rejects(gateway.nativeSignIn("fixture@example.test", "synthetic-password"), gatewayError("rate_limited"));
  await assert.rejects(createNewApiGateway({ origin: managementOrigin, serviceCredential }).nativeSignIn("fixture@example.test", "synthetic-password"), gatewayError("unavailable"));
});

test("native login classifies explicit challenges separately from unknown responses and HTTP failures", async t => {
  const session = { access_token: "synthetic-session-token", token_type: "Bearer", user: { id: 7, email: "fixture@example.test", status: 1 } };
  let status = 200, encryptionStatus = 200;
  let result: unknown;
  const origin = await fixture(t, (req, res) => {
    if (req.url === "/api/user/login/encryption-key") return json(res, encryptionStatus, { success: true, data: { enabled: false } });
    json(res, status, result);
  });
  const gateway = createNewApiGateway({ origin, serviceCredential, relayOrigin: origin });
  for (const [name, data] of [
    ["current", { require_verification: true }],
    ["legacy", { require_2fa: true }],
    ["current with mixed session fields", { ...session, require_verification: true, require_2fa: "unknown" }],
    ["legacy with mixed session fields", { ...session, require_2fa: true, require_verification: "unknown" }],
  ] as const) await t.test(`requires completion of ${name} challenge`, async () => {
    result = { success: true, data };
    await assert.rejects(gateway.nativeSignIn("fixture@example.test", "synthetic-password"), gatewayError("additional_verification_required"));
  });
  for (const data of [{}, null, { require_verification: false }, { require_2fa: "true" }, { ...session, token_type: "unknown" }, { ...session, user: { ...session.user, email: "" } }]) {
    await t.test("rejects an unrecognized success response as unavailable", async () => {
      result = { success: true, data };
      await assert.rejects(gateway.nativeSignIn("fixture@example.test", "synthetic-password"), gatewayError("unavailable"));
    });
  }
  for (const [responseStatus, error] of [[400, "unavailable"], [401, "invalid_credentials"], [403, "unavailable"], [404, "unavailable"], [429, "rate_limited"], [500, "unavailable"], [503, "unavailable"]] as const) {
    for (const phase of ["encryption", "login"] as const) await t.test(`${phase} HTTP ${responseStatus} is ${error}`, async () => {
      status = phase === "login" ? responseStatus : 200;
      encryptionStatus = phase === "encryption" ? responseStatus : 200;
      result = { success: false, message: "synthetic-sensitive-message" };
      await assert.rejects(gateway.nativeSignIn("fixture@example.test", "synthetic-password"), gatewayError(error));
    });
  }
});

test("managed identity registers, resets and renames usernames with purpose-specific payloads", async t => {
  const identity = { external_account_id: "acct-one", wallet_id: "7", email: "fixture@example.test", username: "MoMoFixture" };
  const requests: unknown[] = [];
  let status = 200, response: unknown = identity;
  const origin = await fixture(t, async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${serviceCredential}`);
    if (req.method === "PUT") {
      let body = ""; for await (const chunk of req) body += String(chunk);
      requests.push(JSON.parse(body));
    }
    json(res, status, response);
  });
  const gateway = createNewApiGateway({ origin, serviceCredential });
  assert.deepEqual(await gateway.readIdentity("acct-one"), { externalAccountId: "acct-one", walletId: "7", email: "fixture@example.test", username: "MoMoFixture" });
  await gateway.updateIdentity("acct-one", { operationId: "register-one", email: identity.email, password: "synthetic-password", purpose: "register", username: "MoMoFixture" });
  await gateway.updateIdentity("acct-one", { operationId: "reset-one", email: identity.email, password: "synthetic-password-two", purpose: "reset" });
  await gateway.updateIdentity("acct-one", { operationId: "rename-one", purpose: "rename", username: "RepairedName" });
  assert.deepEqual(requests, [
    { operation_id: "register-one", email: identity.email, password: "synthetic-password", purpose: "register", username: "MoMoFixture" },
    { operation_id: "reset-one", email: identity.email, password: "synthetic-password-two", purpose: "reset" },
    { operation_id: "rename-one", purpose: "rename", username: "RepairedName" },
  ]);
  status = 409; response = { error: { code: "username_conflict" } };
  await assert.rejects(gateway.updateIdentity("acct-one", { operationId: "register-two", email: identity.email, password: "synthetic-password", purpose: "register", username: "MoMoFixture" }), gatewayError("username_conflict"));
  status = 400; response = { error: { code: "invalid_username" } };
  await assert.rejects(gateway.updateIdentity("acct-one", { operationId: "register-three", email: identity.email, password: "synthetic-password", purpose: "register", username: "bad-name" }), gatewayError("invalid_username"));
});
