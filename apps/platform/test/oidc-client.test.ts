import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { createOidcClient, type OidcFlow } from "../src/oidc/client.ts";
import type { OidcConfig, OidcProvider } from "../src/oidc/config.ts";
import { listenOidcIssuer } from "./oidc-issuer.ts";

const denied = { code: "oidc_denied" };
const unavailable = { code: "oidc_unavailable" };
const opaque = () => randomBytes(32).toString("base64url");

async function fixture(t: TestContext) {
  const issuer = await listenOidcIssuer();
  t.diagnostic(`Owned issuer ${issuer.origin}, process ${process.pid}`);
  t.after(async () => {
    await issuer.close();
    t.diagnostic(`Closed owned issuer ${issuer.origin}`);
  });
  const { provider, callbackUrl } = issuer;
  const config: OidcConfig & { providers: Map<string, OidcProvider> } = {
    consoleOrigin: callbackUrl.origin, stateKey: randomBytes(32), providers: new Map([[provider.organizationId, provider]]),
  };
  const newClient = () => createOidcClient(config, { loopbackOrigin: issuer.origin });
  const client = newClient();
  async function authorize(intent: OidcFlow["intent"] = "login") {
    const flow = { state: opaque(), nonce: opaque(), verifier: opaque(), intent };
    const start = await client.prepare(provider, callbackUrl, flow);
    const response = await fetch(start, { redirect: "manual" });
    assert.equal(response.status, 302);
    const received = new URL(response.headers.get("location")!);
    return { flow, search: received.search, start };
  }
  async function execute(intent?: OidcFlow["intent"]) {
    const { flow, search } = await authorize(intent);
    return client.exchange(provider, callbackUrl, search, flow);
  }
  return { ...issuer, config, client, newClient, authorize, execute };
}

test("prepare keeps the configured callback while discovery is pending", async t => {
  const { client, provider, callbackUrl, pauseDiscovery } = await fixture(t);
  const callback = new URL(callbackUrl);
  const flow: OidcFlow = { state: opaque(), nonce: opaque(), verifier: opaque(), intent: "login" };
  const paused = pauseDiscovery();
  const preparing = client.prepare(provider, callback, flow);
  await paused.entered;
  callback.pathname = "/changed-callback";
  paused.release();
  assert.equal((await preparing).searchParams.get("redirect_uri"), callbackUrl.href);
});

test("exchange sends the configured callback when the caller changes it during discovery", async t => {
  const { provider, callbackUrl, authorize, newClient, pauseDiscovery, tokenRedirectUris, subject } = await fixture(t);
  const { flow, search } = await authorize();
  const callback = new URL(callbackUrl);
  const client = newClient();
  const paused = pauseDiscovery();
  const exchanging = Promise.allSettled([client.exchange(provider, callback, search, flow)]);
  await paused.entered;
  callback.pathname = "/changed-callback";
  paused.release();
  const [result] = await exchanging;
  assert.deepEqual(tokenRedirectUris, [callbackUrl.href]);
  assert.equal(result.status, "fulfilled");
  if (result.status === "fulfilled") assert.equal(result.value.subject, subject);
});

test("prepare captures state, nonce, verifier and intent before discovery", async t => {
  const { client, provider, callbackUrl, pauseDiscovery } = await fixture(t);
  const flow: OidcFlow = { state: opaque(), nonce: opaque(), verifier: opaque(), intent: "link" };
  const original = { ...flow };
  const paused = pauseDiscovery();
  const preparing = client.prepare(provider, callbackUrl, flow);
  await paused.entered;
  Object.assign(flow, { state: opaque(), nonce: opaque(), verifier: opaque(), intent: "login" });
  paused.release();
  const start = await preparing;
  assert.ok(start.searchParams.get("state") === original.state, "State must remain the validated value");
  assert.ok(start.searchParams.get("nonce") === original.nonce, "Nonce must remain the validated value");
  assert.ok(start.searchParams.get("code_challenge") === createHash("sha256").update(original.verifier).digest("base64url"), "PKCE must use the validated verifier");
  assert.equal(start.searchParams.get("max_age"), "300");
  assert.equal(start.searchParams.get("prompt"), "login");
});

