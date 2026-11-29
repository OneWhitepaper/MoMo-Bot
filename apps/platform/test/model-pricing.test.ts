import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { BillingAccountsResponse, BillingModelPrice, OrganizationResponse } from "@momo/platform-contracts";
import { createManagementGatewayFixture } from "../../../scripts/platform-gateway/management-fixture.mjs";
import { createNewApiGateway, NewApiGatewayError } from "../src/new-api-gateway.ts";
import { fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";

const credential = "synthetic-pricing-service";
const prefix = "/api/platform/v1/billing-accounts/";
const snapshot = { source: "gateway_model_pricing", version: "a".repeat(64), observed_at: "2026-11-22T04:05:06.123Z" };
const amount = "9007199254740993.12345678901234567890123456789";
const fixed = (model = "fixture/model:大小写") => ({
  model_id: model, kind: "fixed_tokens", currency: "USD", group_multiplier: "1.25",
  rates: [{ category: "input", unit: "per_million_tokens", amount }, { category: "output", unit: "per_million_tokens", amount: "0" }],
  included_in_input: ["cache_read"], dependencies: [], context_bounds: [], reason: null, snapshot: { ...snapshot },
});
const wire = (price: unknown = fixed(), account = "acct-one", wallet = "101") => ({ binding: { external_account_id: account, wallet_id: wallet }, price });
const unavailable = (error: unknown) => error instanceof NewApiGatewayError && error.code === "unavailable" && error.message === "unavailable";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function httpFixture(t: TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => { void Promise.resolve(handler(req, res)).catch(error => res.destroy(error as Error)); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    assert.equal(server.listening, false);
  });
  return origin;
}

function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(value));
}

test("pricing client maps all four strict branches without decimal rounding or binding exposure", async t => {
  const requestPrice = { ...fixed(), kind: "fixed_request", rates: [{ category: "request", unit: "per_request", amount: "0" }], included_in_input: [] };
  const dynamic = { ...fixed(), kind: "dynamic", currency: null, rates: [], included_in_input: [], dependencies: ["context_length", "request"], context_bounds: [{ operator: "gte", tokens: Number.MAX_SAFE_INTEGER }] };
  const unknown = { ...fixed(), kind: "unknown", currency: null, group_multiplier: null, rates: [], included_in_input: [], reason: "unconfigured" };
  let response: unknown = wire();
  const requests: string[] = [];
  const origin = await httpFixture(t, (req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, "Bearer " + credential);
    requests.push(req.url!);
    json(res, response);
  });
  const gateway = createNewApiGateway({ origin, serviceCredential: credential });
  assert.equal(typeof gateway.readModelPrice, "function", "the pricing client method must be implemented");
  const result = await gateway.readModelPrice("acct-one", "fixture/model:大小写");
  const price: BillingModelPrice = result.price;
  assert.deepEqual(result.binding, { externalAccountId: "acct-one", walletId: "101" });
  assert.deepEqual(price, {
    modelId: "fixture/model:大小写", kind: "fixed_tokens", currency: "USD", groupMultiplier: "1.25",
    rates: [{ category: "input", unit: "per_million_tokens", amount }, { category: "output", unit: "per_million_tokens", amount: "0" }],
    includedInInput: ["cache_read"], dependencies: [], contextBounds: [], reason: null,
    snapshot: { source: "gateway_model_pricing", version: "a".repeat(64), observedAt: "2026-11-22T04:05:06.123Z" },
  });
  assert.equal("binding" in price, false);
  for (const candidate of [requestPrice, dynamic, unknown]) {
    response = wire(candidate);
    assert.equal((await gateway.readModelPrice("acct-one", candidate.model_id)).price.kind, candidate.kind);
  }
  assert.equal(requests[0], "/internal/momo/v1/accounts/acct-one/model-price?model=fixture%2Fmodel%3A%E5%A4%A7%E5%B0%8F%E5%86%99");
});

