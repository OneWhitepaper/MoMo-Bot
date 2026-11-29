import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as httpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { createServer as httpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterAll, beforeAll, expect, it } from "vitest";
import { consoleProbePath, consoleProbeRedeemPath, type ProbeInput, type ProbePurpose, type ProbeWork, type SlackProbePurpose, type SlackProbeResult } from "../../packages/platform-contracts/src/workspace-console-probe.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { appendUsage } from "../usage-ledger.ts";
import { createWorkspaceConsoleProbe } from "./workspace-console-probe.ts";
import { createWorkspaceUsageReports } from "./workspace-usage-report.ts";
import type { RuntimeUsagePage } from "../../packages/platform-contracts/src/workspace-usage.ts";

let root: string, certificate: Buffer, key: Buffer, originalCAs: string[];
const servers: HttpServer[] = [];
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "momo-console-probe-"));
  const certPath = join(root, "cert.pem"), keyPath = join(root, "key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { stdio: "ignore", timeout: 10_000 });
  certificate = readFileSync(certPath); key = readFileSync(keyPath);
  originalCAs = getCACertificates("default"); setDefaultCACertificates([...originalCAs, certificate.toString()]);
});
afterAll(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); })));
  setDefaultCACertificates(originalCAs); await removeTempDir(root);
});
async function listen(server: HttpServer, scheme: string): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return `${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const identity = { workspaceId: "78fe8289-6f79-491d-a304-c89bb3aa8fd3", bindingId: "61ca3aa9-c314-4708-baa6-22d147042630" };
const token = `momo_runtime_${"A".repeat(43)}`;
async function fixture(slack?: (purpose: SlackProbePurpose, signal: AbortSignal) => Promise<SlackProbeResult>) {
  const pending = new Map<string, { nonce: string; work: ProbeWork }>();
  let release!: () => void;
  const pause = new Promise<void>(resolve => { release = resolve; });
  let redemptions = 0, live = true, reply: "normal" | "wrong-binding" | "redirect" | "oversize" | "expired" | "offline" = "normal";
  let paused = false;
  const platformOrigin = await listen(httpsServer({ key, cert: certificate }, async (req, res) => {
    redemptions++;
    if (req.url !== consoleProbeRedeemPath || req.method !== "POST" || req.headers.authorization !== `Bearer ${token}` || req.headers.cookie || req.headers.origin) {
      req.resume(); res.writeHead(401).end(); return;
    }
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString()) as ProbeInput, ticket = pending.get(input.ticket);
    if (reply === "offline") { res.writeHead(503).end(); return; }
    if (reply === "redirect") { res.writeHead(302, { location: `${platformOrigin}/forbidden` }).end(); return; }
    if (!ticket || ticket.nonce !== input.nonce) { res.writeHead(404).end(); return; }
    pending.delete(input.ticket);
    if (paused) await pause;
    res.writeHead(200, { "content-type": "application/json" });
    if (reply === "oversize") { res.end(" ".repeat(66_000)); return; }
    res.end(JSON.stringify({ ...ticket.work, ...(reply === "wrong-binding" ? { bindingId: "78184089-1d53-446d-ad21-937070a037c5" } : {}), ...(reply === "expired" ? { deadline: Date.now() - 1 } : {}) }));
  }), "https");
  const dataDir = mkdtempSync(join(root, "data-")), month = new Date().toISOString().slice(0, 7);
  await appendUsage(dataDir, { botId: "PRIVATE_BOT", botName: "PRIVATE_NAME", threadId: "PRIVATE_THREAD", instanceId: "test", driverKind: "fixture", model: "synthetic-model", input: 1, output: 2, costUsd: 0.1, trigger: { kind: "owner" } });
  const reports = createWorkspaceUsageReports({ dataDir, current: () => live ? { ...identity, prices: null, currency: "USD", appliedSettingsRevision: null, pricingSync: "unset" } : null });
  const handler = createWorkspaceConsoleProbe({ binding: { ...identity, workspaceSlug: "fixture", publicOrigin: "https://workspace.example.test", platformOrigin }, token,
    live: () => live ? { ...identity, accessState: "running", expiresAt: Date.now() + 60_000 } : null, reports, slack });
  const runtimeOrigin = await listen(httpServer(async (req, res) => {
    if (!await handler(req, res)) { req.resume(); res.writeHead(404).end(); }
  }), "http");
  const mint = (purpose: ProbePurpose = { kind: "usage-open", month }): ProbeInput => {
    const ticket = randomBytes(32).toString("base64url"), nonce = randomBytes(32).toString("base64url");
    pending.set(ticket, { nonce, work: { version: 1, ...identity, actorId: "fixture-actor", deadline: Date.now() + 15_000, purpose } });
    return { version: 1, ticket, nonce };
  };
  const request = (input: unknown, extra: { headers?: Record<string, string>; path?: string; method?: string } = {}) => new Promise<Response>((resolve, reject) => {
    const outgoing = httpRequest(`${runtimeOrigin}${extra.path ?? consoleProbePath}`, {
      method: extra.method ?? "POST", headers: { host: "workspace.example.test", "content-type": "application/json", ...extra.headers },
    }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.once("error", reject);
      response.once("end", () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers: response.headers as Record<string, string> })));
    });
    outgoing.once("error", reject); outgoing.setTimeout(10_000, () => outgoing.destroy(new Error("Fixture request timed out")));
    outgoing.end(typeof input === "string" ? input : JSON.stringify(input));
  });
  return { reports, month, request, mint, redemptions: () => redemptions, setLive: (value: boolean) => { live = value; }, setReply: (value: typeof reply) => { reply = value; },
    pause: () => { paused = true; }, release };
}

it("redeems a purpose once before reading a bound ledger and echoes the request identity", async () => {
  const f = await fixture(), input = f.mint(), response = await f.request(input);
  expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json() as { result: RuntimeUsagePage };
  expect(body).toMatchObject({ version: 1, ...identity, nonce: input.nonce, result: { rowCount: 1, totals: { turns: "1", reportedUsd: "0.1" } } });
  expect(JSON.stringify(body)).not.toContain(input.ticket); expect(JSON.stringify(body)).not.toContain("PRIVATE_");
  expect((await f.request(input)).status).toBe(404);
  const csvInput = f.mint({ kind: "usage-export", month: f.month, snapshotId: body.result.snapshotId }), csvResponse = await f.request(csvInput);
  expect(csvResponse.status).toBe(200); expect(csvResponse.headers.get("content-type")).toBe("text/csv; charset=utf-8");
  expect(csvResponse.headers.get("x-momo-probe-nonce")).toBe(csvInput.nonce);
  expect(csvResponse.headers.get("x-momo-probe-binding")).toBe(identity.bindingId);
  const bytes = new Uint8Array(await csvResponse.arrayBuffer());
  expect(Number(csvResponse.headers.get("x-momo-probe-bytes"))).toBe(bytes.length);
  expect(new TextDecoder().decode(bytes)).toContain("synthetic-model");
});

it("denies browser credentials, wrong Host, malformed targets and over-limit input before redemption", async () => {
  const f = await fixture();
  const forged: Record<string, string>[] = [{ cookie: "session=fake" }, { origin: "https://console.example.test" }, { authorization: "Bearer fake" }, { host: "other.example.test" }];
  for (const headers of forged) {
    expect((await f.request(f.mint(), { headers })).status).toBe(403);
  }
  expect((await f.request(f.mint(), { path: `${consoleProbePath}?ignored=true` })).status).toBe(400);
  expect((await f.request({ ...f.mint(), workspaceId: identity.workspaceId })).status).toBe(400);
  expect((await f.request("x".repeat(4_097))).status).toBe(413);
  expect(f.redemptions()).toBe(0);
  f.setLive(false);
  expect((await f.request(f.mint())).status).toBe(503); expect(f.redemptions()).toBe(0);
});

it("rejects mismatched, expired, oversized, redirected and unavailable redemption without leaking tickets", async () => {
  const f = await fixture();
  for (const mode of ["wrong-binding", "expired", "oversize", "redirect", "offline"] as const) {
    f.setReply(mode); const input = f.mint(), response = await f.request(input);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(input.ticket);
  }
  expect(f.redemptions()).toBe(5);
});

it("bounds active handlers and rechecks the lease after redemption before reading", async () => {
  const f = await fixture(); f.pause();
  const pending = [f.request(f.mint()), f.request(f.mint()), f.request(f.mint()), f.request(f.mint())];
  try {
    await expect.poll(f.redemptions).toBe(4);
    expect((await f.request(f.mint())).status).toBe(429); expect(f.redemptions()).toBe(4);
    f.setLive(false);
  } finally { f.release(); }
  for (const response of await Promise.all(pending)) expect(response.status).toBe(503);
});

it("closes a stalled redemption within the whole request deadline without retrying", async () => {
  const f = await fixture(); f.pause(); const start = performance.now();
  try {
    const response = await f.request(f.mint());
    expect(response.status).toBe(503); expect(performance.now() - start).toBeLessThan(9_500); expect(f.redemptions()).toBe(1);
  } finally { f.release(); }
}, 12_000);


it("dispatches only a redeemed Slack purpose, with no grant or account data in its result", async () => {
  const slack = { kind: "slack-view", botId: "exact-bot", grantDigest: "a".repeat(64) } as const;
  const seen: SlackProbePurpose[] = [];
  const f = await fixture(async (purpose, signal) => {
    signal.throwIfAborted(); seen.push(purpose);
    return { decision: "allowed", botId: purpose.botId, level: "chat" };
  });
  const input = f.mint(slack), response = await f.request(input);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ version: 1, ...identity, nonce: input.nonce, result: { decision: "allowed", botId: slack.botId, level: "chat" } });
  expect((await f.request(input)).status).toBe(404);
  expect(seen).toEqual([slack]);
});
