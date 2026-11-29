import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import type { RuntimeSnapshot } from "../../packages/platform-contracts/src/runtime-snapshot.ts";
import { runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../../scripts/control-omb.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { launchRestartableServer } from "../testing/restartable-server.ts";
import { consoleProbePath, consoleProbeRedeemPath, type ProbePurpose } from "../../packages/platform-contracts/src/workspace-console-probe.ts";

it("retains applied brand, pricing and the real budget gate across outage and runtime restart", async () => {
  const fixture = await launchRestartableServer();
  const { dataDir, url, port, logPath } = fixture;
  const token = `momo_runtime_${"A".repeat(43)}`, workspaceId = "f9c06d2c-d93a-46e4-879c-c3bcb198b992", bindingId = "12ec68c8-3439-421e-b0a1-d04a2d0e13b1";
  const cachePath = join(dataDir, "platform-runtime-settings.json"), secretFile = join(dataDir, "runtime-token");
  const ca = join(dataDir, "fixture.crt"), keyPath = join(dataDir, "fixture.key");
  let child: ChildProcess | undefined;
  let available = true, revision = 1, issued = 0;
  let monthlyUsd: number | undefined = 0.000001;
  let models: RuntimeSnapshot["models"] = null, holdModel = false, streamClosed = false;
  const modelToken = `omb_workspace_${"B".repeat(42)}A`, modelCalls: string[] = [];
  const receipts: Array<{ snapshotRevision: number; installed: { budget: string } }> = [];
  const probes = new Map<string, { nonce: string; purpose: ProbePurpose; deadline: number }>();
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", ca], { stdio: "ignore", timeout: 10_000 });
  const platform = createServer({ cert: readFileSync(ca), key: readFileSync(keyPath) }, async (request, response) => {
    if (!available) { response.writeHead(503).end(); return; }
    if (request.url === "/api/gateway/fixture/openrouter/v1/chat/completions") {
      if (!models || request.headers.authorization !== `Bearer ${modelToken}`) { response.writeHead(403).end(); return; }
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (!models.catalog.openrouter.includes(input.model)) { response.writeHead(403).end(); return; }
      modelCalls.push(input.model);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ id: "fixture-chat", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Managed snapshot model replied" }, finish_reason: null }] })}\n\n`);
      if (holdModel) { response.once("close", () => { streamClosed = true; }); return; }
      response.end(`data: ${JSON.stringify({ id: "fixture-chat", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } })}\n\ndata: [DONE]\n\n`);
      return;
    }
    if (request.headers.authorization !== `Bearer ${token}` || request.headers.origin || request.headers.cookie) { response.writeHead(401).end(); return; }
    if (request.url === consoleProbeRedeemPath && request.method === "POST") {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString()), probe = probes.get(input.ticket);
      if (!probe || probe.nonce !== input.nonce) { response.writeHead(404).end(); return; }
      probes.delete(input.ticket);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: 1, workspaceId, bindingId, actorId: "fixture-admin", purpose: probe.purpose, deadline: probe.deadline }));
      return;
    }
    if (request.url === "/api/platform/v1/runtime/self" && request.method === "GET") {
      issued = Math.max(Date.now(), issued + 1);
      const expiresAt = issued + (models ? 30_000 : 4_000);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ version: 1, bindingId, workspaceId,
        workspaceSlug: "fixture", publicOrigin: "https://workspace.example.test", accessState: "running", revision, settingsRevision: revision,
        issuedAt: issued, expiresAt, applyReceipt: `${expiresAt}.${"A".repeat(43)}`, features: ["branding", "budgets", "pricing", "hostedAccess", ...(models ? ["managedModels"] : [])],
        brand: { name: "Applied & Workspace" }, budgets: monthlyUsd === undefined ? {} : { monthlyUsd },
        billing: { currency: "CNY", prices: { default: { inputPerMillion: 1, outputPerMillion: 2 } } }, models }));
      return;
    }
    if (request.url === "/api/platform/v1/runtime/self/applied" && request.method === "POST") {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk);
      receipts.push(JSON.parse(Buffer.concat(chunks).toString())); response.writeHead(204).end(); return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((done, reject) => { platform.once("error", reject); platform.listen(0, "127.0.0.1", done); });
  const platformOrigin = `https://127.0.0.1:${(platform.address() as AddressInfo).port}`;
  const json = (body: unknown, method = "POST") => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const api = (path: string, init?: RequestInit) => fetch(url + path, { signal: AbortSignal.timeout(5_000), ...init });
  const probe = (purpose: ProbePurpose, headers: Record<string, string> = {}) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const ticket = randomBytes(32).toString("base64url"), nonce = randomBytes(32).toString("base64url");
    probes.set(ticket, { nonce, purpose, deadline: Date.now() + 15_000 });
    const request = httpRequest(url + consoleProbePath, { method: "POST", headers: { host: "workspace.example.test", "content-type": "application/json", ...headers } }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.once("error", reject);
      response.once("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString() }));
    });
    request.once("error", reject); request.setTimeout(10_000, () => request.destroy(new Error("Fixture probe timed out")));
    request.end(JSON.stringify({ version: 1, ticket, nonce }));
  });
  const start = async () => {
    const env = { ...verificationServerEnvironment({}, dataDir, port), MOMO_PLATFORM_ORIGIN: platformOrigin,
      MOMO_PUBLIC_ORIGIN: "https://workspace.example.test", MOMO_WORKSPACE_SLUG: "fixture", MOMO_WORKSPACE_ID: workspaceId, MOMO_WORKSPACE_MEMBERSHIP: "portal",
      MOMO_RUNTIME_BINDING_ID: bindingId, MOMO_RUNTIME_TOKEN_FILE: secretFile, NODE_EXTRA_CA_CERTS: ca,
      OMB_LOOPBACK_TRUST: "owner" };
    const log = openSync(logPath, "a", 0o600);
    try { child = spawn(process.execPath, verificationServerArgs(env), { cwd: fileURLToPath(new URL("../../", import.meta.url)), env, stdio: ["ignore", log, log] }); }
    finally { closeSync(log); }
    await expect.poll(async () => { try { return (await api("/api/health")).status; } catch { return null; } }, { timeout: 30_000 }).toBe(200);
  };
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Runtime budget fixture", "--url", url]) as { bot: { id: string } };
    expect((await api(`/api/bots/${bot.id}/messages`, json({ text: "Record synthetic usage" }))).status).toBe(202);
    expect(await runControlOmb(["wait", "--bot", bot.id, "--timeout", "30", "--url", url])).toMatchObject({ status: "settled" });
    await fixture.stop();
    writeFileSync(secretFile, `${token}\n`, { mode: 0o600 });
    await start();
    await expect.poll(() => receipts.length, { timeout: 20_000 }).toBeGreaterThan(0);
    const month = new Date().toISOString().slice(0, 7), usage = await probe({ kind: "usage-open", month });
    expect(usage.status).toBe(200);
    const page = JSON.parse(usage.body).result;
    expect(page).toMatchObject({ source: "runtime_ledger", appliedSettingsRevision: 1, pricingSync: "fresh", sellingCurrency: "CNY",
      totals: { turns: "1", reportedUsd: "0.01", billableEstimate: "0.000022" } });
    expect(usage.body).not.toContain("Runtime budget fixture"); expect(usage.body).not.toContain(bot.id);
    const exported = await probe({ kind: "usage-export", month, snapshotId: page.snapshotId });
    expect(exported.status).toBe(200); expect(exported.body).toContain(",0.000022,,CNY,");
    expect((await probe({ kind: "usage-open", month }, { cookie: "browser-session=fake" })).status).toBe(403);
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
    expect(await (await api("/api/brand")).json()).toMatchObject({ source: "file", brand: { name: "Applied & Workspace" } });
    expect(await (await api("/api/config")).json()).toMatchObject({ budgets: { monthlyUsd: 0.000001 }, billing: { currency: "CNY" } });
    expect((await api("/api/config", json({ budgets: { monthlyUsd: 0 } }, "PATCH"))).status).toBe(403);
    const checkBudget = async () => {
      const blocked = await api(`/api/bots/${bot.id}/messages`, json({ text: "This must not reach an engine" }));
      expect(blocked.status).toBe(409);
      expect(await blocked.json()).toMatchObject({ code: "spend_cap" });
      expect((await api("/api/health/hosted")).status).toBe(503);
      expect(await (await api("/api/health/engines")).json()).toMatchObject({ engines: 0 });
      expect(await (await api("/api/usage")).json()).toMatchObject({ budget: { exceeded: true }, billing: { currency: "CNY" } });
    };
    await checkBudget();
    available = false;
    await expect.poll(async () => ((await (await api("/api/capabilities")).json()) as { features: { branding: { available: boolean } } }).features.branding.available, { timeout: 8_000 }).toBe(false);
    await checkBudget();
    expect((await probe({ kind: "usage-export", month, snapshotId: page.snapshotId })).status).toBe(503);
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 }); child = undefined;
    const before = receipts.length;
    await start();
    await checkBudget();
    expect(await (await api("/api/brand")).json()).toMatchObject({ brand: { name: "Applied & Workspace" } });
    expect(receipts).toHaveLength(before);
    revision++; monthlyUsd = undefined; available = true;
    await expect.poll(() => receipts.at(-1)?.snapshotRevision, { timeout: 15_000 }).toBe(2);
    expect(receipts.at(-1)?.installed.budget).toBe("retained");
    await checkBudget();
    revision++; monthlyUsd = 0;
    await expect.poll(() => receipts.at(-1)?.snapshotRevision, { timeout: 15_000 }).toBe(3);
    expect(receipts.at(-1)?.installed.budget).toBe("off");
    expect(await (await api("/api/usage")).json()).toMatchObject({ budget: null });
    const blockedModel = await api(`/api/bots/${bot.id}/messages`, json({ text: "No managed model is assigned" }));
    expect(blockedModel.status).toBe(409);
    expect(await blockedModel.json()).not.toMatchObject({ code: "spend_cap" });
    revision++;
    models = { token: modelToken, catalog: { anthropic: [], openai: [], openrouter: ["fixture/model"] } };
    await expect.poll(() => receipts.at(-1)?.snapshotRevision, { timeout: 15_000 }).toBe(4);
    expect(await (await api("/api/capabilities")).json()).toMatchObject({ features: { managedModels: { active: true }, hostedAccess: { active: false } } });
    expect((await api(`/api/bots/${bot.id}/messages`, json({ text: "Use the current assigned model" }))).status).toBe(202);
    expect(await runControlOmb(["wait", "--bot", bot.id, "--timeout", "20", "--url", url])).toMatchObject({ status: "settled" });
    expect(modelCalls).toEqual(["fixture/model"]);
    const transcript = await runControlOmb(["messages", "--bot", bot.id, "--limit", "12", "--url", url]);
    expect(JSON.stringify(transcript)).toContain("Managed snapshot model replied");
    holdModel = true;
    expect((await api(`/api/bots/${bot.id}/messages`, json({ text: "Remain in flight for revocation" }))).status).toBe(202);
    await expect.poll(() => modelCalls.length).toBe(2);
    revision++; models = null;
    await expect.poll(() => receipts.at(-1)?.snapshotRevision, { timeout: 15_000 }).toBe(5);
    await expect.poll(() => streamClosed, { timeout: 5_000 }).toBe(true);
    expect(await (await api("/api/capabilities")).json()).toMatchObject({ features: { managedModels: { active: false } } });
    expect((await api(`/api/bots/${bot.id}/messages`, json({ text: "Removed model must stay unavailable" }))).status).toBe(409);
    expect(modelCalls).toHaveLength(2);
    expect(readFileSync(cachePath, "utf8")).not.toContain(modelToken);
    expect(readFileSync(cachePath, "utf8")).not.toContain(token);
    console.info(JSON.stringify({ runtimeSettingsEvidence: { url, logPath, receipts: receipts.map(({ snapshotRevision, installed }) => ({ snapshotRevision, installed })) } }));
  } finally {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    platform.closeAllConnections(); await new Promise<void>(done => platform.close(() => done()));
    await fixture.close();
    console.info(JSON.stringify({ runtimeSettingsCleanup: { rootRemoved: !existsSync(dataDir) } }));
  }
}, 150_000);