test("pricing client rejects malformed discriminated wire values at every boundary", async t => {
  let response: unknown;
  const origin = await httpFixture(t, (_req, res) => json(res, response));
  const gateway = createNewApiGateway({ origin, serviceCredential: credential });
  const dynamic = { ...fixed(), kind: "dynamic", rates: [], included_in_input: [], dependencies: ["context_length"], context_bounds: [{ operator: "gt", tokens: 100 }] };
  const unknown = { ...fixed(), kind: "unknown", currency: null, rates: [], included_in_input: [], reason: "unverified_route" };
  const badPrices: Array<[string, unknown]> = [
    ["extra top-level price field", { ...fixed(), channel: 1 }],
    ["missing field", { ...fixed(), reason: undefined }],
    ["unknown kind", { ...fixed(), kind: "free" }],
    ["wrong currency", { ...fixed(), currency: "CNY" }],
    ["duplicate rates", { ...fixed(), rates: [...fixed().rates, fixed().rates[0]] }],
    ["missing output", { ...fixed(), rates: [fixed().rates[0]] }],
    ["too many rates", { ...fixed(), rates: Array.from({ length: 12 }, () => fixed().rates[0]) }],
    ["extra rate field", { ...fixed(), rates: [{ ...fixed().rates[0], private: true }, fixed().rates[1]] }],
    ["bad category", { ...fixed(), rates: [{ ...fixed().rates[0], category: "request" }, fixed().rates[1]] }],
    ["bad token unit", { ...fixed(), rates: [{ ...fixed().rates[0], unit: "per_token" }, fixed().rates[1]] }],
    ["duplicate included category", { ...fixed(), included_in_input: ["cache_read", "cache_read"] }],
    ["included output", { ...fixed(), included_in_input: ["output"] }],
    ["included base input", { ...fixed(), included_in_input: ["input"] }],
    ["included and itemized cache", { ...fixed(), rates: [...fixed().rates, { category: "cache_read", unit: "per_million_tokens", amount: "1" }] }],
    ["fixed dependencies", { ...fixed(), dependencies: ["time"] }],
    ["fixed condition", { ...fixed(), context_bounds: [{ operator: "gt", tokens: 100 }] }],
    ["fixed reason", { ...fixed(), reason: "invalid_rate" }],
    ["empty dynamic dependencies", { ...dynamic, dependencies: [] }],
    ["duplicate dynamic dependencies", { ...dynamic, dependencies: ["context_length", "context_length"] }],
    ["unknown dependency", { ...dynamic, dependencies: ["private_rule"] }],
    ["condition without context dependency", { ...dynamic, dependencies: ["time"] }],
    ["unsafe context integer", { ...dynamic, context_bounds: [{ operator: "gt", tokens: 9007199254740992 }] }],
    ["zero context integer", { ...dynamic, context_bounds: [{ operator: "gt", tokens: 0 }] }],
    ["fractional context integer", { ...dynamic, context_bounds: [{ operator: "gt", tokens: 0.5 }] }],
    ["extra context field", { ...dynamic, context_bounds: [{ operator: "gt", tokens: 100, label: "secret" }] }],
    ["duplicate context", { ...dynamic, context_bounds: [dynamic.context_bounds[0], dynamic.context_bounds[0]] }],
    ["too many context conditions", { ...dynamic, context_bounds: [1, 2, 3, 4, 5].map(tokens => ({ operator: "gt", tokens })) }],
    ["bad context operator", { ...dynamic, context_bounds: [{ operator: "ne", tokens: 100 }] }],
    ["dynamic prices", { ...dynamic, rates: fixed().rates }],
    ["dynamic reason", { ...dynamic, reason: "unconfigured" }],
    ["unknown currency", { ...unknown, currency: "USD" }],
    ["unknown prices", { ...unknown, rates: fixed().rates }],
    ["unknown dependencies", { ...unknown, dependencies: ["route"] }],
    ["unknown reason", { ...unknown, reason: "private_reason" }],
    ["unknown no reason", { ...unknown, reason: null }],
    ["extra snapshot field", { ...fixed(), snapshot: { ...snapshot, account: "private" } }],
    ["bad snapshot source", { ...fixed(), snapshot: { ...snapshot, source: "public_pricing" } }],
    ["bad version", { ...fixed(), snapshot: { ...snapshot, version: "a".repeat(64) + "\n" } }],
  ];
  for (const value of ["01", "1.0", "1.", ".1", "-1", "+1", "1e3", "NaN", "Infinity", "1\n", "1\r\n", " 1", "1\u0085", "1".repeat(49)]) {
    badPrices.push(["bad amount " + JSON.stringify(value), { ...fixed(), rates: [{ ...fixed().rates[0], amount: value }, fixed().rates[1]] }]);
    badPrices.push(["bad multiplier " + JSON.stringify(value), { ...fixed(), group_multiplier: value }]);
  }
  for (const observed_at of ["2026-02-30T04:05:06.123Z", "2026-11-22T04:05:06Z", "2026-11-22T04:05:06.123+00:00", "2026-11-22T04:05:06.123Z\n", "2026-11-22t04:05:06.123z"]) {
    badPrices.push(["bad time " + JSON.stringify(observed_at), { ...fixed(), snapshot: { ...snapshot, observed_at } }]);
  }
  badPrices.push(["bad fixed request cardinality", { ...fixed(), kind: "fixed_request", included_in_input: [], rates: [] }]);
  for (const [label, price] of badPrices) await t.test(label, async () => {
    response = wire(price);
    await assert.rejects(gateway.readModelPrice("acct-one", fixed().model_id), unavailable);
  });
  for (const [label, candidate] of [
    ["extra envelope", { ...wire(), secret: "private" }],
    ["extra binding", { ...wire(), binding: { ...wire().binding, group: "private" } }],
    ["bad wallet", { ...wire(), binding: { ...wire().binding, wallet_id: "01" } }],
  ] as const) await t.test(label, async () => {
    response = candidate;
    await assert.rejects(gateway.readModelPrice("acct-one", fixed().model_id), unavailable);
  });
});

