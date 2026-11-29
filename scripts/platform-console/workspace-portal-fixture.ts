import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { transaction } from "../../apps/platform/src/database.ts";
import { createOrganization } from "../../apps/platform/src/organizations.ts";
import type { RuntimeProbeTransport } from "../../apps/platform/src/runtime-probe-transport.ts";
import { bindWorkspaceRuntime, databaseTime, replaceWorkspaceEntitlementSource, setWorkspaceMember } from "../../apps/platform/src/workspace-access.ts";
import { createWorkspace } from "../../apps/platform/src/workspaces.ts";
import type { createFixtureDatabase } from "../../apps/platform/test/fixture.ts";
import { consoleProbeRedeemPath, type ProbeWork } from "../../packages/platform-contracts/src/workspace-console-probe.ts";

const users = { owner: "portal-owner@example.test", member: "portal-member@example.test", other: "portal-other@example.test", operator: "portal-operator@example.test" };
const botId = "portal-fixture-bot";
const targetId = "fixture-target";
const startPath = "/api/auth/hosted/start";
const callbackPath = "/api/auth/hosted/callback";
const managementPath = "/management/start";
const json = { "content-type": "application/json" };
type Pool = Awaited<ReturnType<typeof createFixtureDatabase>>["pool"];
type Context = { platformOrigin: string; consoleOrigin: string; home: string; pool: Pool; signal: AbortSignal; cleanup: Array<() => Promise<unknown>> };
const digest = (text: string, encoding: "hex" | "base64url") => createHash("sha256").update(text).digest(encoding);

async function listen(server: Server, cleanup: Context["cleanup"]) {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return `https://localhost:${(server.address() as AddressInfo).port}`;
}

