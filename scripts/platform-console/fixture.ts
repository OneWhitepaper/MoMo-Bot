import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createPlatformServer } from "../../apps/platform/src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "../../apps/platform/test/fixture.ts";
import { createManagementGatewayFixture, verifyPricingFixtureBinary } from "../platform-gateway/management-fixture.mjs";
import { startWorkspaceConsoleFixture, workspaceFixtureProbeTransport } from "./workspace-console-fixture.ts";
import { startSoftwarePlansFixture } from "./software-plans-fixture.ts";
import { workspacePortalFixture } from "./workspace-portal-fixture.ts";

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!server.listening) return resolve();
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

const repo = fileURLToPath(new URL("../../", import.meta.url));
const args = process.argv.slice(2);
const operatorConsole = args.length === 1 && args[0] === "--operator-console";
const workspaceConsole = operatorConsole || args.length === 1 && args[0] === "--workspace-console";
const softwarePlans = args.length === 1 && args[0] === "--software-plans";
const workspacePortal = args.length === 1 && args[0] === "--workspace-portal";
if (args.length && !workspaceConsole && !softwarePlans && !workspacePortal && (args.length !== 2 || !["--gateway-binary", "--pricing-gateway-binary", "--z1-pricing-gateway-binary"].includes(args[0]!))) throw new Error("Usage: fixture.ts [--workspace-console | --operator-console | --software-plans | --workspace-portal | --gateway-binary /absolute/path/to/local-binary | --pricing-gateway-binary /absolute/path/to/accepted-pricing-binary | --z1-pricing-gateway-binary /absolute/path/to/candidate-pricing-binary]");
const pricing = args[0] === "--pricing-gateway-binary" || args[0] === "--z1-pricing-gateway-binary";
const pricingComposition = args[0] === "--z1-pricing-gateway-binary" ? "z1-candidate" : "m5";
if (pricing) await verifyPricingFixtureBinary(args[1]!, pricingComposition);
const consoleOutput = join(repo, "apps/console/.output");
await access(join(consoleOutput, "server/index.mjs")).catch(() => { throw new Error("Build the console first: pnpm console:build"); });
const evidence = await mkdtemp(join(tmpdir(), "momo-console-fixture-"));
const temporaryHome = join(evidence, "home");
await mkdir(temporaryHome);
const stopSignal = new AbortController();
const logPath = join(evidence, "console.log");
const log = createWriteStream(logPath, { flags: "a" });
let logFailure: Error | undefined;
log.on("error", cause => {
  logFailure ??= new Error(`Could not write fixture log ${logPath}: ${cause.message}`, { cause });
  stopSignal.abort(logFailure);
});
const logClosed = new Promise<void>(resolve => log.once("close", resolve));
const cleanup: Array<() => Promise<unknown>> = [async () => {
  try {
    if (!log.destroyed && !log.writableEnded) log.end();
    await logClosed;
    if (logFailure) throw logFailure;
  } finally { await rm(temporaryHome, { recursive: true, force: true }); }
}];
let stopping: Promise<void> | undefined;
async function stop(): Promise<void> {
  stopping ??= (async () => {
    for (const action of cleanup.toReversed()) {
      try { await action(); }
      catch (error) { console.error("Fixture cleanup failed:", error instanceof Error ? error.message : error); process.exitCode = 1; }
    }
  })();
  return stopping;
}

process.once("SIGINT", () => stopSignal.abort());
process.once("SIGTERM", () => stopSignal.abort());