test("pricing reads enforce streamed 16 KiB, typed errors, timeout and received cancellation", async t => {
  let status = 200;
  let body = JSON.stringify(wire());
  let hang = false;
  let reached = deferred();
  let contentType = "application/json";
  const origin = await httpFixture(t, (_req, res) => {
    reached.resolve();
    if (hang) return;
    res.writeHead(status, { "content-type": contentType });
    res.write(body.slice(0, 100));
    res.end(body.slice(100));
  });
  const gateway = createNewApiGateway({ origin, serviceCredential: credential, timeoutMs: 250 });
  body += " ".repeat(16384 - Buffer.byteLength(body));
  assert.equal((await gateway.readModelPrice("acct-one", fixed().model_id)).price.kind, "fixed_tokens");
  body += " ";
  await assert.rejects(gateway.readModelPrice("acct-one", fixed().model_id), unavailable);
  status = 404;
  for (const [characters, exceedsByteLimit] of [[5400, false], [5500, true]] as const) {
    body = JSON.stringify({ error: { code: "model_price_not_found", message: "中".repeat(characters) } });
    assert(body.length < 16384);
    assert.equal(Buffer.byteLength(body) > 16384, exceedsByteLimit);
    await assert.rejects(gateway.readModelPrice("acct-one", fixed().model_id), error => error instanceof NewApiGatewayError
      && error.code === (exceedsByteLimit ? "unavailable" : "model_price_not_found"));
  }
  for (const code of ["not_found", "model_price_not_found", "unavailable", "private_error"]) {
    status = 404;
    body = JSON.stringify({ error: { code, message: "synthetic private payload" } });
    await assert.rejects(gateway.readModelPrice("acct-one", fixed().model_id), error => error instanceof NewApiGatewayError && error.code === (code === "model_price_not_found" ? code : "unavailable") && !error.message.includes("private payload"));
  }
  contentType = "text/html";
  body = "old route";
  await assert.rejects(gateway.readModelPrice("acct-one", fixed().model_id), unavailable);
  hang = true;
  reached = deferred();
  const controller = new AbortController();
  const cancelled = gateway.readModelPrice("acct-one", fixed().model_id, controller.signal);
  await reached.promise;
  controller.abort();
  await assert.rejects(cancelled, unavailable);
  await assert.rejects(gateway.readModelPrice("acct-one", fixed().model_id), unavailable);
});

