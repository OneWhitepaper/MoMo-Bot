import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionRegistry } from "../sessions.ts";
import { createCloudPairing, cloudPairingSignature } from "../cloud-home.ts";
import { createTeamPhoneRoutes } from "../routes/team-phone.ts";
import type { RouteContext } from "../routes/table.ts";
import type { TeamRole } from "../cloud-team.ts";
import type { CloudHomeModelSnapshot, CloudHomeRoster, EnrolledCloudPairing } from "../../packages/platform-contracts/src/cloud-home.ts";
import { createCloudHomeMembership } from "./cloud-home-membership.ts";

const identity = { machineId: "fixture-team", role: "team" as const, publicOrigin: "https://fixture.homes.example.test", teamId: "fixture-team-id" };
const bindingId = "b2f3220c-6cac-4cc4-8eb8-a928ad73e7ae";
const userId = "fixture-user-ada";
let now = 1_800_000_000_000;
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  now = 1_800_000_000_000;
  const directory = mkdtempSync(join(tmpdir(), "momo-cloud-membership-"));
  const sessions = new SessionRegistry({ file: join(directory, "sessions.json"), now: () => now });
  cleanups.push(() => { sessions.close(); rmSync(directory, { recursive: true, force: true }); });
  const members = new Map<string, { role: TeamRole; membershipVersion: number }>();
  members.set(userId, { role: "admin", membershipVersion: 1 });
  const asked: string[][] = [];
  let beforeAnswer: (() => Promise<void>) | undefined;
  const membership = createCloudHomeMembership({ sessions, identity, now: () => now, checkRoster: async ({ subjects, generation, accessEpoch }) => {
    asked.push(subjects);
    const result: CloudHomeRoster = { version: 1, bindingId, generation, accessEpoch, modelEpoch: 1, members: Object.fromEntries(subjects.map(id => [id, members.get(id) ?? null])) };
    await beforeAnswer?.();
    return result;
  } });
  cleanups.push(() => membership.close());
  const snapshot = (accessEpoch = 1): CloudHomeModelSnapshot => ({ ...identity, version: 1, bindingId, generation: 1, accessEpoch, modelEpoch: 1, issuedAt: now, expiresAt: now + 60_000, models: { status: "unconfigured" } });
  const claim = (id = userId, accessEpoch = 1, membershipVersion = 1): EnrolledCloudPairing => ({ bindingId, generation: 1, accessEpoch, userId: id, membershipVersion });
  async function open(id = userId, role: TeamRole = "admin") {
    const momoBinding = claim(id);
    expect(await membership.authorize(momoBinding, role)).toBe(true);
    return sessions.openPairing({ momoBinding, member: { email: `${id}@example.test`, role }, scopes: role === "member" ? ["client"] : ["admin", "client"] });
  }
  async function pair(id = userId, role: TeamRole = "admin") {
    const code = await open(id, role);
    const result = await sessions.exchangeAuthorized({ code: code.code, label: id, source: "fixture", attemptId: "fixture-attempt" });
    if (!result.ok) throw new Error(result.error);
    return result;
  }
  return { directory, sessions, membership, members, asked, snapshot, claim, open, pair, delay: (callback?: () => Promise<void>) => { beforeAnswer = callback; } };
}

