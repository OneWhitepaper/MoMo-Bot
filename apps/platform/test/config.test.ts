import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readConfig } from "../src/config.ts";

const environment = {
  MOMO_PLATFORM_AUTH_SECRET: "a-fixture-only-auth-secret-with-more-than-32-characters",
  MOMO_PLATFORM_DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:5432/fixture",
  MOMO_PLATFORM_SMTP_URL: "smtp://127.0.0.1:1025",
  MOMO_PLATFORM_EMAIL_FROM: "fixture@example.test",
};

test("proxy trust defaults to disabled and requires paired exact peers and a deployment secret", () => {
  const defaults = readConfig(environment);
  assert.deepEqual(defaults.trustedProxyPeers, []);
  assert.equal(defaults.proxySecret, null);
  assert.throws(() => readConfig({ ...environment, MOMO_PLATFORM_TRUSTED_PROXY_PEERS: "127.0.0.1" }), /together/);
  assert.throws(() => readConfig({ ...environment, MOMO_PLATFORM_PROXY_SECRET: "x".repeat(32) }), /together/);
  assert.throws(() => readConfig({ ...environment, MOMO_PLATFORM_TRUSTED_PROXY_PEERS: "127.0.0.0/8", MOMO_PLATFORM_PROXY_SECRET: "x".repeat(32) }), /exact IP/);
  assert.throws(() => readConfig({ ...environment, MOMO_PLATFORM_TRUSTED_PROXY_PEERS: "localhost", MOMO_PLATFORM_PROXY_SECRET: "x".repeat(32) }), /exact IP/);
  const mapped = readConfig({ ...environment, MOMO_PLATFORM_TRUSTED_PROXY_PEERS: "::ffff:127.0.0.1,127.0.0.1,::1", MOMO_PLATFORM_PROXY_SECRET: "x".repeat(32) });
  assert.deepEqual(mapped.trustedProxyPeers, ["127.0.0.1", "::1"]);
});

test("management is opt-in and needs a safe exact origin plus a canonical credential", () => {
  const credential = Buffer.alloc(32, 5).toString("base64url");
  assert.equal(readConfig(environment).gateway, undefined);
  assert.throws(() => readConfig({ ...environment, MOMO_PLATFORM_GATEWAY_CREDENTIAL: credential }), /together/);
  assert.throws(() => readConfig({ ...environment, MOMO_PLATFORM_GATEWAY_ORIGIN: "http://127.0.0.1:3101" }), /together/);
  assert.throws(() => readConfig({ ...environment, MOMO_PLATFORM_GATEWAY_ORIGIN: "http://10.0.0.7:3101", MOMO_PLATFORM_GATEWAY_CREDENTIAL: credential }), /HTTPS/);
  assert.throws(() => readConfig({ ...environment, MOMO_PLATFORM_GATEWAY_ORIGIN: "https://private.example.test", MOMO_PLATFORM_GATEWAY_CREDENTIAL: `${credential}=` }), /base64url/);
  const origin = "http://127.0.0.1:3101";
  assert.deepEqual(readConfig({ ...environment, MOMO_PLATFORM_GATEWAY_ORIGIN: origin, MOMO_PLATFORM_GATEWAY_CREDENTIAL: credential }).gateway, { origin, serviceCredential: credential });
});

test("desktop links use a fixed exact console origin", () => {
  assert.equal(readConfig(environment).consoleOrigin, undefined);
  const origin = "https://console.example.test";
  const config = readConfig({ ...environment, MOMO_PLATFORM_CONSOLE_ORIGIN: origin });
  assert.equal(config.consoleOrigin, origin);
  assert.ok(config.allowedOrigins.includes(origin));
  for (const invalid of ["https://console.example.test/path", "https://console.example.test/", "https://user@console.example.test", "http://192.0.2.1:8000"]) {
    assert.throws(() => readConfig({ ...environment, MOMO_PLATFORM_CONSOLE_ORIGIN: invalid }), /exact HTTPS origins/);
  }
});