test("pricing route is unavailable without a configured gateway and keeps account authority", { timeout: 120000 }, async t => {
  const fixture = await startRuntimePlatformFixture();
  t.after(() => fixture.close());
  const owner = await fixture.login("pricing-no-gateway@example.test");
  const accounts = await (await fixture.request(prefix.slice(0, -1), { headers: { cookie: owner.cookie } })).json() as BillingAccountsResponse;
  const account = accounts.accounts.find(value => value.kind === "personal")!;
  const response = await fixture.request(prefix + account.id + "/model-price?model=fixture", { headers: { cookie: owner.cookie } });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, "model_pricing_unavailable");
  const missing = await fixture.request(prefix + randomUUID() + "/model-price?model=fixture", { headers: { cookie: owner.cookie } });
  assert.equal(missing.status, 404);
});

test("pricing HTTP route fences account membership, native identities, readiness and query authority", { timeout: 120000 }, async t => {
  const wallets = new Map<string, string>();
  let override: ((account: string, model: string) => unknown) | undefined;
  let failure: { status: number; code: string } | undefined;
  let hold: { reached: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> } | undefined;
  let calls = 0;
  const origin = await httpFixture(t, async (req, res) => {
    calls++;
    const url = new URL(req.url!, "http://fixture.invalid");
    const match = /^\/internal\/momo\/v1\/accounts\/([^/]+)\/model-price$/.exec(url.pathname);
    assert(match, "pricing must not query accounts or any public pricing endpoint");
    assert.equal(req.headers.authorization, "Bearer " + credential);
    const account = decodeURIComponent(match[1]);
    const model = url.searchParams.get("model")!;
    const payload = override ? override(account, model) : wire(fixed(model), account, wallets.get(account)!);
    const nativeFailure = failure;
    const paused = hold;
    hold = undefined;
    paused?.reached.resolve();
    await paused?.release.promise;
    if (nativeFailure) return json(res, { error: { code: nativeFailure.code, message: "private native payload" } }, nativeFailure.status);
    json(res, payload);
  });
  const gateway = createNewApiGateway({ origin, serviceCredential: credential });
  const fixture = await startRuntimePlatformFixture({ managementGateway: gateway });
  t.after(() => fixture.close());
  const owner = await fixture.login("pricing-owner@example.test");
  const member = await fixture.login("pricing-member@example.test");
  const stranger = await fixture.login("pricing-stranger@example.test");
  const created = await fixture.request("/api/platform/v1/organizations", fixtureJson({ name: "Pricing fixture" }, { cookie: owner.cookie }));
  assert.equal(created.status, 201);
  const { organization } = await created.json() as OrganizationResponse;
  await fixture.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [organization.id, member.userId]);
  const accounts = (await (await fixture.request(prefix.slice(0, -1), { headers: { cookie: owner.cookie } })).json() as BillingAccountsResponse).accounts;
  const personal = accounts.find(value => value.kind === "personal")!;
  const org = accounts.find(value => value.organizationId === organization.id)!;
  for (const [index, account] of [personal, org].entries()) {
    const wallet = String(101 + index);
    wallets.set(account.id, wallet);
    await fixture.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [account.id, wallet]);
  }
  const read = (id = org.id, cookie = member.cookie, query = "model=fixture%2Fmodel%3A%E5%A4%A7%E5%B0%8F%E5%86%99") => fixture.request(prefix + id + "/model-price?" + query, { headers: { cookie } });
  for (const [account, cookie] of [[personal, owner.cookie], [org, member.cookie]] as const) {
    const response = await read(account.id, cookie);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.equal(body.modelId, "fixture/model:大小写");
    assert.equal(body.rates[0].amount, amount);
    assert.equal(JSON.stringify(body).includes(account.id), false);
    assert.equal("binding" in body, false);
    assert.equal("walletId" in body, false);
  }
  const beforeDenied = calls;
  assert.equal((await read(org.id, stranger.cookie)).status, 404);
  assert.equal((await read(personal.id, member.cookie)).status, 404);
  assert.equal(calls, beforeDenied);
  assert.equal((await fixture.request(prefix + org.id + "/keys", { headers: { cookie: member.cookie } })).status, 403);
  for (const query of ["", "model=", "model=a&model=b", "model=a&group=default", "model=%", "model=%FF", "model=bad%00", "model=%20a", "model=a%20", "model=%C2%85a", "model=a%2Cb", "model=a*", "model=" + encodeURIComponent("中".repeat(86)), "model=" + "a".repeat(256)]) {
    const before = calls;
    assert.equal((await read(org.id, member.cookie, query)).status, 400, query);
    assert.equal(calls, before);
  }
  for (const model of ["Case/Sensitive:模型", "\uFEFFcatalog", "中".repeat(85)]) {
    assert.equal((await read(org.id, member.cookie, "model=" + encodeURIComponent(model))).status, 200);
  }
  for (const [label, mutate] of [
    ["external account", (account: string, model: string) => wire(fixed(model), account + "-wrong", wallets.get(account)!)],
    ["wallet", (account: string, model: string) => wire(fixed(model), account, "999")],
    ["model", (account: string, _model: string) => wire(fixed("wrong-model"), account, wallets.get(account)!)],
  ] as const) await t.test("rejects mismatched " + label, async () => {
    override = mutate;
    const response = await read();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "model_pricing_unavailable");
  });
  override = undefined;
  for (const [status, code, expected] of [[404, "model_price_not_found", 404], [404, "not_found", 503], [403, "forbidden", 503], [401, "unauthorized", 503], [503, "unavailable", 503]] as const) {
    failure = { status, code };
    const response = await read();
    assert.equal(response.status, expected);
    const body = await response.text();
    assert.equal(body.includes("private native payload"), false);
    if (expected === 404) assert.equal(JSON.parse(body).error.message, "该账户不再提供此模型");
    else assert.equal(JSON.parse(body).error.code, "model_pricing_unavailable");
  }
  failure = undefined;
  await fixture.pool.query("DELETE FROM momo_gateway_bindings WHERE account_id=$1", [personal.id]);
  assert.equal((await read(personal.id, owner.cookie)).status, 409);
  for (const nativeOutcome of ["price", "missing"] as const) for (const scenario of ["membership", "binding", "activation", "sql"] as const) await t.test("fences delayed native " + nativeOutcome + " after " + scenario + " changes", async () => {
    failure = nativeOutcome === "missing" ? { status: 404, code: "model_price_not_found" } : undefined;
    const walletBefore = wallets.get(org.id)!;
    const paused = { reached: deferred(), release: deferred() };
    hold = paused;
    let olderCompleted = false;
    const pending = read().then(response => { olderCompleted = true; return response; });
    try {
      await Promise.race([paused.reached.promise, pending.then(response => assert.fail("Native barrier was not reached: " + response.status))]);
      if (scenario === "membership") await fixture.pool.query("DELETE FROM momo_memberships WHERE organization_id=$1 AND user_id=$2", [organization.id, member.userId]);
      if (scenario === "binding") await fixture.pool.query("UPDATE momo_gateway_bindings SET wallet_id='888' WHERE account_id=$1", [org.id]);
      if (scenario === "activation") await fixture.pool.query("INSERT INTO momo_gateway_operations(id,gateway_operation_id,account_id,creator_user_id,kind,status) VALUES ($1,$2,$3,$4,'activate','pending')", [randomUUID(), randomUUID(), org.id, owner.userId]);
      if (scenario === "sql") await fixture.pool.query("ALTER TABLE momo_gateway_bindings RENAME TO pricing_fixture_bindings_unavailable");
      if (nativeOutcome === "missing") {
        failure = undefined;
        if (scenario === "binding") wallets.set(org.id, "888");
        const current = await read();
        assert.equal(current.status, scenario === "membership" ? 404 : scenario === "binding" ? 200 : scenario === "activation" ? 409 : 503);
        assert.equal(olderCompleted, false);
      }
      paused.release.resolve();
      const response = await pending;
      assert.equal(response.status, scenario === "membership" ? 404 : 503);
      assert.equal((await response.json()).error.code, scenario === "membership" ? "billing_account_not_found" : "model_pricing_unavailable");
      if (scenario === "activation") {
        const before = calls;
        const activating = await read();
        assert.equal(activating.status, 409);
        assert.equal((await activating.json()).error.code, "billing_account_not_ready");
        assert.equal(calls, before);
      }
    } finally {
      paused.release.resolve();
      hold = undefined;
      failure = undefined;
      await pending;
      if (scenario === "membership") await fixture.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [organization.id, member.userId]);
      if (scenario === "binding") {
        wallets.set(org.id, walletBefore);
        await fixture.pool.query("UPDATE momo_gateway_bindings SET wallet_id=$1 WHERE account_id=$2", [wallets.get(org.id), org.id]);
      }
      if (scenario === "activation") await fixture.pool.query("DELETE FROM momo_gateway_operations WHERE account_id=$1 AND kind='activate'", [org.id]);
      if (scenario === "sql") await fixture.pool.query("ALTER TABLE pricing_fixture_bindings_unavailable RENAME TO momo_gateway_bindings");
    }
  });
  await fixture.pool.query("ALTER TABLE momo_gateway_bindings RENAME TO pricing_fixture_bindings_unavailable");
  try {
    const before = calls;
    const response = await read();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "model_pricing_unavailable");
    assert.equal(calls, before);
  } finally { await fixture.pool.query("ALTER TABLE pricing_fixture_bindings_unavailable RENAME TO momo_gateway_bindings"); }
});

