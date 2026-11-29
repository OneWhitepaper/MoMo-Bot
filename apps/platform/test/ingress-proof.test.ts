import assert from "node:assert/strict";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { clientAddress } from "../src/client-address.ts";
import { readConfig } from "../src/config.ts";
import { PlatformError } from "../src/errors.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";
import { createPlatformServer } from "../src/server.ts";

const secret = "fixture-ingress-secret-" + "i".repeat(32);
const environment = {
  MOMO_PLATFORM_AUTH_SECRET: "fixture-auth-secret-" + "a".repeat(32),
  MOMO_PLATFORM_DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:5432/fixture",
  MOMO_PLATFORM_SMTP_URL: "smtp://127.0.0.1:1025",
  MOMO_PLATFORM_EMAIL_FROM: "fixture@example.test",
};

test("ingress configuration is explicit, exact and independent from the console proof", () => {
  assert.equal(readConfig(environment).ingress, undefined);
  const configured = { ...environment, MOMO_PLATFORM_INGRESS_PEERS: "::ffff:127.0.0.1,::1", MOMO_PLATFORM_INGRESS_SECRET: secret };
  assert.deepEqual(readConfig(configured).ingress, { peers: ["127.0.0.1", "::1"], secret });
  for (const override of [
    { MOMO_PLATFORM_INGRESS_SECRET: undefined }, { MOMO_PLATFORM_INGRESS_PEERS: undefined },
    { MOMO_PLATFORM_INGRESS_PEERS: "127.0.0.0/8" }, { MOMO_PLATFORM_INGRESS_PEERS: "localhost" },
    { MOMO_PLATFORM_INGRESS_SECRET: environment.MOMO_PLATFORM_AUTH_SECRET },
    { MOMO_PLATFORM_TRUSTED_PROXY_PEERS: "127.0.0.1", MOMO_PLATFORM_PROXY_SECRET: secret },
    { MOMO_PLATFORM_INGRESS_SECRET: "replace-with-a-long-random-ingress-secret" },
  ]) assert.throws(() => readConfig({ ...configured, ...override }), /ingress/i);
});

test("an isolated HTTP listener requires one exact peer and one complete ingress proof", async t => {
  const config = { ...createTestConfig("http://127.0.0.1:3001"), ingress: { peers: ["127.0.0.1"], secret } };
  const server = createServer((incoming, response) => {
    try { response.end(JSON.stringify({ address: clientAddress(incoming, config) })); }
    catch (error) {
      response.statusCode = error instanceof PlatformError ? error.status : 500;
      response.end(JSON.stringify({ error: error instanceof PlatformError ? error.code : "unexpected" }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const port = (server.address() as AddressInfo).port;
  const send = (headers: IncomingHttpHeaders | string[] = {}) => new Promise<{ status: number; data: { address?: string; error?: string } }>((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port, path: "/", headers, agent: false }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode!, data: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
      response.on("error", reject);
    });
    outgoing.on("error", reject); outgoing.end();
  });
  assert.deepEqual(await send({ "x-forwarded-for": "203.0.113.9", forwarded: "for=203.0.113.10", "x-real-ip": "203.0.113.11" }), { status: 200, data: { address: "127.0.0.1" } });
  assert.deepEqual(await send({ "x-momo-ingress-secret": secret, "x-momo-ingress-ip": "203.0.113.12" }), { status: 200, data: { address: "203.0.113.12" } });
  assert.deepEqual(await send({ "x-momo-ingress-secret": secret, "x-momo-ingress-ip": "::ffff:203.0.113.13" }), { status: 200, data: { address: "203.0.113.13" } });
  const host = `127.0.0.1:${port}`;
  for (const headers of [
    { "x-momo-ingress-secret": "wrong", "x-momo-ingress-ip": "203.0.113.12" },
    { "x-momo-ingress-secret": secret }, { "x-momo-ingress-ip": "203.0.113.12" },
    { "x-momo-ingress-secret": secret, "x-momo-ingress-ip": "203.0.113.12, 203.0.113.13" },
    ["host", host, "x-momo-ingress-secret", secret, "x-momo-ingress-secret", secret, "x-momo-ingress-ip", "203.0.113.12"],
    ["host", host, "x-momo-ingress-secret", secret, "x-momo-ingress-ip", "203.0.113.12", "X-MoMo-Ingress-Ip", "203.0.113.12"],
  ]) assert.equal((await send(headers)).status, 400);
  config.ingress.peers = ["192.0.2.10"];
  assert.deepEqual(await send({ "x-momo-ingress-secret": secret, "x-momo-ingress-ip": "203.0.113.12" }), { status: 200, data: { address: "127.0.0.1" } });
});

test("the platform applies verified ingress addresses to independent OTP limits", { timeout: 120_000 }, async t => {
  const fixture = await createFixtureDatabase();
  const mailbox = createMailbox();
  const config = { ...createTestConfig("http://127.0.0.1:3001"), ingress: { peers: ["127.0.0.1"], secret } };
  const server = createPlatformServer({ config, pool: fixture.pool, sendMail: mailbox.sendMail });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fixture.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = (ip: string, index: number, proof = secret) => fetch(`${origin}/api/auth/email-otp/send-verification-otp`, {
    method: "POST", headers: { origin: config.origin, "content-type": "application/json", "x-momo-ingress-secret": proof,
      "x-momo-ingress-ip": ip, "x-forwarded-for": `198.51.100.${index}`, "x-momo-client-ip": `192.0.2.${index}` },
    body: JSON.stringify({ email: `ingress-${ip.replaceAll(".", "-")}-${index}@example.test`, type: "sign-in" }),
  });
  for (const ip of ["203.0.113.14", "203.0.113.15"]) {
    for (let index = 1; index <= 5; index++) assert.equal((await send(ip, index)).status, 200);
    assert.equal((await send(ip, 6)).status, 429);
  }
  assert.equal((await send("203.0.113.16", 1, "incorrect")).status, 400);
  assert.equal(mailbox.messages.length, 10);
});