test("OIDC is opt-in, uses the console origin, and requires matching cookie security", async t => {
  const dir = await mkdtemp(join(tmpdir(), "momo-oidc-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "providers.json");
  const stateKey = Buffer.alloc(32, 9).toString("base64url");
  const provider = {
    id: "7c0d1229-5517-42f9-99c1-0b2735d7daf7", organizationId: "e3675c1f-bec2-432a-9245-38ba98426231",
    label: "Fixture", issuer: "https://issuer.fixture.example/tenant", clientId: "fixture-client", clientSecret: "unprinted-fixture-secret",
    signingAlg: "RS256", endpointOrigins: ["https://login.fixture.example"],
  };
  const enabled = { ...environment, MOMO_PLATFORM_OIDC_PROVIDERS_FILE: file, MOMO_PLATFORM_OIDC_STATE_KEY: stateKey };
  assert.equal(readConfig(environment).oidc, undefined);
  await writeFile(file, JSON.stringify([provider]), { mode: 0o600 });
  const defaults = readConfig(enabled).oidc!;
  assert.equal(defaults.consoleOrigin, "http://127.0.0.1:8802");
  assert.equal(defaults.stateKey.toString("base64url"), stateKey);
  assert.deepEqual(defaults.providers.get(provider.organizationId), provider);
  assert.equal(readConfig({ ...enabled, MOMO_PLATFORM_ORIGIN: "https://api.fixture.example", MOMO_PLATFORM_CONSOLE_ORIGIN: "https://console.fixture.example" }).oidc?.consoleOrigin, "https://console.fixture.example");
  for (const invalid of [
    { MOMO_PLATFORM_OIDC_PROVIDERS_FILE: undefined }, { MOMO_PLATFORM_OIDC_STATE_KEY: undefined },
    { MOMO_PLATFORM_OIDC_PROVIDERS_FILE: "providers.json" }, { MOMO_PLATFORM_OIDC_STATE_KEY: `${stateKey}=` },
    { MOMO_PLATFORM_RUNTIME_KEY: stateKey }, { MOMO_PLATFORM_AUTH_SECRET: stateKey },
    { MOMO_PLATFORM_CONSOLE_ORIGIN: "https://console.fixture.example" },
    { MOMO_PLATFORM_ORIGIN: "https://api.fixture.example", MOMO_PLATFORM_CONSOLE_ORIGIN: "http://localhost:8802" },
  ]) assert.throws(() => readConfig({ ...enabled, ...invalid }), /OIDC/);

  for (const records of [
    [...Array(65)].map(() => provider),
    [provider, { ...provider, organizationId: "7afa20d8-4b75-4a4e-96f8-c52559784cf1" }],
    [provider, { ...provider, id: "7afa20d8-4b75-4a4e-96f8-c52559784cf1" }],
    [provider, { ...provider, id: provider.id.toUpperCase(), organizationId: "7afa20d8-4b75-4a4e-96f8-c52559784cf1" }],
    ...[
      { id: "no-uuid" }, { allowInsecureRequests: true }, { signingAlg: "HS256" },
      { issuer: "http://127.0.0.1:80/issuer" }, { issuer: "https://127.0.0.1/issuer" },
      { issuer: "https://localhost/issuer" }, { issuer: "https://issuer/tenant" },
      { issuer: "https://user:secret@issuer.fixture.example/tenant" }, { issuer: "https://issuer.fixture.example/issuer?query=1" },
      { issuer: "https://issuer.fixture.example/issuer#" }, { issuer: "https://issuer.fixture.example/issuer/.well-known" },
      { issuer: "https://issuer.fixture.example/issuer/%2Ewell-known/config" },
      { issuer: "https://issuer.fixture.example/.well-known/../issuer" },
      { issuer: "https://issuer.fixture.example/issuer/.well-known%2Fconfig" },
      { endpointOrigins: ["https://localhost"] }, { endpointOrigins: ["https://login.fixture.example/path"] },
      { endpointOrigins: ["https://login.fixture.example/"] }, { endpointOrigins: ["https://[::1]"] },
    ].map(override => [{ ...provider, ...override }]),
  ]) {
    await writeFile(file, JSON.stringify(records));
    assert.throws(() => readConfig(enabled), { message: "Invalid platform OIDC provider configuration." });
  }
  await writeFile(file, "x".repeat(32 * 1024 + 1));
  assert.throws(() => readConfig(enabled), /OIDC/);
  await writeFile(file, JSON.stringify([provider]));
  await chmod(file, 0o640);
  assert.throws(() => readConfig(enabled), /OIDC/);
  await chmod(file, 0o600);
  const link = join(dir, "link.json");
  await symlink(file, link);
  assert.throws(() => readConfig({ ...enabled, MOMO_PLATFORM_OIDC_PROVIDERS_FILE: link }), /OIDC/);
  assert.throws(() => readConfig({ ...enabled, MOMO_PLATFORM_OIDC_PROVIDERS_FILE: dir }), /OIDC/);
});