describe("enrolled Cloud session membership", () => {
  it("requires a verified machine lease and exact immutable membership before opening or redeeming", async () => {
    const f = fixture();
    expect(await f.membership.authorize(f.claim(), "admin")).toBe(false);
    expect(() => f.sessions.openPairing()).toThrow();
    expect(await f.membership.accept(f.snapshot())).toBe(true);
    expect(await f.membership.authorize(f.claim(), "owner")).toBe(false);
    const code = await f.open();
    expect(f.sessions.exchange({ code: code.code, label: "unsafe sync", source: "fixture" }).ok).toBe(false);
    f.members.set(userId, { role: "member", membershipVersion: 2 });
    expect((await f.sessions.exchangeAuthorized({ code: code.code, label: "old admin", source: "fixture" })).ok).toBe(false);
    expect(f.sessions.list()).toEqual([]);
  });

  it("requires both the real HMAC and enrolled claim, including browser preview and replay", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    const secret = "fixture-runtime-signing-secret", timestamp = String(Math.floor(now / 1000));
    let sequence = 0;
    const signed = createCloudPairing({ secret, sessions: f.sessions, enrollment: f.membership, team: { id: identity.teamId, name: "Fixture" }, now: () => now });
    async function request(patch: Record<string, unknown> = {}, signature = true) {
      const body = Buffer.from(JSON.stringify({ member: { email: "ada@example.test", role: "admin" }, team: { id: identity.teamId }, momoBinding: f.claim(), ...patch }));
      const nonce = `fixture-nonce-${String(++sequence).padStart(8, "0")}`;
      return signed.handle({ body, timestamp, nonce, source: "fixture", signature: signature ? `v1=${cloudPairingSignature(secret, timestamp, nonce, body)}` : "v1=wrong" });
    }
    expect((await request({}, false)).status).toBe(401);
    expect((await request({ momoBinding: undefined })).status).toBe(403);
    expect((await request({ member: { email: "ada@example.test", role: "owner" } })).status).toBe(403);
    const browser = await request({ purpose: "browser", owner: "ada@example.test" });
    expect(browser.status).toBe(200);
    const credential = browser.body.credential as string;
    expect(f.sessions.previewBrowserSignIn(credential)).toBeNull();
    expect(await f.sessions.previewBrowserSignInAuthorized(credential)).toMatchObject({ owner: "ada@example.test" });
    const input = { code: credential, browser: true, label: "Browser", source: "fixture", attemptId: "browser-attempt" };
    const paired = await f.sessions.exchangeAuthorized(input);
    expect(paired.ok).toBe(true);
    expect(await f.sessions.exchangeAuthorized(input)).toEqual(paired);
    f.members.delete(userId);
    expect((await f.sessions.exchangeAuthorized(input)).ok).toBe(false);
    await f.membership.accept(f.snapshot(2));
    expect((await f.sessions.exchangeAuthorized(input)).ok).toBe(false);
  });

  it("inherits a reauthorized parent's private claim when opening a phone and closes it on removal", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    const parent = await f.pair(), record = f.sessions.authenticate(parent.token)!;
    const route = createTeamPhoneRoutes({ team: { id: identity.teamId, name: "Fixture" }, sessions: f.sessions, publicBase: () => identity.publicOrigin });
    let response: { code: string } | undefined, status: number | undefined;
    const ctx = { method: "POST", path: "/api/team/phone-pairing", auth: { kind: "session", session: record, scopes: record.scopes, via: "bearer" }, req: {}, res: {}, json: (_response: unknown, code: number, body: { code: string }) => { status = code; response = body; } } as unknown as RouteContext;
    await route(ctx);
    expect(status).toBe(200);
    const phone = await f.sessions.exchangeAuthorized({ code: response!.code, label: "Phone", source: "fixture-phone" });
    if (!phone.ok) throw new Error(phone.error);
    expect(f.sessions.authenticate(phone.token)?.momoBinding).toEqual(record.momoBinding);
    expect(f.sessions.authenticate(phone.token)?.scopes).toEqual(record.scopes);
    f.members.delete(userId);
    await route(ctx);
    expect(status).toBe(401);
    await f.membership.accept(f.snapshot(2));
    expect(f.sessions.authenticate(phone.token)).toBeNull();
  });

  it("invalidates sessions and tickets on generation rotation and rejects a rollback", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    const active = await f.pair();
    const ticket = f.sessions.issueStreamTicket(active.session.id);
    await f.membership.accept({ ...f.snapshot(), generation: 2 });
    expect(f.sessions.authenticate(active.token)).toBeNull();
    expect(f.sessions.redeemStreamTicket(ticket.ticket)).toBeNull();
    expect(await f.membership.authorize(f.claim(), "admin")).toBe(false);
    expect(await f.membership.accept(f.snapshot())).toBe(false);
  });

  it("keeps persisted enrolled sessions unavailable until a new live machine and member check", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    const active = await f.pair();
    f.membership.close(); f.sessions.close();
    const restored = new SessionRegistry({ file: join(f.directory, "sessions.json"), now: () => now });
    cleanups.push(() => restored.close());
    expect(restored.authenticate(active.token)).toBeNull();
    const membership = createCloudHomeMembership({ sessions: restored, identity, now: () => now, checkRoster: async ({ subjects, generation, accessEpoch }) => ({ version: 1, bindingId, generation, accessEpoch, modelEpoch: 1, members: Object.fromEntries(subjects.map(id => [id, f.members.get(id) ?? null])) }) });
    cleanups.push(() => membership.close());
    expect(restored.authenticate(active.token)).toBeNull();
    expect(await membership.accept(f.snapshot())).toBe(true);
    expect(restored.authenticate(active.token)?.scopes).toEqual(["admin", "client"]);
  });

  it("does not reopen fenced sessions when a new epoch roster is unavailable", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    const active = await f.pair();
    f.delay(async () => { throw new Error("fixture roster outage"); });
    expect(await f.membership.accept(f.snapshot(2))).toBe(false);
    expect(f.sessions.authenticate(active.token)).toBeNull();
    f.membership.invalidate("expired");
    expect(f.sessions.authenticate(active.token)).toBeNull();
    f.delay();
    expect(await f.membership.accept(f.snapshot(2))).toBe(true);
    expect(f.sessions.authenticate(active.token)).not.toBeNull();
  });

  it("removes legacy owner sessions only on a verified cutover and keeps volume files", async () => {
    const directory = mkdtempSync(join(tmpdir(), "momo-cloud-cutover-"));
    const file = join(directory, "sessions.json"), legacy = new SessionRegistry({ file, now: () => now });
    writeFileSync(join(directory, "conversation.txt"), "fixture-owned conversation");
    const owner = legacy.issue({ label: "Legacy owner", scopes: ["admin", "client"] });
    legacy.openPairing(); legacy.close();
    const sessions = new SessionRegistry({ file, now: () => now });
    cleanups.push(() => { sessions.close(); rmSync(directory, { recursive: true, force: true }); });
    const membership = createCloudHomeMembership({ sessions, identity: { ...identity, role: "home", teamId: null }, now: () => now, checkRoster: async () => { throw new Error("Personal home never asks a team roster"); } });
    cleanups.push(() => membership.close());
    expect(sessions.authenticate(owner.token)).toBeNull();
    expect(sessions.list()).toHaveLength(1);
    const accepted = await membership.accept({ ...identity, role: "home", teamId: null, version: 1, bindingId, generation: 1, accessEpoch: 1, modelEpoch: 1, issuedAt: now, expiresAt: now + 60_000, models: { status: "unavailable" } });
    expect(accepted).toBe(true);
    expect(sessions.list()).toEqual([]);
    expect(sessions.openPairings()).toEqual([]);
    expect(readFileSync(join(directory, "conversation.txt"), "utf8")).toBe("fixture-owned conversation");
  });

  it("fences every old epoch immediately and keeps unaffected sessions after exact user-id checks", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    f.members.set("other-user", { role: "member", membershipVersion: 1 });
    const admin = await f.pair(), member = await f.pair("other-user", "member");
    const revoked: string[] = [];
    f.sessions.onSessionRevoked(id => revoked.push(id));
    f.members.set(userId, { role: "member", membershipVersion: 2 });
    let release!: () => void;
    f.delay(() => new Promise<void>(resolve => { release = resolve; }));
    const accepting = f.membership.accept(f.snapshot(2));
    expect(f.sessions.authenticate(admin.token)).toBeNull();
    expect(f.sessions.authenticate(member.token)).toBeNull();
    release();
    expect(await accepting).toBe(true);
    expect(f.sessions.authenticate(admin.token)).toBeNull();
    expect(f.sessions.authenticate(member.token)?.scopes).toEqual(["client"]);
    expect(revoked).toContain(admin.session.id);
    expect(revoked).not.toContain(member.session.id);
    f.delay();
    f.members.set(userId, { role: "admin", membershipVersion: 3 });
    await f.membership.accept(f.snapshot(3));
    expect(f.sessions.authenticate(admin.token)).toBeNull();
    expect(f.sessions.authenticate(member.token)).not.toBeNull();
  });

  it("sweeps all enrolled pairing subjects in batches of at most fifty", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    for (let i = 0; i < 107; i++) { const id = `subject-${i}`; f.members.set(id, { role: "member", membershipVersion: 1 }); await f.open(id, "member"); }
    f.asked.length = 0;
    f.members.delete("subject-106");
    await f.membership.accept(f.snapshot(2));
    expect(f.asked.map(batch => batch.length)).toEqual([50, 50, 7]);
    expect(new Set(f.asked.flat()).size).toBe(107);
    expect(f.sessions.openPairings()).toHaveLength(106);
  });

  it("rejects stale roster completions and never revives removed or rotated claims", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    let release!: () => void;
    f.delay(() => new Promise<void>(resolve => { release = resolve; }));
    const authorizing = f.membership.authorize(f.claim(), "admin");
    f.membership.invalidate("revoked");
    release();
    expect(await authorizing).toBe(false);
    expect(await f.membership.accept(f.snapshot())).toBe(false);
  });

  it("preserves proven sessions on lease expiry, ends new grants, and revokes on confirmed loss", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    const active = await f.pair();
    const deadline = f.sessions.authenticate(active.token)!.expiresAt;
    now += 60_001;
    f.membership.invalidate("expired");
    expect(f.sessions.authenticate(active.token)?.expiresAt).toBe(deadline);
    expect(await f.membership.authorize(f.claim(), "admin")).toBe(false);
    f.membership.invalidate("revoked");
    expect(f.sessions.authenticate(active.token)).toBeNull();
  });

  it("closes an idle real SSE connection on epoch fencing and keeps unrelated local sessions", async () => {
    const f = fixture();
    await f.membership.accept(f.snapshot());
    const active = await f.pair();
    const localDirectory = mkdtempSync(join(tmpdir(), "momo-cloud-unrelated-"));
    const local = new SessionRegistry({ file: join(localDirectory, "sessions.json"), now: () => now });
    cleanups.push(() => { local.close(); rmSync(localDirectory, { recursive: true, force: true }); });
    const localSession = local.issue({ label: "local", scopes: ["admin"] });
    const server = createServer((request, response) => {
      if (!f.sessions.authenticate(request.headers.authorization?.slice(7))) { response.writeHead(401).end(); return; }
      response.writeHead(200, { "content-type": "text/event-stream" }); response.write(": connected\n\n");
      const remove = f.sessions.onSessionRevoked(id => { if (id === active.session.id) response.end(); });
      const unfence = f.sessions.onSessionFenced(id => { if (id === active.session.id) response.end(); });
      response.on("close", remove);
      response.on("close", unfence);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { headers: { authorization: `Bearer ${active.token}` } });
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      f.members.delete(userId);
      await f.membership.accept(f.snapshot(2));
      expect((await reader.read()).done).toBe(true);
      expect(f.sessions.authenticate(active.token)).toBeNull();
      expect(local.authenticate(localSession.token)).not.toBeNull();
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});