test("exchange captures state, nonce and verifier before discovery", async t => {
  const { provider, callbackUrl, authorize, newClient, pauseDiscovery, subject } = await fixture(t);
  const { flow, search } = await authorize();
  const client = newClient();
  const paused = pauseDiscovery();
  const exchanging = Promise.allSettled([client.exchange(provider, callbackUrl, search, flow)]);
  await paused.entered;
  Object.assign(flow, { state: opaque(), nonce: opaque(), verifier: opaque() });
  paused.release();
  const [result] = await exchanging;
  assert.equal(result.status, "fulfilled");
  if (result.status === "fulfilled") assert.equal(result.value.subject, subject);
});

test("exchange preserves link checks if intent changes during discovery", async t => {
  const { provider, callbackUrl, authorize, newClient, pauseDiscovery, setNextClaimOverrides, tokenRedirectUris } = await fixture(t);
  for (const claims of [{ email: undefined }, { auth_time: Math.floor(Date.now() / 1_000) - 390 }]) {
    const { flow, search } = await authorize("link");
    const client = newClient();
    const paused = pauseDiscovery();
    setNextClaimOverrides(claims);
    const exchanging = assert.rejects(client.exchange(provider, callbackUrl, search, flow), denied);
    await paused.entered;
    flow.intent = "login";
    paused.release();
    await exchanging;
  }
  assert.deepEqual(tokenRedirectUris, [callbackUrl.href, callbackUrl.href]);
});

for (const replacement of ["map entry", "providers property"] as const) {
  test(`warmed discovery remains bound to startup configuration after ${replacement} replacement`, async t => {
    const { client, provider, config, newClient, counters } = await fixture(t);
    await client.validate(provider);
    const changed: OidcProvider = { ...provider, signingAlg: "ES256" };
    if (replacement === "map entry") config.providers.set(provider.organizationId, changed);
    else config.providers = new Map([[provider.organizationId, changed]]);
    await assert.rejects(client.validate(changed), unavailable);
    await client.validate(provider);
    assert.equal(counters.discovery, 1);
    await assert.rejects(newClient().validate(changed), unavailable);
    assert.equal(counters.discovery, 2);
  });
}

test("pending discovery cannot approve a replacement provider", async t => {
  const { client, provider, config, newClient, pauseDiscovery, counters } = await fixture(t);
  const paused = pauseDiscovery();
  const pending = client.validate(provider);
  await paused.entered;
  const changed: OidcProvider = { ...provider, signingAlg: "ES256" };
  config.providers.set(provider.organizationId, changed);
  const replacement = assert.rejects(client.validate(changed), unavailable);
  paused.release();
  await Promise.all([pending, replacement]);
  await client.validate(provider);
  assert.equal(counters.discovery, 1);
  await assert.rejects(newClient().validate(changed), unavailable);
  assert.equal(counters.discovery, 2);
});

test("client captures the startup console origin and mutable provider values", async t => {
  const { client, provider, config, callbackUrl, counters, subject } = await fixture(t);
  config.consoleOrigin = "https://changed.fixture.example";
  Object.assign(provider, { clientId: "changed-client", clientSecret: "changed-secret", signingAlg: "ES256" });
  const flow: OidcFlow = { state: opaque(), nonce: opaque(), verifier: opaque(), intent: "login" };
  const start = await client.prepare(provider, callbackUrl, flow);
  assert.equal(start.searchParams.get("client_id"), "fixture-client");
  assert.equal(start.searchParams.get("redirect_uri"), callbackUrl.href);
  const response = await fetch(start, { redirect: "manual" });
  assert.equal(response.status, 302);
  const received = new URL(response.headers.get("location")!);
  assert.equal((await client.exchange(provider, callbackUrl, received.search, flow)).subject, subject);
  assert.equal(counters.discovery, 1);
  assert.equal(counters.token, 1);
});

test("mutating an injected endpoint allowlist cannot expand startup trust", async t => {
  const { client, provider, setMetadataOverrides, counters } = await fixture(t);
  provider.endpointOrigins.push("https://changed.fixture.example");
  setMetadataOverrides({ authorization_endpoint: "https://changed.fixture.example/authorize" });
  await assert.rejects(client.validate(provider), unavailable);
  assert.equal(counters.discovery, 1);
  assert.equal(counters.authorize + counters.token + counters.jwks + counters.unexpected, 0);
});

