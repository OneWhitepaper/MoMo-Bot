import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, request, type RequestOptions } from "node:https";
import type { IncomingMessage } from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeProbeTransport, isPublicProbeAddress, readRuntimeProbeConfig, runtimeProbeDestination } from "../src/runtime-probe-transport.ts";

test("runtime probe policy allows only the dedicated HTTPS suffix and configured ports", () => {
  assert.equal(readRuntimeProbeConfig({}), undefined);
  for (const suffix of ["runtime", "127.0.0.1", "https://runtime.example.test", "*.example.test", "runtime.example.test/", "runtime.example.test."]) {
    assert.throws(() => readRuntimeProbeConfig({ MOMO_PLATFORM_RUNTIME_PROBE_SUFFIX: suffix }));
  }
  const config = readRuntimeProbeConfig({ MOMO_PLATFORM_RUNTIME_PROBE_SUFFIX: "runtime.example.test" })!;
  assert.deepEqual(config.ports, [443]);
  assert.equal(runtimeProbeDestination(config, "https://tenant.runtime.example.test").hostname, "tenant.runtime.example.test");
  for (const origin of ["https://runtime.example.test", "https://fakeruntime.example.test", "https://tenant.runtime.example.test.evil.test", "http://tenant.runtime.example.test", "https://tenant.runtime.example.test/", "https://tenant.runtime.example.test:444", "https://user@tenant.runtime.example.test", "https://127.0.0.1"]) {
    assert.throws(() => runtimeProbeDestination(config, origin), { status: 503 });
  }
});

test("runtime probe resolution rejects every non-public answer and is bounded by cancellation", async () => {
  for (const address of ["0.0.0.0", "10.1.2.3", "100.64.1.2", "127.0.0.1", "169.254.169.254", "172.18.1.2", "192.0.0.8", "192.168.1.2", "198.18.0.1", "203.0.113.1", "224.0.0.1", "255.255.255.255", "::1", "::ffff:8.8.8.8", "fc00::1", "fe80::1", "64:ff9b::808:808", "2001:db8::1", "2002::1", "3fff::1", "ff00::1"]) assert.equal(isPublicProbeAddress(address), false, address);
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isPublicProbeAddress(address), true, address);
  const config = { hostnameSuffix: "runtime.example.test", ports: [443] }, input = { version: 1 as const, ticket: "A".repeat(43), nonce: "B".repeat(42) + "A" };
  const mixed = createRuntimeProbeTransport(config, { lookup: async () => [{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }] });
  await assert.rejects(mixed("https://tenant.runtime.example.test", input, new AbortController().signal), { status: 503 });
  const controller = new AbortController(), stalled = createRuntimeProbeTransport(config, { lookup: () => new Promise(() => {}) });
  const pending = stalled("https://tenant.runtime.example.test", input, controller.signal); controller.abort();
  await assert.rejects(pending, { status: 503 });
});

test("runtime transport pins its checked address and SNI, and refuses redirects, null bodies and truncated payloads", async t => {
  const root = mkdtempSync(join(tmpdir(), "momo-probe-egress-"));
  const certFile = join(root, "cert.pem"), keyFile = join(root, "key.pem"), hostname = "tenant.runtime.example.test";
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${hostname}`, "-addext", `subjectAltName=DNS:${hostname}`, "-keyout", keyFile, "-out", certFile], { stdio: "ignore", timeout: 10_000 });
  const cert = readFileSync(certFile), key = readFileSync(keyFile);
  let mode: "ok" | "redirect" | "empty" | "over-limit" | "truncated" = "ok", calls = 0;
  const server = createServer({ cert, key }, (req, res) => {
    calls++; assert.equal(req.url, "/api/internal/momo/workspace-console"); assert.equal(req.headers.cookie, undefined); assert.equal(req.headers.authorization, undefined);
    req.resume();
    if (mode === "redirect") { res.writeHead(302, { location: "https://127.0.0.1/forbidden" }).end(); return; }
    if (mode === "empty") { res.writeHead(204).end(); return; }
    if (mode === "truncated") { res.writeHead(200, { "content-type": "application/json", "content-length": 500 }); res.write("{}"); res.socket?.destroy(); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(mode === "over-limit" ? "x".repeat(65_537) : "{}");
  });
  t.after(async () => { await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }); await rm(root, { recursive: true, force: true }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  let resolved = 0, pinned = 0;
  const localRequest = ((url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    assert.equal(url.hostname, hostname); assert.equal(options.servername, hostname); assert.equal(options.rejectUnauthorized, true); assert.equal(options.agent, false);
    const check = options.lookup as LookupFunction;
    check(hostname, { all: true }, (error, addresses) => { assert.equal(error, null); assert.deepEqual(addresses, [{ address: "8.8.8.8", family: 4 }]); pinned++; });
    const local: LookupFunction = (_host, lookupOptions, done) => lookupOptions.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4);
    return request(url, { ...options, lookup: local, ca: cert }, callback);
  }) as typeof request;
  const transport = createRuntimeProbeTransport({ hostnameSuffix: "runtime.example.test", ports: [port] }, {
    lookup: async requested => { assert.equal(requested, hostname); resolved++; return [{ address: "8.8.8.8", family: 4 }]; }, request: localRequest,
  });
  const input = { version: 1 as const, ticket: "A".repeat(43), nonce: "A".repeat(43) }, origin = `https://${hostname}:${port}`;
  assert.equal(await (await transport(origin, input, AbortSignal.timeout(3_000))).text(), "{}");
  for (const value of ["redirect", "empty", "over-limit", "truncated"] as const) {
    mode = value; await assert.rejects(transport(origin, input, AbortSignal.timeout(3_000)), { status: 503 });
  }
  assert.equal(calls, 5); assert.equal(resolved, 5); assert.equal(pinned, 5);
});