try {
  const ownedOutput = join(temporaryHome, "console");
  const snapshotConsole = workspaceConsole || softwarePlans || workspacePortal;
  if (snapshotConsole) await cp(consoleOutput, ownedOutput, { recursive: true, verbatimSymlinks: true });
  const consoleEntry = join(snapshotConsole ? ownedOutput : consoleOutput, "server/index.mjs");
  const database = await createFixtureDatabase(stopSignal.signal);
  cleanup.push(database.close);
  const gatewayFixture = args[1] ? await createManagementGatewayFixture({ binary: args[1], signal: stopSignal.signal, pricing, ...(pricing ? { pricingComposition } : {}) }) : undefined;
  if (gatewayFixture) cleanup.push(gatewayFixture.close);
  let pricingTransportEnabled = true;
  let managementOrigin = gatewayFixture?.managementOrigin;
  if (pricing && gatewayFixture) {
    const target = new URL(gatewayFixture.managementOrigin);
    const gate = createServer((incoming, outgoing) => {
      if (!incoming.url?.startsWith("/internal/momo/v1/") || incoming.url.startsWith("//") || incoming.url.includes("\\") || stopSignal.signal.aborted) { outgoing.writeHead(400).end(); return; }
      if (!pricingTransportEnabled && /^\/internal\/momo\/v1\/accounts\/[^/]+\/model-price\?/.test(incoming.url)) { outgoing.writeHead(503, { "cache-control": "no-store" }).end(); return; }
      const proxy = httpRequest({ hostname: "127.0.0.1", port: Number(target.port), path: incoming.url, method: incoming.method, headers: { ...incoming.headers, host: target.host }, timeout: 5_000 }, response => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.once("error", () => outgoing.destroy());
        response.pipe(outgoing);
      });
      proxy.once("timeout", () => proxy.destroy(new Error("Pricing fixture transport timed out")));
      proxy.once("error", () => { if (outgoing.headersSent) outgoing.destroy(); else outgoing.writeHead(502, { "cache-control": "no-store" }).end(); });
      outgoing.once("close", () => { if (!outgoing.writableFinished) proxy.destroy(); });
      incoming.once("error", () => proxy.destroy());
      incoming.pipe(proxy);
    });
    managementOrigin = await listen(gate);
    cleanup.push(() => close(gate));
  }
  let publicHost: string | undefined;
  let nitroOrigin: URL | undefined;
  const reservation = createServer((incoming, outgoing) => {
    if (!publicHost || !nitroOrigin || stopSignal.signal.aborted) {
      outgoing.writeHead(503, { "cache-control": "no-store" }).end();
      return;
    }
    const target = incoming.url;
    if (incoming.headers.host !== publicHost || !target?.startsWith("/") || target.startsWith("//") || target.includes("\\")) {
      outgoing.writeHead(400, { "cache-control": "no-store" }).end();
      return;
    }
    const proxy = httpRequest({
      hostname: "127.0.0.1",
      port: Number(nitroOrigin.port),
      path: target,
      method: incoming.method,
      headers: { ...incoming.headers, host: publicHost },
      timeout: 30_000,
    }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.once("error", () => outgoing.destroy());
      response.pipe(outgoing);
    });
    proxy.once("timeout", () => proxy.destroy(new Error("Console fixture request timed out")));
    proxy.once("error", () => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(502, { "cache-control": "no-store" }).end();
    });
    outgoing.once("close", () => { if (!outgoing.writableFinished) proxy.destroy(); });
    incoming.once("error", () => proxy.destroy());
    incoming.pipe(proxy);
  });
  const consoleOrigin = await listen(reservation);
  publicHost = new URL(consoleOrigin).host;
  cleanup.push(() => close(reservation));
  const mailbox = createMailbox();
  const mailboxPath = `/mailbox/${randomBytes(24).toString("hex")}`;
  const controlsPath = `/gateway/${randomBytes(24).toString("hex")}`;
  const inbox = createServer(async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    if (gatewayFixture && req.method === "POST" && req.url === controlsPath) {
      try {
        if (req.headers["content-type"] !== "application/json") { res.writeHead(415).end(); return; }
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 4096) { res.writeHead(413).end(); return; }
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body.action === "fund" && typeof body.accountId === "string" && typeof body.quota === "string") await gatewayFixture.fundWallet(body.accountId, body.quota);
        else if (body.action === "consume-logging" && typeof body.enabled === "boolean") await gatewayFixture.setConsumeLogging(body.enabled);
        else if (pricing && body.action === "pricing-vip" && typeof body.accountId === "string") await gatewayFixture.assignPricingVip(body.accountId);
        else if (pricing && body.action === "pricing-channel" && typeof body.model === "string" && typeof body.enabled === "boolean") await gatewayFixture.setPricingChannel(body.model, body.enabled);
        else if (pricing && body.action === "pricing-fixed-zero" && typeof body.enabled === "boolean") await gatewayFixture.setPricingFixedZero(body.enabled);
        else if (pricing && body.action === "pricing-transport" && typeof body.enabled === "boolean") pricingTransportEnabled = body.enabled;
        else if (body.action === "disconnect") await gatewayFixture.close();
        else { res.writeHead(400).end(); return; }
        res.writeHead(204).end();
      } catch { if (!res.headersSent) res.writeHead(400); res.end(); }
      return;
    }
    if (req.method !== "GET" || req.url !== mailboxPath) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify(mailbox.messages));
  });
  const inboxOrigin = await listen(inbox);
  cleanup.push(() => close(inbox));
  const proxySecret = randomBytes(48).toString("base64url");
  const portalFixture = workspacePortal ? workspacePortalFixture() : undefined;
  const config = { ...createTestConfig(consoleOrigin), databaseUrl: database.databaseUrl, trustedProxyPeers: ["127.0.0.1"], proxySecret,
    ...(workspaceConsole || workspacePortal ? { runtimeSnapshots: true, runtimeKey: randomBytes(32) } : {}),
    ...(portalFixture ? { consoleOrigin, slackTargets: portalFixture.targets } : {}),
    ...(gatewayFixture ? { gateway: { origin: managementOrigin!, serviceCredential: gatewayFixture.serviceCredential } } : {}) };
  const destinations = new Map<string, Buffer>();
  const platform = createPlatformServer({ config, pool: database.pool, sendMail: mailbox.sendMail,
    ...(workspaceConsole ? { runtimeProbeTransport: workspaceFixtureProbeTransport(destinations) } : {}),
    ...(portalFixture ? { runtimeProbeTransport: portalFixture.sendProbe } : {}) });
  const platformOrigin = await listen(platform);
  cleanup.push(() => close(platform));
  const software = softwarePlans ? await startSoftwarePlansFixture({ repo, home: temporaryHome, database }) : undefined;
  const child = spawn(process.execPath, [consoleEntry], {
    cwd: evidence,
    env: {
      PATH: process.env.PATH,
      HOME: temporaryHome,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: "0",
      NITRO_HOST: "127.0.0.1",
      NITRO_PORT: "0",
      NUXT_PLATFORM_BASE_URL: platformOrigin,
      NUXT_PLATFORM_PROXY_SECRET: proxySecret,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childError: Error | undefined;
  child.once("error", error => { childError = error; stopSignal.abort(); });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const exited = new Promise<void>(resolve => child.once("close", (code, signal) => {
    if (!stopSignal.signal.aborted) childError = new Error(`Console exited unexpectedly (${signal ?? code}). Read ${logPath}`);
    resolve();
    stopSignal.abort();
  }));
  cleanup.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    child.kill("SIGTERM");
    const finished = await Promise.race([exited.then(() => true), delay(5_000, undefined, { ref: false }).then(() => false)]);
    if (!finished) { child.kill("SIGKILL"); await exited; }
  });
  const startup = AbortSignal.any([stopSignal.signal, AbortSignal.timeout(60_000)]);
  nitroOrigin = await new Promise<URL>((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const removeListeners = () => {
      startup.removeEventListener("abort", onAbort);
      lines.off("line", onLine).close();
    };
    const onAbort = () => {
      removeListeners();
      reject(childError ?? new Error(`Console did not announce a listener before startup stopped. Read ${logPath}`, { cause: startup.reason }));
    };
    const onLine = (line: string) => {
      const match = /^Listening on http:\/\/127\.0\.0\.1:(\d{1,5})$/.exec(line);
      if (!match?.[1]) return;
      const port = Number(match[1]);
      if (port < 1 || port > 65535) return;
      removeListeners();
      resolve(new URL(`http://127.0.0.1:${port}`));
    };
    lines.on("line", onLine);
    startup.addEventListener("abort", onAbort, { once: true });
    if (startup.aborted) onAbort();
  });
  let ready = false;
  while (!startup.aborted) {
    try {
      const result = await fetch(`${consoleOrigin}/login`, { signal: AbortSignal.any([startup, AbortSignal.timeout(1_000)]), redirect: "error" });
      await result.body?.cancel();
      if (result.status === 200) { ready = true; break; }
    } catch {}
    await delay(250, undefined, { signal: startup }).catch(() => {});
  }
  if (!ready || startup.aborted) throw childError ?? new Error(`Console did not serve /login before startup stopped. Read ${logPath}`, { cause: startup.reason });
  const workspace = workspaceConsole ? await startWorkspaceConsoleFixture({ repo, home: temporaryHome, evidence, platformOrigin, consoleOrigin,
    pool: database.pool, ...(operatorConsole ? { operatorDatabase: database.databaseUrl } : {}), registerProbeOrigin: (origin, ca) => destinations.set(origin, ca), signal: stopSignal.signal, cleanup }) : undefined;
  const portal = portalFixture ? await portalFixture.start({ platformOrigin, consoleOrigin, home: temporaryHome, pool: database.pool, signal: stopSignal.signal, cleanup }) : undefined;
  const metadata = { fixtureKind: "momo-platform-console", consoleOrigin, consoleChildOrigin: nitroOrigin.origin, platformOrigin, mailboxUrl: `${inboxOrigin}${mailboxPath}`, evidence, logPath,
    ...(workspace ? { workspace } : {}),
    ...(software ? { software } : {}),
    ...(portal ? { portal } : {}),
    ...(gatewayFixture ? { gateway: { relayOrigin: gatewayFixture.relayOrigin, modelId: gatewayFixture.modelId, controlsUrl: `${inboxOrigin}${controlsPath}`, evidence: gatewayFixture.evidence, ...(gatewayFixture.pricing ? { pricing: { ...gatewayFixture.pricing, transport: "same-child-price-management-gate" } } : {}) } } : {}) };
  await writeFile(join(evidence, "fixture.json"), `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify(metadata, null, 2));
  console.log("Disposable database and in-memory mail sink only. Ctrl-C stops this fixture and removes its database.");
  if (!stopSignal.signal.aborted) await new Promise<void>(resolve => stopSignal.signal.addEventListener("abort", () => resolve(), { once: true }));
  if (childError) throw childError;
} finally {
  stopSignal.abort();
  await stop();
}
