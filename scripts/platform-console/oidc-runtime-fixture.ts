import assert from "node:assert/strict";
import { createServer } from "node:https";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { parseCookies } from "../../server/request-auth.ts";
import { SessionRegistry } from "../../server/sessions.ts";
import { launchVerificationServer, runControlOmb, type VerificationServer } from "../control-omb.ts";
import { createWorkspaceAccess } from "../../server/platform/workspace-access.ts";

interface Init {
  runtimeOrigin: string;
  platformOrigin: string;
  workspace: { id: string; slug: string };
  certificate: string;
  privateKey: string;
  bindingId: string;
  token: string;
  home: string;
}

assert.ok(process.send && process.connected);
const init = await new Promise<Init>(resolve => process.once("message", resolve));
const origin = new URL(init.runtimeOrigin);
assert.equal(origin.hostname, "127.0.0.1");
assert.equal(origin.protocol, "https:");
const engineController = new AbortController();
let engine: VerificationServer | undefined;
let checking: Promise<void> | undefined;
let turning: Promise<unknown> | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
const cookieName = "momo_oidc_qa_runtime";
const streams = new Map<string, Set<ServerResponse>>();
const sessions = new SessionRegistry({ file: join(init.home, "sessions.json"), portalMembership: true });
function closeStreams(id: string) { for (const stream of streams.get(id) ?? []) stream.end(); }
sessions.onSessionRevoked(closeStreams);
const access = createWorkspaceAccess({ sessions, cookieName, closeSessionStreams: closeStreams, available: () => true, env: {
  MOMO_PLATFORM_ORIGIN: init.platformOrigin, MOMO_PUBLIC_ORIGIN: init.runtimeOrigin,
  MOMO_WORKSPACE_ID: init.workspace.id, MOMO_WORKSPACE_SLUG: init.workspace.slug, MOMO_WORKSPACE_MEMBERSHIP: "portal",
} });
const respond = (response: ServerResponse, status: number, body: unknown) => response.writeHead(status, {
  "content-type": "application/json", "cache-control": "no-store", "referrer-policy": "no-referrer",
}).end(JSON.stringify(body));
const server = createServer({ key: await readFile(init.privateKey), cert: await readFile(init.certificate) }, (request, response) => {
  void (async () => {
    if (request.headers.host !== origin.host || (request.headers.origin && request.headers.origin !== origin.origin)) { respond(response, 403, {}); return; }
    const url = new URL(request.url ?? "/", origin);
    if (request.method === "GET" && url.pathname === "/api/health/hosted" && request.headers.authorization === `Bearer ${init.token}`) {
      respond(response, 200, { workspace: init.workspace.id, slug: init.workspace.slug, bindingId: init.bindingId, ready: true }); return;
    }
    if (await access.handlePublic(request, response, url)) return;
    const session = sessions.authenticate(parseCookies(request.headers.cookie).get(cookieName));
    if (!session) { respond(response, 401, {}); return; }
    const failure = await access.authorize(request, { kind: "session", session, via: "cookie", scopes: session.scopes });
    if (failure) { respond(response, failure.status, {}); return; }
    if (request.method === "GET" && url.pathname === "/events") {
      const active = streams.get(session.id) ?? new Set();
      streams.set(session.id, active);
      active.add(response);
      response.once("close", () => { active.delete(response); if (!active.size) streams.delete(session.id); });
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.write(": ready\n\n"); return;
    }
    if (request.method === "GET" && ["/", "/private"].includes(url.pathname)) { respond(response, 200, { scopes: session.scopes }); return; }
    if (request.method === "POST" && url.pathname === "/fixture-turn" && request.headers.origin === origin.origin && engine && !turning) {
      const owned = engine;
      const call = (args: string[]) => runControlOmb([...args, "--url", owned.info.url], { env: {} });
      let step = "create-bot";
      const completed = (async () => {
        const { bot } = await call(["new-bot", "--name", "OIDC isolated fixture turn"]) as { bot: { id: string } };
        step = "submit-turn";
        const sent = await call(["send", "--bot", bot.id, "--text", "Synthetic OIDC workspace acceptance turn"]);
        const { taskId } = sent as { taskId: string };
        assert.match(taskId, /^[A-Za-z0-9_-]+$/u);
        step = "wait-turn";
        const settled = await call(["wait", "--bot", bot.id, "--task", taskId, "--timeout", "25", "--for", "turn"]);
        const status = (settled as { status: string }).status;
        const messages = await call(["messages", "--bot", bot.id, "--task", taskId]);
        return { accepted: true, settled: status === "settled", replied: /hello from fake claude/i.test(JSON.stringify(messages)),
          engineInvoked: await readFile(owned.fixtureDumpPath).then(() => true, () => false), enginePid: owned.info.pid,
          ...(status === "needs-user" || status === "timed-out" || status === "settled" || status === "stalled" || status === "failed" ? { wait: status } : {}) };
      })();
      turning = completed;
      try { respond(response, 200, await completed); } catch { respond(response, 500, { step }); }
      finally { turning = undefined; }
      return;
    }
    respond(response, 404, {});
  })().catch(() => { if (!response.headersSent) respond(response, 500, {}); else response.destroy(); });
});
let stopping: Promise<void> | undefined;
function close() {
  return stopping ??= (async () => {
    engineController.abort();
    if (timer) clearInterval(timer);
    for (const sessionId of streams.keys()) closeStreams(sessionId);
    await new Promise<void>((resolve, reject) => {
      server.close(error => !error || (error as NodeJS.ErrnoException).code === "ERR_SERVER_NOT_RUNNING" ? resolve() : reject(error));
      server.closeAllConnections();
    });
    try { await checking; } finally { sessions.close(); }
    await engine?.close();
    await turning?.catch(() => {});
  })();
}
function stop() {
  void close().then(() => {
    if (process.connected) process.send?.({ type: "stopped" }, () => process.disconnect?.());
  }, () => { process.exitCode = 1; process.disconnect?.(); });
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
process.once("disconnect", stop);
try {
  engine = await launchVerificationServer({}, engineController.signal);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(Number(origin.port), "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  timer = setInterval(() => {
    if (!checking) checking = access.revalidate().finally(() => { checking = undefined; });
  }, 10_000);
  process.send({ type: "ready", engine: engine.info });
} catch {
  process.exitCode = 1;
  try { await close(); } finally { process.disconnect?.(); }
}
