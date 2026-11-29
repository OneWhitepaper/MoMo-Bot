import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModelRoute } from "../src/model-protocol.ts";
import { readConfig } from "../src/config.ts";
import { exerciseBridgeAuthority, exerciseBridgeDeadline } from "../../../scripts/platform-runtime/native-gateway-fixture.ts";

const desktop = "/api/desktop/gateway";
const workspace = "/api/gateway/fixture-runtime";

test("only exact native POST targets map to fixed relay paths", () => {
  assert.deepEqual(parseModelRoute(`${desktop}/anthropic/v1/messages`), {
    subjectRoute: { kind: "desktop" }, provider: "anthropic", upstreamPath: "/v1/messages",
  });
  assert.deepEqual(parseModelRoute(`${workspace}/openai/v1/responses`), {
    subjectRoute: { kind: "workspace", slug: "fixture-runtime" }, provider: "openai", upstreamPath: "/v1/responses",
  });
  assert.deepEqual(parseModelRoute(`${workspace}/openrouter/v1/chat/completions`), {
    subjectRoute: { kind: "workspace", slug: "fixture-runtime" }, provider: "openrouter", upstreamPath: "/v1/chat/completions",
  });
  for (const path of [
    `${workspace}/openai/v1/responses?stream=true`, `${desktop}/anthropic/v1/messages/count_tokens`,
    `${workspace}/openai/v1/responses/123`, `${workspace}/openai/v1/responses/`,
    `${workspace}/openai/v1%2fresponses`, `${workspace}/openai/v1/./responses`,
    `${workspace}/openai/v1/%2e/responses`, `${workspace}/openai\\v1/responses`,
    `/api/gateway/other%2fwork/openai/v1/responses`, `http://127.0.0.1${desktop}/anthropic/v1/messages`,
  ]) assert.equal(parseModelRoute(path), null, path);
});

test("relay origin is validated separately from management configuration", () => {
  const env = { MOMO_PLATFORM_AUTH_SECRET: "a".repeat(43), MOMO_PLATFORM_DATABASE_URL: "postgresql://fixture.invalid/a",
    MOMO_PLATFORM_SMTP_URL: "smtp://127.0.0.1:1", MOMO_PLATFORM_EMAIL_FROM: "fixture@example.test",
    MOMO_PLATFORM_GATEWAY_ORIGIN: "https://manage.example.test", MOMO_PLATFORM_GATEWAY_CREDENTIAL: Buffer.alloc(32, 7).toString("base64url") };
  const config = readConfig({ ...env, MOMO_PLATFORM_GATEWAY_RELAY_ORIGIN: "https://relay.example.test" });
  assert.equal(config.gatewayRelayOrigin, "https://relay.example.test");
  assert.equal(config.gateway?.origin, "https://manage.example.test");
  assert.equal(readConfig(env).gatewayRelayOrigin, undefined);
  for (const value of ["https://relay.example.test/", "https://relay.example.test/x", "http://relay.example.test", "https://user@relay.example.test", "https://relay.example.test?q=1"]) {
    assert.throws(() => readConfig({ ...env, MOMO_PLATFORM_GATEWAY_RELAY_ORIGIN: value }));
  }
});

test("workspace authorities and malformed bridge requests fail before the native relay", { timeout: 120_000 }, async () => {
  await exerciseBridgeAuthority();
});

for (const phase of ["authorization", "key-acquisition", "pool-acquisition", "stream"] as const) {
  test(`the total deadline closes ${phase} and cancels only its owned work`, { timeout: 120_000 }, async t => {
    const original = globalThis.setTimeout;
    let expire: (() => void) | undefined;
    t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimeout>) => {
      if (args[1] === 30 * 60_000) expire = () => args[0](...args.slice(2));
      return original(...args);
    });
    await exerciseBridgeDeadline(phase, () => {
      assert.ok(expire, "The real bridge total-deadline callback must have been scheduled");
      expire();
    });
  });
}
