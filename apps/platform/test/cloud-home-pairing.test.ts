import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, request as tlsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { registerCloudHome } from "../src/cloud-home-machines.ts";
import { changeMember, createOrganization } from "../src/organizations.ts";
import { fixtureJson, startRuntimePlatformFixture } from "./runtime-fixture.ts";
import { SessionRegistry } from "../../../server/sessions.ts";
import { createCloudHomeMembership } from "../../../server/platform/cloud-home-membership.ts";
import { createCloudSignedRoutes } from "../../../server/routes/cloud-signed.ts";
import type { CloudHomeModelSnapshot, CloudHomeSelfIdentity } from "../../../packages/platform-contracts/src/cloud-home.ts";

test("platform signing uses the existing Cloud v1 raw-body signature vector", async () => {
  const { cloudRequestSignature } = await import("../../../shared/cloud-home-signature.ts");
  assert.equal(cloudRequestSignature("fixture-shared-signature-secret-256bits", "1700000000", "fixture-nonce-0123456789", "POST", "/api/cloud/pairing", '{"label":"MoMo bot Cloud","ttlSeconds":60}'), "f2AbuiefpUdKg7_IdACwFMee6QNO7imbHCYZiUQoeoc");
});

test("verified personal and team accounts pair through TLS and changing membership fences delayed grants", { timeout: 120_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "momo-cloud-pair-tls-"));
  const cleanup: Array<() => void | Promise<void>> = [() => rm(directory, { recursive: true, force: true })];
  t.after(async () => { const errors: unknown[] = []; for (const close of cleanup.reverse()) { try { await close(); } catch (error) { errors.push(error); } } if (errors.length) throw new AggregateError(errors, "Cloud TLS fixture cleanup failed"); });
  await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(directory, "key.pem"), "-out", join(directory, "cert.pem"), "-days", "1", "-subj", "/CN=fixture.homes.example.test", "-addext", "subjectAltName=DNS:*.homes.example.test"], { timeout: 10_000 });
  const [tlsKey, ca] = await Promise.all([readFile(join(directory, "key.pem")), readFile(join(directory, "cert.pem"))]);
  const routes = new Map<string, ReturnType<typeof createCloudSignedRoutes>>();
  let pairedOverTls = 0, runtimeClockOffset = 2_000, badSignature = false;
  let transportError: string | undefined;
  const server = createServer({ key: tlsKey, cert: ca }, async (request, response) => {
    try {
      const handler = routes.get(request.headers.host ?? ""), url = new URL(request.url ?? "/", `https://${request.headers.host}`);
      if (!handler || !await handler({ req: request, res: response, url, path: url.pathname, method: request.method ?? "GET" })) response.writeHead(404).end();
      else pairedOverTls++;
    } catch { response.writeHead(503).end(); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  let delivered: (() => Promise<void>) | undefined;
  let override: (() => Response) | undefined;
  let observedCode: string | undefined;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.ok(routes.has(url.host)); assert.equal(url.protocol, "https:"); assert.equal(url.pathname, "/api/cloud/pairing");
    assert.equal(init?.redirect, "error"); assert.ok(init?.signal); assert.equal(init?.method, "POST");
    if (override) return override();
    const response = await new Promise<Response>((resolve, reject) => {
      const request = tlsRequest(url, { port: (server.address() as AddressInfo).port, hostname: "127.0.0.1", servername: url.hostname, ca, method: init!.method, headers: { ...Object.fromEntries(new Headers(init!.headers)), ...(badSignature ? { "x-omb-cloud-signature": "v1=invalid-fixture-signature" } : {}), host: url.host }, signal: init!.signal ?? undefined }, incoming => {
        const chunks: Buffer[] = [];
        incoming.on("data", chunk => chunks.push(Buffer.from(chunk)));
        incoming.on("error", reject);
        incoming.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers: Object.fromEntries(Object.entries(incoming.headers).filter((entry): entry is [string, string] => typeof entry[1] === "string")) })));
      });
      request.on("error", error => { transportError = error.message; reject(error); }); request.end(init!.body);
    });
    if (response.status === 200) observedCode = (await response.clone().json()).code;
    await delivered?.();
    return response;
  }) as typeof fetch;
  const key = randomBytes(32), f = await startRuntimePlatformFixture({ runtimeKey: key, cloudHomePairingFetch: fetchImpl });
  cleanup.push(() => f.close());
  const owner = await f.login("tls-owner@example.test"), member = await f.login("tls-member@example.test"), outsider = await f.login("tls-outsider@example.test");
  const organization = await createOrganization(f.pool, owner.userId, "TLS team");
  await f.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [organization.id, member.userId]);

  async function runtime(role: "home" | "team") {
    const machineId = `tls-${role}`, origin = `https://${machineId}.homes.example.test`, machineToken = `mch_${randomBytes(32).toString("base64url")}`, bootstrapSecret = randomBytes(32).toString("base64url");
    const identity: CloudHomeSelfIdentity = { machineId, role, publicOrigin: origin, teamId: role === "team" ? "tls-team" : null };
    await registerCloudHome(f.pool, { machineId, publicOrigin: origin, machineToken, bootstrapSecret, ...(role === "home" ? { role, ownerUserId: owner.userId } : { role, organizationId: organization.id, teamId: identity.teamId! }) }, key, { zone: "homes.example.test" });
    const sessions = new SessionRegistry({ file: join(directory, `${role}-sessions.json`), now: () => Date.now() + runtimeClockOffset });
    const membership = createCloudHomeMembership({ sessions, identity, checkRoster: async request => {
      const response = await f.request("/api/cloud/momo/v1/self/roster", fixtureJson({ ...identity, ...request }, { authorization: `Bearer ${machineToken}` }));
      if (response.status !== 200) throw new Error("Fixture roster refused");
      return response.json();
    } });
    cleanup.push(() => { membership.close(); sessions.close(); });
    async function refresh() {
      const response = await f.request("/api/cloud/momo/v1/self", fixtureJson(identity, { authorization: `Bearer ${machineToken}` }));
      assert.equal(response.status, 200);
      assert.equal(await membership.accept(await response.json() as CloudHomeModelSnapshot), true);
    }
    await refresh();
    routes.set(new URL(origin).host, createCloudSignedRoutes({ secret: bootstrapSecret, sessions, enrollment: membership, team: role === "team" ? { id: identity.teamId!, name: "TLS team" } : null, health: { report: async () => ({}) } as never }));
    return { sessions, membership, refresh, machineId, origin, machineToken, bootstrapSecret };
  }
  const home = await runtime("home"), team = await runtime("team");
  const pair = (account: typeof owner, runtime: typeof home, body: unknown = {}) => f.request(`/api/platform/v1/cloud-homes/${runtime.machineId}/pairing`, fixtureJson(body, { cookie: account.cookie, origin: f.consoleOrigin }));
  const listed = await f.request("/api/platform/v1/cloud-homes", { headers: { cookie: member.cookie } });
  assert.deepEqual((await listed.json()).homes.map((item: { machineId: string }) => item.machineId), ["tls-team"]);
  assert.equal((await pair(member, home)).status, 404);
  assert.equal((await pair(outsider, team)).status, 404);
  assert.equal((await pair(member, team, { member: { role: "admin" } })).status, 400);
  const personal = await pair(owner, home); assert.equal(personal.status, 200, transportError ?? "TLS account pairing");
  const grant = await personal.json(); assert.deepEqual(Object.keys(grant).sort(), ["cloudContractVersion", "code", "expiresAt", "origin"]);
  assert.equal(grant.origin, home.origin);
  for (const secret of [home.machineToken, home.bootstrapSecret, "momoBinding", "credential"]) assert.ok(!JSON.stringify(grant).includes(secret));
  const personalSession = await home.sessions.exchangeAuthorized({ code: grant.code, label: "TLS owner", source: "fixture" });
  assert.ok(personalSession.ok); assert.deepEqual(personalSession.session.scopes, ["admin", "client"]);
  const adminPairing = await pair(owner, team); assert.equal(adminPairing.status, 200);
  const adminSession = await team.sessions.exchangeAuthorized({ code: (await adminPairing.json()).code, label: "TLS team owner", source: "fixture-owner" });
  assert.ok(adminSession.ok); assert.deepEqual(adminSession.session.scopes, ["admin", "client"]);
  const memberPairing = await pair(member, team); assert.equal(memberPairing.status, 200);
  const memberSession = await team.sessions.exchangeAuthorized({ code: (await memberPairing.json()).code, label: "TLS member", source: "fixture" });
  assert.ok(memberSession.ok); assert.deepEqual(memberSession.session.scopes, ["client"]);
  assert.equal("momoBinding" in memberSession.session, false);
  let entered!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  delivered = () => { entered(); return new Promise<void>(resolve => { release = resolve; }); };
  const slow = pair(member, team); await waiting;
  await changeMember(f.pool, owner.userId, organization.id, member.userId, null);
  await team.refresh(); release();
  const stale = await slow; assert.equal(stale.status, 409); assert.equal((await stale.json()).error.code, "cloud_home_changed");
  assert.equal((await team.sessions.exchangeAuthorized({ code: observedCode!, label: "removed", source: "fixture" })).ok, false);
  assert.equal(team.sessions.authenticate(memberSession.token), null);
  assert.ok(home.sessions.authenticate(personalSession.token));
  assert.ok(team.sessions.authenticate(adminSession.token));
  delivered = undefined;
  runtimeClockOffset = 6_000;
  assert.equal((await pair(owner, home)).status, 503);
  runtimeClockOffset = -61_000;
  assert.equal((await pair(owner, home)).status, 503);
  runtimeClockOffset = 2_000;
  badSignature = true; assert.equal((await pair(owner, home)).status, 503); badSignature = false;
  override = () => Response.json({ cloudContractVersion: 1, code: "A".repeat(5_000), expiresAt: Date.now() + 10_000 });
  assert.equal((await pair(owner, home)).status, 503);
  override = () => new Response(null, { status: 302, headers: { location: "https://outside.example.test" } });
  assert.equal((await pair(owner, home)).status, 503);
  assert.ok(pairedOverTls >= 3);
  await f.recordEvidence({ event: "cloud_pairing_tls", pairedOverTls, removedGrantConflict: true, staleCodeRejected: true, liveDataAccessed: false });
});