export function workspacePortalFixture() {
  const targets = new Map<string, string>();
  let transport: RuntimeProbeTransport | undefined;
  const sendProbe: RuntimeProbeTransport = (origin, input, signal) => {
    if (!transport) throw new Error("Fixture runtime is unavailable.");
    return transport(origin, input, signal);
  };

  async function start({ platformOrigin, consoleOrigin, home, pool, signal, cleanup }: Context) {
    for (const origin of [platformOrigin, consoleOrigin]) {
      const url = new URL(origin);
      assert.ok(url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port && url.origin === origin);
    }
    async function seed(role: keyof typeof users) {
      const id = randomUUID();
      await pool.query(`INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,$4,clock_timestamp(),clock_timestamp())`,
        [id, `fixture-${role}`, users[role], role === "operator"]);
      return id;
    }
    const [owner, member, other, operator] = await Promise.all([seed("owner"), seed("member"), seed("other"), seed("operator")]);
    const alpha = await createOrganization(pool, owner, "入口验证甲方");
    await createOrganization(pool, other, "入口验证乙方");
    const workspace = await createWorkspace(pool, owner, { organizationId: alpha.id, slug: "portal-fixture-alpha", name: "成员入口验证工作区" });
    await pool.query("INSERT INTO momo_memberships (organization_id,user_id,role) VALUES ($1,$2,'member')", [alpha.id, member]);
    await pool.query("INSERT INTO momo_platform_operators (user_id) VALUES ($1)", [operator]);
    await transaction(pool, db => setWorkspaceMember(db, { kind: "user", userId: owner }, workspace.id, member, "admin"));

    const key = join(home, "portal-fixture.key"), cert = join(home, "portal-fixture.crt");
    await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert], { signal, timeout: 10_000 });
    const tls = { key: await readFile(key), cert: await readFile(cert) };
    const handoffs = new Map<string, string>();
    const localGrants = new Set<string>();
    const runtime = createServer(tls, async (request, response) => {
      response.setHeader("cache-control", "no-store");
      try {
        const url = new URL(request.url ?? "/", runtimeOrigin);
        if (request.method !== "GET" || url.origin !== runtimeOrigin) { response.writeHead(404).end(); return; }
        if (url.pathname === startPath && !url.search && handoffs.size < 8) {
          const state = randomBytes(32).toString("base64url"), verifier = randomBytes(32).toString("base64url");
          const query = new URLSearchParams({ workspace: workspace.id, state, code_challenge: digest(verifier, "base64url"), code_challenge_method: "S256" });
          const entered = await fetch(`${platformOrigin}/connect?${query}`, { redirect: "manual", signal: AbortSignal.timeout(5_000) });
          const location = new URL(entered.headers.get("location") ?? "");
          assert.ok(entered.status === 302 && location.origin === consoleOrigin && location.pathname === "/connect" && location.searchParams.size === 1 && location.searchParams.has("request"));
          handoffs.set(state, verifier);
          response.writeHead(302, { location: location.href }).end();
        } else if (url.pathname === callbackPath && url.searchParams.size === 2) {
          const state = url.searchParams.get("state") ?? "";
          const verifier = handoffs.get(state);
          const code = url.searchParams.get("code");
          assert.ok(verifier && code);
          handoffs.delete(state);
          const consumed = await fetch(`${platformOrigin}/api/handoff/consume`, { method: "POST", headers: json, redirect: "error", signal: AbortSignal.timeout(5_000),
            body: JSON.stringify({ workspace: workspace.id, code, verifier }) });
          assert.equal(consumed.status, 200);
          const result = await consumed.json() as { grant: string; email: string; role: string };
          assert.equal(result.email, users.member);
          assert.equal(result.role, "admin");
          assert.match(result.grant, /^[A-Za-z0-9_-]{43}$/u);
          localGrants.add(digest(result.grant, "hex"));
          response.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("Fixture workspace signed in");
        } else response.writeHead(404).end();
      } catch { if (!response.headersSent) response.writeHead(502); response.end(); }
    });
    const runtimeOrigin = await listen(runtime, cleanup);
    const manager = createServer(tls, (request, response) => {
      response.setHeader("cache-control", "no-store");
      const canonical = `${managementPath}?${new URLSearchParams({ workspace: workspace.slug, bot: botId })}`;
      if (request.method !== "GET" || request.url !== canonical || request.headers.referer || request.headers.cookie || request.headers.authorization) {
        response.writeHead(400).end();
        return;
      }
      response.writeHead(401, { "content-type": "text/plain; charset=utf-8" }).end("Sign in to the fixture management service");
    });
    const managerOrigin = await listen(manager, cleanup);
    targets.set(targetId, `${managerOrigin}${managementPath}`);

    const actor = { kind: "operator", id: "workspace-portal-fixture" } as const;
    const binding = await transaction(pool, async db => {
      const binding = await bindWorkspaceRuntime(db, actor, workspace.id, runtimeOrigin);
      const now = await databaseTime(db);
      await replaceWorkspaceEntitlementSource(db, { workspaceId: workspace.id, sourceKind: "direct_operator", previousSourceId: null,
        nextSource: { id: workspace.id, grants: [{ feature: "hostedAccess", expiresAt: new Date(now.getTime() + 3_600_000) }] }, actor, now });
      assert.equal((await db.query("UPDATE momo_workspaces SET status='running' WHERE id=$1 AND status='registered'", [workspace.id])).rowCount, 1);
      return binding;
    });
    transport = async (origin, input, signal) => {
      assert.equal(origin, runtimeOrigin);
      const redeemed = await fetch(`${platformOrigin}${consoleProbeRedeemPath}`, { method: "POST", headers: { ...json, authorization: `Bearer ${binding.token}` },
        body: JSON.stringify(input), redirect: "error", signal });
      assert.equal(redeemed.status, 200);
      const work = await redeemed.json() as ProbeWork, purpose = work.purpose;
      assert.ok(purpose.kind === "slack-view" || purpose.kind === "slack-edit");
      assert.equal(work.workspaceId, workspace.id);
      assert.equal(work.bindingId, binding.bindingId);
      const result = !localGrants.has(purpose.grantDigest) ? { decision: "sign_in_required" } : purpose.botId !== botId ? { decision: "denied" } : { decision: "allowed", level: "edit", botId };
      return Response.json({ version: 1, workspaceId: work.workspaceId, bindingId: work.bindingId, nonce: input.nonce, result });
    };
    return { users, workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug, organizationId: alpha.id }, memberId: member, botId, targetId, runtimeOrigin, managerOrigin };
  }
  return { start, targets, sendProbe };
}