test("real code exchange verifies signatures with newly fetched keys after rotation", async t => {
  const { provider, subject, execute, rotate, setNextSignature, counters } = await fixture(t);
  assert.deepEqual(await execute(), { issuer: provider.issuer, subject, email: "user@fixture.example", emailVerified: true });
  rotate();
  assert.equal((await execute()).subject, subject);
  assert.deepEqual(counters, { discovery: 1, authorize: 2, token: 2, jwks: 2, unexpected: 0, canceled: 0 });
  for (const signature of ["old", "unknown", "invalid", "none"] as const) {
    setNextSignature(signature);
    await assert.rejects(execute(), denied);
  }
  assert.equal(counters.token, 6);
  assert.equal(counters.jwks, 5);
});

test("exchange refuses invalid claims and link requires recent authentication and email", async t => {
  const { provider, execute, authorize, setNextClaimOverrides } = await fixture(t);
  const now = Math.floor(Date.now() / 1_000);
  for (const claims of [
    { aud: "other-client" }, { aud: [provider.clientId, "other-client"], azp: provider.clientId },
    { azp: "other-client" }, { iss: `${provider.issuer}/` }, { exp: now - 90 },
    { nonce: "wrong" }, { nonce: undefined }, { iat: now - 370 }, { iat: now + 90 },
    { iat: now + 0.5 }, { sub: "" }, { sub: "x".repeat(256) }, { sub: "non-ascii-学" }, { sub: "hidden\u0000" },
  ]) {
    setNextClaimOverrides(claims);
    await assert.rejects(execute(), denied);
  }
  setNextClaimOverrides({ email: undefined, email_verified: "true", auth_time: undefined, sub: " Case Sensitive " });
  assert.deepEqual(await execute(), { issuer: provider.issuer, subject: " Case Sensitive ", email: null, emailVerified: false });
  for (const claims of [{ auth_time: now - 390 }, { auth_time: undefined }, { auth_time: now + 90 }, { email: undefined }]) {
    setNextClaimOverrides(claims);
    await assert.rejects(execute("link"), denied);
  }
  const { start } = await authorize("login");
  assert.equal(start.searchParams.has("max_age"), false);
  assert.equal(start.searchParams.has("prompt"), false);
  assert.equal((await execute("link")).emailVerified, true);
});

test("invalid callback, state, issuer and replay cannot mint another identity", async t => {
  const { client, provider, callbackUrl, authorize, counters } = await fixture(t);
  const { flow, search, start } = await authorize();
  const duplicateNonce = new URL(start);
  duplicateNonce.searchParams.append("nonce", opaque());
  assert.equal((await fetch(duplicateNonce, { redirect: "manual" })).status, 400);
  for (const invalidSearch of [
    "?state=x&code=y", `${search}&state=${flow.state}`, `${search}&code=other`,
    `${search}&error=access_denied`, `${search}&iss=${encodeURIComponent(provider.issuer)}`,
    `?state=${flow.state}&error=access_denied&error=server_error`, `?state=${flow.state}&code=${"x".repeat(8_193)}`,
  ]) {
    await assert.rejects(client.exchange(provider, callbackUrl, invalidSearch, flow), denied);
  }
  const callbackSearch = new URLSearchParams(search);
  callbackSearch.set("iss", `${provider.issuer}/`);
  await assert.rejects(client.exchange(provider, callbackUrl, callbackSearch.toString(), flow), denied);
  callbackSearch.delete("iss");
  await assert.rejects(client.exchange(provider, callbackUrl, callbackSearch.toString(), flow), denied);
  await assert.rejects(client.exchange(provider, new URL("http://localhost:8802/other"), search, flow), denied);
  await assert.rejects(client.exchange(provider, callbackUrl, search, { ...flow, nonce: "" }), denied);
  assert.equal(counters.token, 0);
  await client.exchange(provider, callbackUrl, search, flow);
  await assert.rejects(client.exchange(provider, callbackUrl, search, flow), denied);
  assert.equal(counters.token, 2);
  assert.equal(counters.jwks, 1);
});