test("verified Cloud account lists only its immutable personal and organization homes", { timeout: 120_000 }, async t => {
  const key = randomBytes(32);
  const fixture = await startRuntimePlatformFixture({ runtimeKey: key });
  t.after(() => fixture.close());
  const owner = await fixture.login("cloud-pair-owner@example.test");
  const other = await fixture.login("cloud-pair-other@example.test");
  for (const [account, machineId] of [[owner, "pair-owner"], [other, "pair-other"]] as const) {
    await registerCloudHome(fixture.pool, { role: "home", ownerUserId: account.userId, machineId,
      publicOrigin: `https://${machineId}.homes.example.test`, machineToken: `mch_${randomBytes(32).toString("base64url")}`,
      bootstrapSecret: randomBytes(32).toString("base64url") }, key, { zone: "homes.example.test" });
  }
  const response = await fixture.request("/api/platform/v1/cloud-homes", { headers: { cookie: owner.cookie } });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.homes.map((home: { machineId: string }) => home.machineId), ["pair-owner"]);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  for (const field of ["bootstrapSecret", "machineToken", "bindingId", "billingAccountId"]) assert.ok(!JSON.stringify(body).includes(field));
  assert.equal((await fixture.request("/api/platform/v1/cloud-homes")).status, 401);
});
