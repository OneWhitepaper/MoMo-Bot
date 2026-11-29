import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { RuntimeSnapshot } from "@momo/platform-contracts";
import { transaction } from "../src/database.ts";
import { createPlatformServer } from "../src/server.ts";
import { bindWorkspaceRuntime } from "../src/workspace-access.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";

const path = "/api/platform/v1/runtime/self";

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

test("runtime-only configuration routes stay disabled by default and reject browser and unrelated credentials", { timeout: 90_000 }, async t => {
  const db = await createFixtureDatabase(t.signal);
  t.after(() => db.close());
  const servers: Server[] = [];
  const mailbox = createMailbox();
  const consoleOrigin = "http://127.0.0.1:1";
  const config = { ...createTestConfig(consoleOrigin), runtimeKey: randomBytes(32) };
  try {
    for (const runtimeSnapshots of [false, true]) servers.push(createPlatformServer({ config: { ...config, runtimeSnapshots }, pool: db.pool, sendMail: mailbox.sendMail }));
    const [disabled, enabled] = await Promise.all(servers.map(listen));
    const email = "snapshot-otp@example.test";
    const post = (route: string, body: unknown, cookie?: string) => fetch(`${enabled}${route}`, { method: "POST",
      headers: { "content-type": "application/json", origin: consoleOrigin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
    assert.equal((await post("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).status, 200);
    const otp = mailbox.messages.find(message => message.to === email)?.text.match(/\b\d{8}\b/u)?.[0];
    assert(otp);
    const login = await post("/api/auth/sign-in/email-otp", { email, otp });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie().map(value => value.split(";", 1)[0]).join("; ");
    assert(cookie);
    const authToken = login.headers.get("set-auth-token");
    assert(authToken);
    const org = await post("/api/platform/v1/organizations", { name: "Snapshot HTTP fixture" }, cookie);
    assert.equal(org.status, 201);
    const { organization: { id: organizationId } } = await org.json() as { organization: { id: string } };
    const work = await post("/api/platform/v1/workspaces", { name: "Snapshot HTTP fixture", organizationId, slug: "snapshot-http" }, cookie);
    assert.equal(work.status, 201);
    const { workspace: { id } } = await work.json() as { workspace: { id: string } };
    const { token, bindingId } = await transaction(db.pool, client => bindWorkspaceRuntime(client, { kind: "operator", id: "fixture" }, id, "https://workspace.example.test"));
    const authorization = `Bearer ${token}`;
    assert.equal((await fetch(`${disabled}${path}`, { headers: { authorization } })).status, 404);
    for (const headers of [{ cookie }, { authorization: `Bearer ${authToken}` }, { authorization, cookie }, { authorization, origin: consoleOrigin },
      { authorization: `Bearer omb_workspace_${randomBytes(32).toString("base64url")}` }]) {
      assert.equal((await fetch(`${enabled}${path}`, { headers: new Headers(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== undefined)) })).status, 401);
    }
    assert.equal((await fetch(`${enabled}${path}?workspaceId=${id}`, { headers: { authorization } })).status, 400);
    assert.equal((await fetch(`${enabled}${path}/extra`, { headers: { authorization, cookie } })).status, 404);
    const result = await fetch(`${enabled}${path}`, { headers: { authorization } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(result.headers.getSetCookie().length, 0);
    const snapshot = await result.json() as RuntimeSnapshot;
    assert.equal(snapshot.workspaceId, id);
    assert.equal(snapshot.bindingId, bindingId);
    assert.equal(snapshot.accessState, "registered");
    assert.equal(snapshot.models, null);
    const base = { version: 1, snapshotRevision: snapshot.revision, settingsRevision: snapshot.settingsRevision,
      issuedAt: snapshot.issuedAt, receipt: snapshot.applyReceipt, installed: { branding: "default", budget: "off", pricing: "unset" } };
    const ack = (body: unknown, otherHeaders?: Record<string, string>) => fetch(`${enabled}${path}/applied`, { method: "POST",
      headers: { authorization, "content-type": "application/json", ...otherHeaders }, body: JSON.stringify(body) });
    assert.equal((await ack({ ...base, workspaceId: id })).status, 400);
    assert.equal((await ack({ ...base, padding: "x".repeat(4096) })).status, 413);
    assert.equal((await ack(base, { origin: consoleOrigin })).status, 401);
    const applied = await ack(base);
    assert.equal(applied.status, 204);
    assert.equal(await applied.text(), "");
    assert.equal((await ack(base)).status, 204);
  } finally { await Promise.all(servers.filter(server => server.listening).map(close)); }
});
