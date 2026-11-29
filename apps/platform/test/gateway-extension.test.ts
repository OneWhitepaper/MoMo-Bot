import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import type { BillingAccountsResponse, BillingAccountState, BillingKeyDelivery, BillingKeyPage, BillingOperationResponse, BillingOperationsResponse, BillingUsagePage, OrganizationResponse, PlatformSession } from "@momo/platform-contracts";
import { createManagementGatewayFixture } from "../../../scripts/platform-gateway/management-fixture.mjs";
import { createNewApiGateway } from "../src/new-api-gateway.ts";
import { createPlatformServer } from "../src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";

const binary = process.env.MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY;
const prefix = "/api/platform/v1";
const upstreamPrefix = "/internal/momo/v1";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function start(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server) {
  if (!server.listening) return;
  const stopped = once(server, "close");
  server.close();
  server.closeAllConnections();
  await stopped;
}

function loopbackOrigin(value: string): string {
  const url = new URL(value);
  assert.equal(url.origin, value);
  assert.equal(url.protocol, "http:");
  assert.equal(url.hostname, "127.0.0.1");
  assert.ok(url.port);
  return value;
}

async function eventually<T>(read: () => Promise<T>, expected: (result: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (expected(result)) return result;
    await delay(150);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function firstChatText(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const decoder = new TextDecoder();
  let pending = "";
  for (;;) {
    const { done, value } = await reader.read();
    assert.ok(!done, "Gateway closed before sending a text delta");
    pending += decoder.decode(value, { stream: true });
    assert.ok(pending.length < 65_536, "Expected a complete SSE frame");
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop()!;
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("\n");
      assert.notEqual(data, "[DONE]");
      if (!data) continue;
      const event = JSON.parse(data) as { object?: string; choices?: { finish_reason?: string | null; delta?: { content?: string } }[] };
      if (event.object === "chat.completion.chunk" && event.choices?.some(choice => choice.finish_reason === null && choice.delta?.content === "synthetic response")) return;
    }
  }
}

test("real New API extension: native settle isolation, post-commit response loss, restart and role-loss revoke", {
  skip: binary ? false : "Set MOMO_VERIFY_MANAGEMENT_GATEWAY_BINARY to a locally built gateway extension binary",
  timeout: 120_000,
}, async t => {
  const fixture = await createManagementGatewayFixture({ binary: binary!, signal: t.signal });
  t.after(() => fixture.close());
  const managementOrigin = loopbackOrigin(fixture.managementOrigin);
  const relayOrigin = loopbackOrigin(fixture.relayOrigin);
  assert.notEqual(managementOrigin, relayOrigin);
  const database = await createFixtureDatabase(t.signal);
  t.after(() => database.close());
  const mailbox = createMailbox();
  const config = createTestConfig("http://127.0.0.1:3001");
  const captured = new Map<string, { method: string; url: string }>();
  const count = new Map<string, number>();
  let rejectRevocations = false;
  let revokeFaults = 0;
  let dropNextKeyResponse = false;
  let dropAcknowledgement = false;
  let pausedKey: { reached: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | undefined;
  const proxy = createServer((req, res) => { void (async () => {
    const target = req.url ?? "";
    assert.ok(target.startsWith(`${upstreamPrefix}/`));
    assert.equal(req.headers.authorization, `Bearer ${fixture.serviceCredential}`);
    const method = req.method ?? "GET";
    if (method === "DELETE" && rejectRevocations) {
      revokeFaults++;
      res.writeHead(503, { "content-type": "application/json" }).end('{"error":{"code":"revocation_pending"}}');
      return;
    }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const keyCreate = method === "POST" && target.endsWith("/keys");
    if (keyCreate) {
      const parsed = JSON.parse(body) as { operation_id: string };
      captured.set(parsed.operation_id, { method, url: target });
      count.set(parsed.operation_id, (count.get(parsed.operation_id) ?? 0) + 1);
    }
    const hold = keyCreate ? pausedKey : undefined;
    if (hold) {
      pausedKey = undefined;
      hold.reached.resolve();
      await hold.release.promise;
    }
    const upstream = await fetch(managementOrigin + target, { method, redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${fixture.serviceCredential}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body || undefined });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (keyCreate && dropNextKeyResponse && upstream.status === 200) {
      dropNextKeyResponse = false;
      res.destroy();
      return;
    }
    if (target.endsWith("/acknowledge") && dropAcknowledgement && upstream.status === 204) {
      dropAcknowledgement = false;
      res.destroy();
      return;
    }
    res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" }).end(bytes);
  })().catch(() => res.destroy()); });
  const proxyOrigin = await start(proxy);
  t.after(async () => { pausedKey?.release.resolve(); await close(proxy); });
  const gateway = createNewApiGateway({ origin: proxyOrigin, serviceCredential: fixture.serviceCredential });
  const native = createNewApiGateway({ origin: managementOrigin, serviceCredential: fixture.serviceCredential });
  const platform = () => createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail, managementGateway: gateway });
  let server = platform();
  let api = await start(server);
  t.after(() => close(server));
  const call = (path: string, cookie?: string, method = "GET", body?: unknown) => fetch(api + path, {
    method, redirect: "error", signal: AbortSignal.timeout(12_000),
    headers: { Origin: config.origin, ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(method === "GET" || body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  async function login(email: string) {
    assert.equal((await call("/api/auth/email-otp/send-verification-otp", undefined, "POST", { email, type: "sign-in" })).status, 200);
    const otp = mailbox.messages.find(message => message.to === email)!.text.match(/\b\d{8}\b/)![0];
    const loginResponse = await call("/api/auth/sign-in/email-otp", undefined, "POST", { email, otp });
    assert.equal(loginResponse.status, 200);
    const cookie = loginResponse.headers.getSetCookie().map(header => header.split(";")[0]).join("; ");
    const session = await (await call(`${prefix}/session`, cookie)).json() as PlatformSession;
    return { cookie, userId: session.user.id };
  }
  const tenant = await login("integration-owner@example.test");
  const admin = await login("integration-admin@example.test");
  const organizationResponse = await call(`${prefix}/organizations`, tenant.cookie, "POST", { name: "Isolated management" });
  assert.equal(organizationResponse.status, 201);
  const { organization } = await organizationResponse.json() as OrganizationResponse;
  await database.pool.query("INSERT INTO momo_memberships (organization_id, user_id, role) VALUES ($1, $2, 'admin')", [organization.id, admin.userId]);
  const { accounts } = await (await call(`${prefix}/billing-accounts`, tenant.cookie)).json() as BillingAccountsResponse;
  const personal = accounts.find(account => account.kind === "personal")!;
  const org = accounts.find(account => account.organizationId === organization.id)!;
  const personalPath = `${prefix}/billing-accounts/${personal.id}`;
  const orgPath = `${prefix}/billing-accounts/${org.id}`;
  for (const [wallet, path] of [[personal, personalPath], [org, orgPath]] as const) {
    const active = await call(`${path}/activate`, tenant.cookie, "POST");
    assert.equal(active.status, 200);
    assert.equal(((await active.json() as BillingOperationResponse).operation).status, "succeeded");
    const state = await (await call(path, tenant.cookie)).json() as BillingAccountState;
    assert.equal(state.status, "ready");
    assert.equal(state.quota?.remaining, "0");
    await fixture.fundWallet(wallet.id, "1000000");
  }
  assert.notEqual((await native.readAccount(personal.id)).walletId, (await native.readAccount(org.id)).walletId);
  assert.equal((await call(personalPath, admin.cookie)).status, 404);
  const input = (name: string) => ({ operationId: randomUUID(), name, models: [fixture.modelId], expiresAt: new Date(Date.now() + 180_000).toISOString(), quota: "1000" });
  const personalInput = input("Fixture personal key");
  const personalCreated = await call(`${personalPath}/keys`, tenant.cookie, "POST", personalInput);
  assert.equal(personalCreated.status, 200);
  const orgInput = input("Fixture response recovery key");
  dropNextKeyResponse = true;
  const orgCreated = await call(`${orgPath}/keys`, admin.cookie, "POST", orgInput);
  assert.equal(orgCreated.status, 202);
  assert.equal(dropNextKeyResponse, false);
  assert.equal((await orgCreated.json() as BillingOperationResponse).operation.status, "pending");
  await close(server);
  server = platform();
  api = await start(server);
  async function listedOperation(wallet: string, cookie: string, id: string) {
    const response = await call(`${wallet}/operations`, cookie);
    assert.equal(response.status, 200);
    const operation = (await response.json() as BillingOperationsResponse).operations.find(item => item.id === id);
    assert.ok(operation);
    return operation;
  }
  const orgOperationPath = `${orgPath}/operations/${orgInput.operationId}`;
  const orgOperation = await eventually(async () => (await (await call(orgOperationPath, admin.cookie)).json() as BillingOperationResponse).operation,
    operation => operation?.status === "succeeded", "post-restart operation recovery");
  assert.equal((await native.listKeys(org.id)).items.length, 1);
  assert.ok([...count.values()].every(calls => calls === 1));
  assert.equal(captured.has(orgInput.operationId), false);
  assert.equal((await call(`${orgOperationPath}/delivery`, tenant.cookie, "POST")).status, 404);
  const orgDelivery = await call(`${orgOperationPath}/delivery`, admin.cookie, "POST");
  assert.equal(orgDelivery.status, 200);
  assert.equal(orgDelivery.headers.get("cache-control"), "no-store");
  const orgKey = await orgDelivery.json() as BillingKeyDelivery;
  assert.equal(orgKey.keyId, orgOperation.keyId);
  dropAcknowledgement = true;
  assert.equal((await call(`${orgOperationPath}/acknowledge`, admin.cookie, "POST")).status, 503);
  assert.equal((await call(`${orgOperationPath}/delivery`, admin.cookie, "POST")).status, 410);
  await t.test("list after restart observes a committed acknowledgement whose response was lost", async () => {
    await close(server);
    server = platform();
    api = await start(server);
    assert.equal((await listedOperation(orgPath, admin.cookie, orgInput.operationId)).deliveryStatus, "acknowledged");
  });
  assert.equal((await (await call(orgOperationPath, admin.cookie)).json() as BillingOperationResponse).operation.deliveryStatus, "acknowledged");
  assert.equal((await call(`${orgOperationPath}/acknowledge`, admin.cookie, "POST")).status, 204);
  assert.equal((await call(`${orgOperationPath}/delivery`, admin.cookie, "POST")).status, 410);
  const personalKey = await (await call(`${personalPath}/operations/${personalInput.operationId}/delivery`, tenant.cookie, "POST")).json() as BillingKeyDelivery;
  const relay = (secret: string, stream = false, abort?: AbortSignal) => fetch(`${relayOrigin}/v1/chat/completions`, { method: "POST", redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(8000), ...(abort ? [abort] : [])]),
    headers: { Authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ model: fixture.modelId, messages: [{ role: "user", content: stream ? "fixture-cancel" : "isolated settlement" }], stream }),
  });
  const personalRelay = await relay(personalKey.secret);
  assert.equal(personalRelay.status, 200);
  const personalRequestId = personalRelay.headers.get("x-oneapi-request-id");
  assert.ok(personalRequestId);
  await personalRelay.arrayBuffer();
  const settled = (path: string, cookie: string) => call(`${path}/usage?limit=1`, cookie).then(response => response.json() as Promise<BillingUsagePage>);
  const personalUsage = await eventually(() => settled(personalPath, tenant.cookie), page => page.items.length === 1, "personal consume log");
  assert.deepEqual((await settled(orgPath, admin.cookie)).items, []);
  assert.equal(personalUsage.source, "gateway_settled");
  assert.equal(personalUsage.items[0].requestId, personalRequestId);
  const orgRelay = await relay(orgKey.secret);
  assert.equal(orgRelay.status, 200);
  const orgRequestId = orgRelay.headers.get("x-oneapi-request-id");
  assert.ok(orgRequestId && orgRequestId !== personalRequestId);
  await orgRelay.arrayBuffer();
  const orgUsage = await eventually(() => settled(orgPath, tenant.cookie), page => page.items.length === 1, "organization consume log");
  assert.equal(orgUsage.items[0].requestId, orgRequestId);
  assert.equal((await settled(personalPath, tenant.cookie)).items[0].requestId, personalRequestId);
  for (const [wallet, usage] of [[personal, personalUsage], [org, orgUsage]] as const) {
    assert.ok(BigInt(usage.items[0].quota) > 0n);
    await eventually(() => native.readAccount(wallet.id), value => value.quota === (1_000_000n - BigInt(usage.items[0].quota)).toString(), "wallet balance and usage reconciliation");
  }
  await t.test("a managed key settles a disconnected SSE stream in only its mapped wallet", async t => {
    const orgBefore = await native.readAccount(org.id);
    const personalBefore = await native.readAccount(personal.id);
    const attempts = fixture.upstreamCalls().length;
    const abort = new AbortController();
    const reply = await relay(orgKey.secret, true, abort.signal);
    const requestId = reply.headers.get("x-oneapi-request-id");
    assert.ok(requestId && requestId !== orgRequestId && requestId !== personalRequestId);
    assert.equal(reply.status, 200);
    assert.match(reply.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = reply.body!.getReader();
    try {
      await firstChatText(reader);
      const calls = fixture.upstreamCalls();
      assert.equal(calls.length, attempts + 1);
      const { channel, status, semantic, ...lifecycle } = calls[attempts];
      assert.deepEqual(lifecycle, { path: "/v1/chat/completions", model: fixture.modelId, stream: true, cancelled: true, closed: false, finished: false });
      assert.equal(channel, "backup");
      assert.equal(status, 200);
      assert.equal(semantic.truncated, false);
      assert.equal(semantic.turnCount, 1);
      assert.equal(semantic.turns.length, 1);
      assert.equal(semantic.turns[0].role, "user");
      assert.equal(semantic.turns[0].blocks.length, 1);
      assert.equal(semantic.turns[0].blocks[0].kind, "text");
      assert.deepEqual(semantic.turns[0].blocks[0].value, { bytes: Buffer.byteLength("fixture-cancel"), sha256: createHash("sha256").update("fixture-cancel").digest("hex") });
    } finally {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
    const upstream = await eventually(async () => fixture.upstreamCalls()[attempts], row => row?.closed === true, "cancelled upstream socket to close");
    assert.equal(upstream.finished, false);
    const page = await eventually(async () => (await call(`${orgPath}/usage?limit=10`, tenant.cookie)).json() as Promise<BillingUsagePage>, result => result.items.some(item => item.requestId === requestId), "management consumption record after disconnect");
    assert.equal(page.status, "ready");
    const record = page.items.find(item => item.requestId === requestId)!;
    assert.equal(record.model, fixture.modelId);
    assert.ok(record.inputTokens > 0 && record.outputTokens > 0 && BigInt(record.quota) > 0n);
    assert.deepEqual(page.items.map(item => item.requestId), [requestId, orgRequestId]);
    const remaining = (BigInt(orgBefore.quota) - BigInt(record.quota)).toString();
    const used = (BigInt(orgBefore.usedQuota) + BigInt(record.quota)).toString();
    const orgAfter = await eventually(() => native.readAccount(org.id), row => row.quota === remaining && row.usedQuota === used, "disconnected wallet's native debit");
    assert.equal(1_000_000n - BigInt(orgAfter.quota), page.items.reduce((sum, item) => sum + BigInt(item.quota), 0n));
    assert.deepEqual(await native.readAccount(personal.id), personalBefore);
    assert.deepEqual(await settled(personalPath, tenant.cookie), personalUsage);
    t.diagnostic(JSON.stringify({ fixture: fixture.evidence, requestId, partialQuota: record.quota, inputTokens: record.inputTokens, outputTokens: record.outputTokens, organizationRemaining: orgAfter.quota, personalRemaining: personalBefore.quota, upstreamClosed: upstream.closed, upstreamSentTerminal: upstream.finished }));
  });
  await t.test("disabled consume logging keeps the funded wallet readable but hides unverified usage and CSV", async t => {
    const viewer = await login("logging-fixture@example.test");
    const { accounts: isolatedAccounts } = await (await call(`${prefix}/billing-accounts`, viewer.cookie)).json() as BillingAccountsResponse;
    const isolated = isolatedAccounts.find(account => account.kind === "personal")!;
    const base = `${prefix}/billing-accounts/${isolated.id}`;
    assert.equal((await call(`${base}/activate`, viewer.cookie, "POST")).status, 200);
    await fixture.fundWallet(isolated.id);
    const intent = input("Fixture with consume logging off");
    assert.equal((await call(`${base}/keys`, viewer.cookie, "POST", intent)).status, 200);
    const delivery = await call(`${base}/operations/${intent.operationId}/delivery`, viewer.cookie, "POST");
    assert.equal(delivery.status, 200);
    const key = await delivery.json() as BillingKeyDelivery;
    assert.equal((await call(`${base}/operations/${intent.operationId}/acknowledge`, viewer.cookie, "POST")).status, 204);
    await fixture.setConsumeLogging(false);
    try {
      const result = await relay(key.secret);
      assert.equal(result.status, 200);
      const requestId = result.headers.get("x-oneapi-request-id");
      assert.ok(requestId);
      await result.arrayBuffer();
      const wallet = await eventually(() => native.readAccount(isolated.id), row =>
        BigInt(row.usedQuota) > 0n && 1_000_000n - BigInt(row.quota) === BigInt(row.usedQuota), "settled wallet debit with logging disabled");
      const state = await (await call(base, viewer.cookie)).json() as BillingAccountState;
      assert.equal(state.status, "ready");
      assert.equal(state.quota?.remaining, wallet.quota);
      const page = await settled(base, viewer.cookie);
      assert.equal(page.status, "unavailable");
      assert.equal(page.unavailableReason, "consume_logging_disabled");
      assert.equal(page.quotaPerUnit, null);
      assert.deepEqual(page.items, []);
      assert.equal(page.nextCursor, null);
      const csv = await call(`${base}/usage.csv`, viewer.cookie);
      assert.equal(csv.status, 503);
      assert.equal(csv.headers.get("content-disposition"), null);
      assert.equal((await csv.json() as { error: { code: string } }).error.code, "consume_logging_disabled");
      t.diagnostic(JSON.stringify({ requestId, remainingQuota: wallet.quota, usageStatus: page.status, csvStatus: csv.status }));
    } finally {
      await fixture.setConsumeLogging(true);
    }
    const restored = await settled(base, viewer.cookie);
    assert.equal(restored.status, "ready");
    assert.deepEqual(restored.items, [], "Re-enabling logging cannot recover the skipped row");
  });
  const competing = input("Fixture role-loss key");
  const barrier = { reached: deferred(), release: deferred() };
  pausedKey = barrier;
  t.after(() => barrier.release.resolve());
  dropNextKeyResponse = true;
  const requestInFlight = call(`${orgPath}/keys`, admin.cookie, "POST", competing);
  await barrier.reached.promise;
  rejectRevocations = true;
  assert.equal((await call(`${prefix}/organizations/${organization.id}/members/${admin.userId}`, tenant.cookie, "PATCH", { role: "member" })).status, 204);
  assert.equal((await call(`${orgPath}/keys`, admin.cookie)).status, 403);
  assert.equal((await call(`${orgPath}/operations/${competing.operationId}/delivery`, admin.cookie, "POST")).status, 403);
  barrier.release.resolve();
  assert.equal((await requestInFlight).status, 403);
  assert.equal(dropNextKeyResponse, false);
  await eventually(() => Promise.resolve(revokeFaults), value => value > 0, "retryable revocation attempt");
  assert.equal((await call(`${orgPath}/keys/${orgKey.keyId}`, tenant.cookie, "DELETE")).status, 202);
  const readKeys = () => call(`${orgPath}/keys`, tenant.cookie).then(response => response.json() as Promise<BillingKeyPage>);
  await eventually(readKeys, result => result.items.length === 2 && result.items.every(item => item.status === "revocation_pending"), "both role-loss keys queued for revocation");
  rejectRevocations = false;
  await close(server);
  server = platform();
  api = await start(server);
  await eventually(readKeys, result => result.items.length === 2 && result.items.every(item => item.status === "revoked"), "role-loss revocation after restart");
  assert.equal((await relay(orgKey.secret)).status, 401);
  assert.equal((await relay(personalKey.secret)).status, 200);
  assert.ok([...count.values()].every(calls => calls === 1));
  assert.ok((await native.listKeys(org.id)).items.every(key => key.status === "revoked"));
  await t.test("list never offers the secret after a real undelivered lease expires", async () => {
    const expiresAt = new Date(Math.ceil(Date.now() / 1000) * 1000 + 3000).toISOString();
    const expiringInput = { ...input("Fixture expiring lease"), expiresAt };
    assert.equal((await call(`${personalPath}/keys`, tenant.cookie, "POST", expiringInput)).status, 200);
    assert.equal((await listedOperation(personalPath, tenant.cookie, expiringInput.operationId)).deliveryStatus, "available");
    await delay(Date.parse(expiresAt) - Date.now() + 50);
    await close(server);
    server = platform();
    api = await start(server);
    assert.equal((await listedOperation(personalPath, tenant.cookie, expiringInput.operationId)).deliveryStatus, "unavailable");
    assert.equal((await call(`${personalPath}/operations/${expiringInput.operationId}/delivery`, tenant.cookie, "POST")).status, 410);
  });
});
