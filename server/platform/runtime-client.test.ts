import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { createRuntimeSnapshotClient, runtimeClientConfiguration } from "./runtime-client.ts";
import { createRuntimeSettings, type RuntimeSnapshotBinding } from "./runtime-settings.ts";

const token = `momo_runtime_${"A".repeat(43)}`;
let root: string, cert: Buffer, key: Buffer, originalCAs: string[];
const servers: Server[] = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "momo-runtime-tls-"));
  const certPath = join(root, "cert.pem"), keyPath = join(root, "key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { stdio: "ignore", timeout: 10_000 });
  cert = readFileSync(certPath); key = readFileSync(keyPath);
  originalCAs = getCACertificates("default");
  setDefaultCACertificates([...originalCAs, cert.toString()]);
});
afterEach(async () => {
  if (originalCAs) setDefaultCACertificates(originalCAs);
  await Promise.all(servers.splice(0).map(async server => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); }));
  await removeTempDir(root);
});

const bindingIdentity = { publicOrigin: "https://workspace.example.test", workspaceSlug: "work", workspaceId: "f9c06d2c-d93a-46e4-879c-c3bcb198b992",
  bindingId: "12ec68c8-3439-421e-b0a1-d04a2d0e13b1" };
const now = 1_795_334_400_000;
const response = (revision: number) => ({ ...bindingIdentity,
  version: 1, accessState: "running", features: ["branding", "budgets"], revision, settingsRevision: revision, issuedAt: now + revision,
  expiresAt: now + 59_000, applyReceipt: `${now + 59_000}.${"A".repeat(43)}`, brand: { name: `Workspace ${revision}` }, budgets: { monthlyUsd: 3 }, billing: {}, models: null,
});
async function listener(handle: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer({ key, cert }, handle);
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function connect(platformOrigin: string) {
  const binding: RuntimeSnapshotBinding = { ...bindingIdentity, platformOrigin };
  const cachePath = join(root, "applied.json");
  const state = createRuntimeSettings({ binding, cachePath, now: () => now });
  const client = createRuntimeSnapshotClient({ platformOrigin, token, state });
  return { state, cachePath, client };
}

it("authenticates exact HTTPS paths and waits for durable installation and ACK before issuing another poll", async () => {
  const seen: string[] = [];
  let receipt: unknown;
  let entered!: () => void, release!: () => void;
  const ackEntered = new Promise<void>(resolve => { entered = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const origin = await listener(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}` || req.headers.origin || req.headers.cookie) { res.writeHead(400).end(); return; }
    seen.push(`${req.method} ${req.url}`);
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(response(1)));
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      receipt = JSON.parse(Buffer.concat(chunks).toString());
      entered();
      await barrier;
      res.writeHead(204).end();
    }
  });
  const { client, cachePath, state } = connect(origin);
  try {
    const first = client.refresh();
    await ackEntered;
    const second = client.refresh();
    expect(state.live()?.revision).toBe(1);
    expect(JSON.parse(readFileSync(cachePath, "utf8"))).toMatchObject({ revision: 1, settings: { brand: { name: "Workspace 1" } } });
    expect(receipt).toEqual({ version: 1, snapshotRevision: 1, settingsRevision: 1, issuedAt: now + 1,
      receipt: response(1).applyReceipt, installed: { branding: "configured", budget: "configured", pricing: "unset" } });
    expect(seen).toEqual(["GET /api/platform/v1/runtime/self", "POST /api/platform/v1/runtime/self/applied"]);
    release();
    expect(await first).toBe(true);
    expect(await second).toBe(true);
    expect(seen).toHaveLength(2);
  } finally { release(); client.close(); }
});

it("rejects redirects, malformed streams and rejected application, retaining settings without authority", async () => {
  let redirectHits = 0;
  const alternate = await listener((_req, res) => { redirectHits++; res.end(); });
  let mode: "ok" | "redirect" | "oversized" | "conflict" = "ok";
  let revision = 0;
  const origin = await listener((req, res) => {
    if (req.method === "POST") { req.resume(); res.writeHead(mode === "conflict" ? 409 : 204).end(); return; }
    if (mode === "redirect") { res.writeHead(302, { location: alternate }).end(); return; }
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "oversized") { res.write(" ".repeat(300_000)); res.end(" ".repeat(300_000)); return; }
    res.end(JSON.stringify(response(++revision)));
  });
  const { client, state } = connect(origin);
  try {
    expect(await client.refresh()).toBe(true);
    mode = "redirect";
    expect(await client.refresh()).toBe(false);
    expect(redirectHits).toBe(0);
    expect(state.live()).toBeNull();
    expect(state.settings().budgets.monthlyUsd).toBe(3);
    mode = "ok";
    expect(await client.refresh()).toBe(true);
    mode = "oversized";
    expect(await client.refresh()).toBe(false);
    expect(state.live()).toBeNull();
    mode = "conflict";
    expect(await client.refresh()).toBe(false);
    expect(state.live()).toBeNull();
    expect(state.settings().brand?.name).toBe("Workspace 3");
  } finally { client.close(); }
});

it("times out a stalled HTTPS body without reporting applied settings", async () => {
  const seen: string[] = [];
  const origin = await listener((req, res) => {
    seen.push(req.method ?? "");
    res.writeHead(200, { "content-type": "application/json" }).write("{");
  });
  const { client, state } = connect(origin);
  try {
    const start = performance.now();
    expect(await client.refresh()).toBe(false);
    expect(performance.now() - start).toBeGreaterThanOrEqual(4_900);
    expect(performance.now() - start).toBeLessThan(7_000);
    expect(state.live()).toBeNull();
    expect(seen).toEqual(["GET"]);
  } finally { client.close(); }
}, 10_000);

it("only reads an owned private credential file for fully configured hosted identity", () => {
  const path = join(root, "runtime-token");
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  const env = { MOMO_PLATFORM_ORIGIN: "https://platform.example.test", MOMO_PUBLIC_ORIGIN: bindingIdentity.publicOrigin,
    MOMO_WORKSPACE_SLUG: bindingIdentity.workspaceSlug, MOMO_WORKSPACE_ID: bindingIdentity.workspaceId,
    MOMO_RUNTIME_BINDING_ID: bindingIdentity.bindingId, MOMO_RUNTIME_TOKEN_FILE: path };
  expect(runtimeClientConfiguration(env)).toEqual({ binding: { ...bindingIdentity, platformOrigin: env.MOMO_PLATFORM_ORIGIN }, token });
  for (const field of Object.keys(env)) expect(runtimeClientConfiguration({ ...env, [field]: undefined })).toBeNull();
  expect(runtimeClientConfiguration({ ...env, OMB_DESKTOP_PARENT: "1" })).toBeNull();
  expect(runtimeClientConfiguration({ ...env, OMB_ADMIN_URL: "https://wrong.example.test" })).toBeNull();
  expect(runtimeClientConfiguration({ ...env, MOMO_RUNTIME_TOKEN_FILE: "runtime-token" })).toBeNull();
  writeFileSync(path, `${token}\n${token}\n`);
  expect(runtimeClientConfiguration(env)).toBeNull();
});

it("finishes expired-policy cleanup before preparing a newer response", async () => {
  let revision = 0, expiring!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { expiring = resolve; });
  const barrier = new Promise<void>(resolve => { finish = resolve; });
  const origin = await listener((req, res) => {
    if (req.method === "POST") { req.resume(); res.writeHead(204).end(); return; }
    const issuedAt = Date.now(), current = ++revision;
    const expiresAt = issuedAt + (current === 1 ? 300 : 60_000);
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ...response(current), issuedAt, expiresAt, applyReceipt: `${expiresAt}.${"A".repeat(43)}` }));
  });
  const state = createRuntimeSettings({ binding: { ...bindingIdentity, platformOrigin: origin }, cachePath: join(root, "serialized.json") });
  const prepared: number[] = [];
  const client = createRuntimeSnapshotClient({ platformOrigin: origin, token, state,
    beforeInstall: async snapshot => { prepared.push(snapshot.revision); },
    changed: async () => { if (!state.live()) { expiring(); await barrier; } },
  });
  try {
    expect(await client.refresh()).toBe(true);
    await started;
    const replacement = client.refresh();
    await expect.poll(() => revision).toBe(2);
    expect(prepared).toEqual([1]);
    expect(state.live()).toBeNull();
    finish();
    expect(await replacement).toBe(true);
    expect(prepared).toEqual([1, 2]);
    expect(state.live()?.revision).toBe(2);
  } finally { finish(); client.close(); }
});
