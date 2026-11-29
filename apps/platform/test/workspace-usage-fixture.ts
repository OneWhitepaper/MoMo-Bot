import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { consoleProbePath, consoleProbeRedeemPath } from "../../../packages/platform-contracts/src/workspace-console-probe.ts";
import { appendUsage } from "../../../server/usage-ledger.ts";
import { createWorkspaceConsoleProbe } from "../../../server/platform/workspace-console-probe.ts";
import { createWorkspaceUsageReports } from "../../../server/platform/workspace-usage-report.ts";
import { bindWorkspaceRuntime } from "../src/workspace-access.ts";
import { transaction } from "../src/database.ts";
import type { RuntimeProbeTransport } from "../src/runtime-probe-transport.ts";
import { fixtureAccountWorkspace, startRuntimePlatformFixture } from "./runtime-fixture.ts";

export async function workspaceUsageFixture() {
  const root = mkdtempSync(join(tmpdir(), "momo-workspace-http-")), servers: Server[] = [], priorCAs = getCACertificates("default");
  let platform: Awaited<ReturnType<typeof startRuntimePlatformFixture>> | undefined;
  const close = async () => {
    try { await platform?.close(); }
    finally {
      await Promise.all(servers.map(server => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); })));
      setDefaultCACertificates(priorCAs); await rm(root, { recursive: true, force: true });
    }
  };
  try {
    const certPath = join(root, "cert.pem"), keyPath = join(root, "key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { stdio: "ignore", timeout: 10_000 });
    const cert = readFileSync(certPath), key = readFileSync(keyPath); setDefaultCACertificates([...priorCAs, cert.toString()]);
    const destinations = new Map<string, string>();
    let beforeReply: (() => Promise<void>) | undefined, beforeRuntimeRequest: ((response: ServerResponse) => Promise<void>) | undefined;
    let corrupt = false, calls = 0;
    const transport: RuntimeProbeTransport = async (origin, input, signal) => {
      const target = destinations.get(origin); if (!target) throw new Error("Unknown fixture origin");
      calls++;
      const response = await new Promise<Response>((resolve, reject) => {
        const outgoing = httpRequest(`${target}${consoleProbePath}`, { method: "POST", signal,
          headers: { host: new URL(origin).host, "content-type": "application/json" } }, incoming => {
          const chunks: Buffer[] = []; incoming.on("data", chunk => chunks.push(chunk)); incoming.once("error", reject);
          incoming.once("end", () => resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers: incoming.headers as Record<string, string> })));
        });
        outgoing.once("error", reject); outgoing.end(JSON.stringify(input));
      });
      if (beforeReply) await beforeReply();
      if (corrupt) return Response.json({ raw: "PRIVATE_UPSTREAM_BODY" });
      return response;
    };
    platform = await startRuntimePlatformFixture({ runtimeSnapshots: true, runtimeProbeTransport: transport });
    const api = platform;
    async function listen(server: Server, scheme = "http") {
      servers.push(server); await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
      return `${scheme}://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }
    const machineOrigin = await listen(createTlsServer({ key, cert }, async (req, res) => {
      if (req.url !== consoleProbeRedeemPath) { req.resume(); res.writeHead(404).end(); return; }
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
      const reply = await fetch(`${api.platformOrigin}${consoleProbeRedeemPath}`, { method: "POST", headers: { "content-type": "application/json", authorization: String(req.headers.authorization ?? "") }, body: Buffer.concat(chunks) });
      res.writeHead(reply.status, { "content-type": "application/json" }).end(Buffer.from(await reply.arrayBuffer()));
    }), "https");
    const [ownerA, ownerB] = await Promise.all([api.login("usage-owner-a@example.test"), api.login("usage-owner-b@example.test")]);
    const [workspace, other] = await Promise.all([fixtureAccountWorkspace(api, ownerA.cookie, "Usage A"), fixtureAccountWorkspace(api, ownerB.cookie, "Usage B")]);
    const binding = await transaction(api.pool, db => bindWorkspaceRuntime(db, { kind: "operator", id: "usage-fixture" }, workspace.id, "https://fixture.runtime.example.test"));
    await api.pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [workspace.id]);
    const dataDir = mkdtempSync(join(root, "data-")), month = new Date().toISOString().slice(0, 7);
    const identity = { workspaceId: workspace.id, bindingId: binding.bindingId };
    let live = true;
    const reports = createWorkspaceUsageReports({ dataDir, current: () => live ? { ...identity, prices: { default: { inputPerMillion: 10, outputPerMillion: 20 } }, currency: "USD", appliedSettingsRevision: 4, pricingSync: "fresh" } : null });
    const handler = createWorkspaceConsoleProbe({ binding: { ...identity, workspaceSlug: workspace.slug, publicOrigin: "https://fixture.runtime.example.test", platformOrigin: machineOrigin }, token: binding.token,
      live: () => live ? { ...identity, accessState: "running", expiresAt: Date.now() + 60_000 } : null, reports });
    const runtime = await listen(createServer(async (req, res) => {
      if (beforeRuntimeRequest) await beforeRuntimeRequest(res);
      if (res.destroyed || res.writableEnded) { req.resume(); return; }
      if (!await handler(req, res)) res.writeHead(404).end();
    }));
    destinations.set("https://fixture.runtime.example.test", runtime);
    const book = (model: string) => appendUsage(dataDir, { botId: "PRIVATE_BOT", botName: "PRIVATE_NAME", threadId: "PRIVATE_THREAD", instanceId: "fixture", driverKind: "fixture", model, input: 1, output: 2, costUsd: 0.125, trigger: { kind: "owner" } });
    const get = (query = `month=${month}`, csv = false, cookie = ownerA.cookie, id = workspace.id) => api.request(`/api/platform/v1/workspaces/${id}/runtime-usage${csv ? ".csv" : ""}?${query}`, { headers: { cookie } });
    return { ...api, runtimeFixtureRoot: root, runtimeOrigin: runtime, machineOrigin, workspace, other, ownerA, ownerB, binding, month, book, get, calls: () => calls, close,
      corrupt: () => { corrupt = true; }, offline: () => { live = false; }, beforeReply: (fn: () => Promise<void>) => { beforeReply = fn; },
      beforeRuntime: (fn?: (response: ServerResponse) => Promise<void>) => { beforeRuntimeRequest = fn; } };
  } catch (error) { await close(); throw error; }
}