test("discovery rejects an untrusted issuer, endpoints and incompatible metadata", async t => {
  const { provider, origin, config, newClient, setMetadataOverrides, setReply, counters } = await fixture(t);
  await assert.rejects(createOidcClient(config).validate(provider), unavailable);
  assert.equal(counters.discovery, 0);
  const unapproved = { ...provider, issuer: `${provider.issuer}/.well-known/openid-configuration` };
  await assert.rejects(newClient().validate(unapproved), unavailable);
  assert.equal(counters.discovery, 0);
  for (const overrides of [
    { issuer: `${provider.issuer}/` }, { issuer: `${origin}/Issuer` },
    { token_endpoint: "https://other.fixture.example/token" }, { jwks_uri: "https://other.fixture.example/jwks" },
    { authorization_endpoint: "https://other.fixture.example/authorize" },
    { jwks_uri: `${origin}/jwks?query=1` }, { token_endpoint: `${origin}/token#fragment` },
    { authorization_endpoint: `${origin}/authorize?nonce=duplicate` },
    { token_endpoint: `${origin}/token?` }, { jwks_uri: `${origin}/jwks#` },
    { token_endpoint: origin.replace("://", "://credential@") + "/token" },
    { response_types_supported: ["id_token"] }, { code_challenge_methods_supported: ["plain"] },
    { token_endpoint_auth_methods_supported: ["client_secret_post"] }, { id_token_signing_alg_values_supported: ["HS256"] },
  ]) {
    setMetadataOverrides(overrides);
    await assert.rejects(newClient().validate(provider), unavailable);
  }
  setMetadataOverrides({ token_endpoint_auth_methods_supported: undefined });
  setReply("discovery", "malformed");
  const client = newClient();
  await assert.rejects(client.validate(provider), unavailable);
  setReply("discovery", "normal");
  await Promise.all(Array.from({ length: 12 }, () => client.validate(provider)));
  assert.equal(counters.discovery, 17);
  assert.equal(counters.token + counters.jwks + counters.unexpected, 0);
});

test("expired discovery is refreshed once and a failed refresh cannot reuse it", async t => {
  const { provider, client, setMetadataOverrides, counters } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await client.validate(provider);
  setMetadataOverrides({ jwks_uri: "https://other.fixture.example/jwks" });
  now += 299_999;
  await client.validate(provider);
  assert.equal(counters.discovery, 1);
  now++;
  await Promise.all(Array.from({ length: 6 }, () => assert.rejects(client.validate(provider), unavailable)));
  assert.equal(counters.discovery, 2);
  await assert.rejects(client.validate(provider), unavailable);
  assert.equal(counters.discovery, 3);
  setMetadataOverrides({});
  await client.validate(provider);
  assert.equal(counters.discovery, 4);
  assert.equal(counters.token + counters.jwks + counters.unexpected, 0);
});

test("provider redirects and 5xx fail without following redirects or retrying the token exchange", async t => {
  const { provider, execute, newClient, setReply, counters } = await fixture(t);
  setReply("discovery", "redirect");
  await assert.rejects(newClient().validate(provider), unavailable);
  setReply("discovery", "normal");
  for (const endpoint of ["token", "jwks"] as const) {
    for (const reply of ["redirect", "server_error"]) {
      setReply(endpoint, reply);
      await assert.rejects(execute(), unavailable);
    }
    setReply(endpoint, "normal");
  }
  assert.equal(counters.unexpected, 0);
  assert.equal(counters.token, 4);
  assert.equal(counters.jwks, 2);
});

test("stream limit cancels the response before EOF; timeout and admission are bounded", async t => {
  const { provider, client, execute, setReply, counters } = await fixture(t);
  setReply("discovery", "oversize");
  await assert.rejects(client.validate(provider), unavailable);
  setReply("discovery", "normal");
  await client.validate(provider);
  setReply("token", "timeout");
  const attempts = Promise.allSettled(Array.from({ length: 32 }, () => execute()));
  const deadline = Date.now() + 3_000;
  while (counters.token < 32 && Date.now() < deadline) await delay(10);
  assert.equal(counters.token, 32);
  await assert.rejects(execute(), unavailable);
  assert.equal(counters.token, 32);
  const started = Date.now();
  for (const result of await attempts) {
    assert.equal(result.status, "rejected");
    assert.equal(result.reason.code, unavailable.code);
  }
  assert.ok(Date.now() - started < 6_000);
  assert.equal(counters.jwks + counters.unexpected, 0);
  const canceledDeadline = Date.now() + 1_000;
  while (counters.canceled < 33 && Date.now() < canceledDeadline) await delay(10);
  assert.equal(counters.canceled, 33);
  setReply("token", "normal");
  assert.equal((await execute()).issuer, provider.issuer);
  assert.equal(counters.token, 33);
  assert.equal(counters.jwks, 1);
});
