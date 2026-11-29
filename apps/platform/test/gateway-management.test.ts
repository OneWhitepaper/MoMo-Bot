import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { BillingAccountsResponse, BillingAccountState, BillingKeyDelivery, BillingKeyPage, BillingOperationResponse, BillingOperationsResponse, OrganizationResponse, PlatformSession } from "@momo/platform-contracts";
import { NewApiGatewayError } from "../src/new-api-gateway.ts";
import type { GatewayKey, GatewayOperation, NewApiGateway } from "../src/new-api-gateway.ts";
import { createPlatformServer } from "../src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";

const prefix = "/api/platform/v1";
const now = () => Math.floor(Date.now() / 1000);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server): Promise<void> {
  const done = once(server, "close");
  server.close();
  server.closeAllConnections();
  await done;
}

test("wallet authorization, operation replay, delivery and durable revocation on isolated PostgreSQL", { timeout: 120_000 }, async t => {
  const database = await createFixtureDatabase();
  const mailbox = createMailbox();
  const config = createTestConfig("http://127.0.0.1:3001");
  const operations = new Map<string, GatewayOperation>();
  const keys = new Map<string, GatewayKey>();
  const acknowledged = new Set<string>();
  const expired = new Set<string>();
  let delayedAcknowledgement: { started: ReturnType<typeof deferred>; commit: ReturnType<typeof deferred> } | undefined;
  const wallets = new Map<string, string>();
  let drops = 0;
  let revokeBlocked = false;
  let failReads = false;
  let failOperationReads = false;
  let waitingRead: { started: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | undefined;
  let inFlight: { started: Promise<void>; resolveStarted: () => void; release: Promise<void>; resolveRelease: () => void } | undefined;
  let writes = 0;
  const gateway: NewApiGateway = {
    async readModelPrice() { throw new NewApiGatewayError("unavailable"); },
    async createAccount(operationId, id) {
      wallets.set(id, wallets.get(id) ?? String(100 + wallets.size));
      operations.set(operationId, { operationId, kind: "account_create", status: "succeeded", externalAccountId: id, resourceId: wallets.get(id)! });
      return this.readAccount(id);
    },
    async readAccount(id) {
      if (failReads) throw new NewApiGatewayError("unavailable");
      assert.ok(wallets.has(id));
      const read = waitingRead;
      read?.started.resolve();
      await read?.release.promise;
      return { externalAccountId: id, walletId: wallets.get(id)!, quota: "0", quotaSource: "native_cache", usedQuota: "9007199254740999", usedQuotaSource: "persisted", quotaPerUnit: "500000.25" };
    },
    async listModels() { return { items: [{ id: "fake-model" }], nextCursor: null }; },
    async createKey(id, body) {
      writes++;
      const started = inFlight;
      started?.resolveStarted();
      await started?.release;
      const keyId = String(900 + keys.size);
      const result: GatewayKey = { keyId, externalAccountId: id, name: body.name, models: body.models, createdAt: now(), expiresAt: body.expiresAt, remainingQuota: body.quota, quotaSource: "persisted", usedQuota: "0", usedQuotaSource: "persisted", status: "active" };
      keys.set(keyId, result);
      operations.set(body.operationId, { operationId: body.operationId, kind: "key_create", status: "succeeded", externalAccountId: id, resourceId: keyId });
      if (drops > 0) { drops--; throw new NewApiGatewayError("unavailable"); }
      return result;
    },
    async listKeys(id) { return { items: [...keys.values()].filter(key => key.externalAccountId === id), nextCursor: null }; },
    async readOperation(op) {
      if (failOperationReads) throw new NewApiGatewayError("unavailable");
      const operation = operations.get(op);
      if (!operation) return null;
      return operation.kind === "key_create" ? { ...operation, deliveryStatus: acknowledged.has(op) ? "acknowledged" : expired.has(op) ? "unavailable" : "pending" } : operation;
    },
    async deliverKey(op) {
      if (acknowledged.has(op) || expired.has(op)) throw new NewApiGatewayError("delivery_unavailable");
      return { keyId: operations.get(op)!.resourceId, secret: "sk-isolated-fixture", expiresAt: now() + 120 };
    },
    async acknowledgeKey(op) {
      const held = delayedAcknowledgement;
      if (held) {
        expired.add(op);
        held.started.resolve();
        await held.commit.promise;
        acknowledged.add(op);
        throw new NewApiGatewayError("unavailable");
      }
      acknowledged.add(op);
    },
    async revokeKey(id, keyId) {
      if (revokeBlocked) throw new NewApiGatewayError("revocation_pending");
      const key = keys.get(keyId)!;
      assert.equal(key.externalAccountId, id);
      key.status = "revoked";
      return key;
    },
    async listUsage() { return { items: [{ id: "101", model: "\t=1+1", createdAt: now(), quota: "9007199254740999", promptTokens: 2, completionTokens: 3, requestId: "+example" }], nextCursor: null }; },
  };
  let server = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail, managementGateway: gateway });
  let origin = await listen(server);
  const call = (path: string, cookie: string | null = null, method = "GET", body?: unknown) => fetch(origin + path, {
    method, headers: { Origin: config.origin, ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(method === "GET" || body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  async function login(email: string) {
    assert.equal((await call("/api/auth/email-otp/send-verification-otp", null, "POST", { email, type: "sign-in" })).status, 200);
    const otp = mailbox.messages.find(message => message.to === email)!.text.match(/\b\d{8}\b/)![0];
    const signedIn = await call("/api/auth/sign-in/email-otp", null, "POST", { email, otp });
    assert.equal(signedIn.status, 200);
    const cookie = signedIn.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const session = await (await call(`${prefix}/session`, cookie)).json() as PlatformSession;
    return { cookie, userId: session.user.id };
  }
  async function pollOperation(base: string, cookie: string, id: string) {
    for (let i = 0; i < 60; i++) {
      const response = await call(`${base}/operations/${id}`, cookie);
      assert.equal(response.status, 200);
      const { operation } = await response.json() as BillingOperationResponse;
      if (operation.status !== "pending") return operation;
      await delay(100);
    }
    assert.fail("Operation never resolved");
  }
  try {
    const owner = await login("gateway-owner@example.test");
    const admin = await login("gateway-admin@example.test");
    const created = await call(`${prefix}/organizations`, owner.cookie, "POST", { name: "Gateway fixture" });
    const { organization } = await created.json() as OrganizationResponse;
    assert.equal(created.status, 201);
    await database.pool.query("INSERT INTO momo_memberships (organization_id, user_id, role) VALUES ($1, $2, 'admin')", [organization.id, admin.userId]);
    const { accounts } = await (await call(`${prefix}/billing-accounts`, owner.cookie)).json() as BillingAccountsResponse;
    const personal = `${prefix}/billing-accounts/${accounts.find(account => account.kind === "personal")!.id}`;
    const org = `${prefix}/billing-accounts/${accounts.find(account => account.organizationId === organization.id)!.id}`;
    assert.equal((await call(personal, admin.cookie)).status, 404);
    assert.equal(((await (await call(org, owner.cookie)).json()) as BillingAccountState).status, "inactive");
    assert.equal(wallets.size, 0);
    for (const base of [personal, org]) assert.equal((await call(`${base}/activate`, owner.cookie, "POST")).status, 200);
    assert.equal(wallets.size, 2);
    const ready = await (await call(org, owner.cookie)).json() as BillingAccountState;
    assert.equal(ready.status, "ready");
    assert.deepEqual(ready.quota, { remaining: "0", remainingSource: "native_cache", used: "9007199254740999", usedSource: "persisted", quotaPerUnit: "500000.25" });
    failReads = true;
    assert.equal(((await (await call(org, owner.cookie)).json()) as BillingAccountState).status, "unavailable");
    failReads = false;
    const csv = await call(`${org}/usage.csv`, owner.cookie);
    assert.equal(csv.status, 200);
    assert.match(await csv.text(), /gateway_settled[^\r\n]+'\t=1\+1[^\r\n]+9007199254740999[^\r\n]+'\+example/);

    for (const endpoint of ["usage", "model-service", "overview"]) {
      await t.test(`${endpoint} denies an authorized read after committed membership removal`, async () => {
        const hold = { started: deferred(), release: deferred() };
        waitingRead = hold;
        const path = `${prefix}/${endpoint}?organizationId=${organization.id}`;
        const request = call(path, admin.cookie);
        try {
          await Promise.race([hold.started.promise, request.then(response => assert.fail(`Read returned before the gateway barrier (${response.status})`))]);
          assert.equal((await call(`${prefix}/organizations/${organization.id}/members/${admin.userId}`, owner.cookie, "DELETE")).status, 204);
          assert.equal((await call(path, admin.cookie)).status, 404);
          hold.release.resolve();
          const response = await request;
          assert.equal(response.status, 404);
          assert.deepEqual(Object.keys(await response.json() as object), ["error"]);
        } finally {
          hold.release.resolve();
          waitingRead = undefined;
          await request;
          await database.pool.query("INSERT INTO momo_memberships (organization_id, user_id, role) VALUES ($1, $2, 'admin') ON CONFLICT DO NOTHING", [organization.id, admin.userId]);
        }
      });
    }

    const intent = { operationId: randomUUID(), name: "Fixture key", models: ["fake-model"], expiresAt: new Date(Date.now() + 300_000).toISOString(), quota: "100" };
    for (const quota of ["bad quota", "0", "2147483648"]) {
      assert.equal((await call(`${org}/keys`, admin.cookie, "POST", { ...intent, quota })).status, 400);
    }
    drops = 1;
    assert.equal((await call(`${org}/keys`, admin.cookie, "POST", intent)).status, 202);
    assert.equal((await call(`${org}/keys`, admin.cookie, "POST", { ...intent, quota: "101" })).status, 409);
    assert.equal((await call(`${personal}/keys`, owner.cookie, "POST", intent)).status, 409);
    await close(server);
    server = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail, managementGateway: gateway });
    origin = await listen(server);
    const recovered = await pollOperation(org, admin.cookie, intent.operationId);
    assert.equal(recovered.status, "succeeded");
    assert.equal(writes, 1);
    await t.test("list only advertises available delivery after an authoritative metadata read", async () => {
      const deliveryStatus = async () => {
        const response = await call(`${org}/operations`, admin.cookie);
        assert.equal(response.status, 200);
        const operation = (await response.json() as BillingOperationsResponse).operations.find(item => item.id === intent.operationId);
        assert.ok(operation);
        return operation.deliveryStatus;
      };
      assert.equal(await deliveryStatus(), "available");
      failOperationReads = true;
      try {
        assert.equal(await deliveryStatus(), null);
        assert.equal((await pollOperation(org, admin.cookie, intent.operationId)).deliveryStatus, null);
      } finally { failOperationReads = false; }
      assert.equal(await deliveryStatus(), "available");
    });
    assert.equal((await call(`${org}/operations/${intent.operationId}/delivery`, owner.cookie, "POST")).status, 404);
    const delivered = await call(`${org}/operations/${intent.operationId}/delivery`, admin.cookie, "POST");
    assert.equal(delivered.headers.get("cache-control"), "no-store");
    assert.deepEqual((await delivered.json() as BillingKeyDelivery).keyId, recovered.keyId);
    assert.equal((await call(`${org}/operations/${intent.operationId}/acknowledge`, admin.cookie, "POST")).status, 204);
    assert.equal((await pollOperation(org, admin.cookie, intent.operationId)).deliveryStatus, "acknowledged");
    assert.equal((await call(`${org}/operations/${intent.operationId}/delivery`, admin.cookie, "POST")).status, 410);
    assert.equal((await call(`${personal}/keys/${recovered.keyId}`, owner.cookie, "DELETE")).status, 404);

    const next = { ...intent, operationId: randomUUID() };
    const started = deferred();
    const released = deferred();
    inFlight = { started: started.promise, resolveStarted: started.resolve, release: released.promise, resolveRelease: released.resolve };
    const pending = call(`${org}/keys`, admin.cookie, "POST", next);
    await inFlight.started;
    revokeBlocked = true;
    assert.equal((await call(`${prefix}/organizations/${organization.id}/members/${admin.userId}`, owner.cookie, "PATCH", { role: "member" })).status, 204);
    assert.equal((await call(`${org}/keys`, admin.cookie)).status, 403);
    assert.equal((await call(`${org}/operations/${next.operationId}/delivery`, admin.cookie, "POST")).status, 403);
    drops = 1;
    inFlight.resolveRelease();
    assert.equal((await pending).status, 403);
    inFlight = undefined;
    assert.equal((await call(`${org}/keys/${recovered.keyId}`, owner.cookie, "DELETE")).status, 202);
    revokeBlocked = false;
    for (let i = 0; i < 60 && [...keys.values()].some(key => key.status !== "revoked"); i++) await delay(100);
    assert.ok([...keys.values()].every(key => key.status === "revoked"));
    const listed = await (await call(`${org}/keys`, owner.cookie)).json() as BillingKeyPage;
    assert.equal(listed.items.length, 2);
    assert.ok(listed.items.every(key => key.status === "revoked" && key.id.length === 36));
    assert.equal(writes, 2);

    for (const recoverWith of ["list", "detail"]) {
      await t.test(`${recoverWith} recovers a lost ACK after observing the lease as unavailable`, async () => {
        const key = { ...intent, operationId: randomUUID() };
        const submitted = await call(`${personal}/keys`, owner.cookie, "POST", key);
        assert.equal(submitted.status, 200);
        assert.equal((await submitted.json() as BillingOperationResponse).operation.deliveryStatus, "available");
        const operationPath = `${personal}/operations/${key.operationId}`;
        async function listedStatus() {
          const response = await call(`${personal}/operations`, owner.cookie);
          assert.equal(response.status, 200);
          const operation = (await response.json() as BillingOperationsResponse).operations.find(item => item.id === key.operationId);
          assert.ok(operation);
          return operation.deliveryStatus;
        }
        const detailStatus = () => pollOperation(personal, owner.cookie, key.operationId).then(operation => operation.deliveryStatus);
        const held = { started: deferred(), commit: deferred() };
        delayedAcknowledgement = held;
        const ack = call(`${operationPath}/acknowledge`, owner.cookie, "POST");
        await held.started.promise;
        try {
          assert.equal(await listedStatus(), "unavailable");
          assert.equal(await detailStatus(), "unavailable");
          assert.equal((await call(`${operationPath}/delivery`, owner.cookie, "POST")).status, 410);
        } finally {
          held.commit.resolve();
          assert.equal((await ack).status, 503);
          delayedAcknowledgement = undefined;
        }
        await close(server);
        server = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail, managementGateway: gateway });
        origin = await listen(server);
        const first = recoverWith === "list" ? listedStatus : detailStatus;
        const second = recoverWith === "list" ? detailStatus : listedStatus;
        assert.equal(await first(), "acknowledged");
        assert.equal(await second(), "acknowledged");
      });
    }
  } finally {
    inFlight?.resolveRelease();
    try { await close(server); } finally { await database.close(); }
  }
});