const pricingBinary = process.env.MOMO_VERIFY_PRICING_GATEWAY_BINARY;
const nativeRequired = process.env.MOMO_VERIFY_PRICING_REQUIRED === "1";
const acceptedPricingDigest = "b239b56f13792c32b80863fe6b97f65fc89d5b0f4982ff6c90cc595e23dd9b07";

async function reachable(origin: string) {
  return new Promise<boolean>(resolve => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(new URL(origin).port) });
    const finish = (value: boolean) => { socket.destroy(); resolve(value); };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(1000, () => finish(false));
  });
}

test("accepted native pricing requires its separate binary, explicit scope and bound public DTO", {
  timeout: 120000, skip: !pricingBinary && !nativeRequired ? "Set MOMO_VERIFY_PRICING_GATEWAY_BINARY for native pricing qualification" : false,
}, async t => {
  assert(pricingBinary && isAbsolute(pricingBinary), "Mandatory pricing qualification requires an explicit absolute pricing binary.");
  const digest = createHash("sha256").update(await readFile(pricingBinary)).digest("hex");
  assert.equal(digest, acceptedPricingDigest, "Pricing qualification requires the accepted M2 candidate.");
  async function confirmClosed(native: Awaited<ReturnType<typeof createManagementGatewayFixture>>) {
    await native.close();
    await assert.rejects(access(join(native.evidence, "home")), { code: "ENOENT" });
    assert.equal(await reachable(native.managementOrigin), false);
    assert.equal(await reachable(native.relayOrigin), false);
    process.stdout.write(JSON.stringify({ event: "pricing_native_closed", evidence: native.evidence, managementOrigin: native.managementOrigin, relayOrigin: native.relayOrigin, homeRemoved: true, listenersClosed: true }) + "\n");
  }
  const denied = await createManagementGatewayFixture({ binary: pricingBinary, signal: t.signal });
  try {
    const client = createNewApiGateway({ origin: denied.managementOrigin, serviceCredential: denied.serviceCredential });
    await assert.rejects(client.readModelPrice("scope-fixture", denied.modelId), error => error instanceof NewApiGatewayError && error.code === "forbidden");
  } finally { await confirmClosed(denied); }
  const native = await createManagementGatewayFixture({ binary: pricingBinary, pricingRead: true, signal: t.signal });
  t.after(() => confirmClosed(native));
  const client = createNewApiGateway({ origin: native.managementOrigin, serviceCredential: native.serviceCredential });
  const fixture = await startRuntimePlatformFixture({ managementGateway: client });
  t.after(() => fixture.close());
  const owner = await fixture.login("pricing-native-owner@example.test");
  const accounts = (await (await fixture.request(prefix.slice(0, -1), { headers: { cookie: owner.cookie } })).json() as BillingAccountsResponse).accounts;
  const account = accounts.find(value => value.kind === "personal")!;
  const wallet = await client.createAccount(randomUUID(), account.id);
  await fixture.pool.query("INSERT INTO momo_gateway_bindings(account_id,wallet_id) VALUES ($1,$2)", [account.id, wallet.walletId]);
  const raw = await fetch(native.managementOrigin + "/internal/momo/v1/accounts/" + account.id + "/model-price?model=" + encodeURIComponent(native.modelId), { headers: { authorization: "Bearer " + native.serviceCredential }, redirect: "error", signal: t.signal });
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get("cache-control"), "no-store");
  const nativeBody = await raw.json();
  const publicResponse = await fixture.request(prefix + account.id + "/model-price?model=" + encodeURIComponent(native.modelId), { headers: { cookie: owner.cookie } });
  assert.equal(publicResponse.status, 200);
  const price = await publicResponse.json() as BillingModelPrice;
  assert.equal(price.modelId, native.modelId);
  assert(["dynamic", "unknown"].includes(price.kind));
  assert.equal(price.kind, nativeBody.price.kind);
  assert.equal(price.currency, null);
  assert.equal(price.currency, nativeBody.price.currency);
  assert.equal(price.groupMultiplier, nativeBody.price.group_multiplier);
  assert.equal(price.reason, nativeBody.price.reason);
  assert.deepEqual(price.dependencies, nativeBody.price.dependencies);
  assert.equal(price.snapshot.version, nativeBody.price.snapshot.version);
  assert.deepEqual(price.rates, []);
  assert.equal("binding" in price, false);
  assert.equal(JSON.stringify(price).includes(account.id), false);
  assert.equal(publicResponse.headers.get("cache-control"), "no-store");
  const missing = await fixture.request(prefix + account.id + "/model-price?model=fixture-not-authorized", { headers: { cookie: owner.cookie } });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.message, "该账户不再提供此模型");
  assert.equal(native.upstreamCalls().length, 0);
  assert.equal(nativeBody.binding.wallet_id, wallet.walletId);
  process.stdout.write(JSON.stringify({ event: "pricing_native_qualified", binary: pricingBinary, binarySha256: digest, evidence: native.evidence, platformEvidence: fixture.evidenceDirectory, model: native.modelId, nativeKind: nativeBody.price.kind, publicKind: price.kind, missingScope: 403, missingModel: 404, upstreamCalls: 0 }) + "\n");
});
