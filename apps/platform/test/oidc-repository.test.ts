import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import { connectDatabase, migrate, transaction } from "../src/database.ts";
import { createInvitation } from "../src/invitations.ts";
import type { VerifiedOidcIdentity } from "../src/oidc/client.ts";
import { parseOidcProviders } from "../src/oidc/config.ts";
import { beginOidcFlow, consumeOidcFlow } from "../src/oidc/flow.ts";
import {
  changeOidcApproval, effectiveProvider, finishOidcIdentity, oidcProviderDigest, unlinkOidcIdentity,
  type OidcRepositoryConfig, type OtpProof,
} from "../src/oidc/repository.ts";
import { fixtureJson, startRuntimePlatformFixture, type RuntimePlatformFixture } from "./runtime-fixture.ts";

const prefix = "/api/platform/v1";
const denied = { code: "oidc_denied" };
const opaque = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function account(fixture: RuntimePlatformFixture, alias: string) {
  const email = `${alias}@example.test`;
  const { cookie, userId } = await fixture.login(email);
  const response = await fixture.request("/api/auth/get-session", { headers: { cookie } });
  assert.equal(response.status, 200);
  const { session } = await response.json();
  const proof: OtpProof = { userId, sessionId: session.id, createdAt: new Date(session.createdAt) };
  return { email, cookie, proof };
}

type Account = Awaited<ReturnType<typeof account>>;

async function organization(fixture: RuntimePlatformFixture, owner: Account, name: string) {
  const response = await fixture.request(`${prefix}/organizations`, fixtureJson({ name }, { cookie: owner.cookie }));
  assert.equal(response.status, 201);
  return (await response.json()).organization.id as string;
}

async function invite(fixture: RuntimePlatformFixture, organizationId: string, owner: Account, member: Account, role: "admin" | "member" = "member") {
  let token: string | null = null;
  await createInvitation(fixture.pool, owner.proof.userId, organizationId, { email: member.email, role }, fixture.platformOrigin, async ({ text }) => {
    const invitation = text.split("\n").find(line => line.startsWith(fixture.platformOrigin));
    assert.ok(invitation);
    token = new URL(invitation).searchParams.get("token");
  });
  assert.ok(token);
  const response = await fixture.request(`${prefix}/invitations/accept`, fixtureJson({ token }, { cookie: member.cookie }));
  assert.equal(response.status, 200);
}

const verified = (email: string, subject = "FixtureSubject"): VerifiedOidcIdentity => ({
  issuer: "https://id.example.test/Federation", subject, email, emailVerified: true,
});

async function approve(pool: Pool, config: OidcRepositoryConfig, organizationId: string, account: Account, enabled = true) {
  const provider = config.oidc?.providers.get(organizationId);
  return changeOidcApproval(pool, {
    organizationId, ownerId: account.proof.userId, enabled,
    expectedDigest: enabled && provider ? oidcProviderDigest(config, provider) : undefined,
  }, config);
}

async function flow(pool: Pool, config: OidcRepositoryConfig, organizationId: string, proof: OtpProof | null = null, source = "192.0.2.1", next?: string) {
  return beginOidcFlow(pool, { config, organizationId, intent: proof ? "link" : "login", currentOtp: proof, source, next });
}

async function consume(pool: Pool, config: OidcRepositoryConfig, start: Awaited<ReturnType<typeof flow>>, overrides: { providerId?: string; browserCookie?: string } = {}) {
  assert.ok(config.oidc);
  return consumeOidcFlow(pool, {
    providerId: start.provider.id, state: start.flow.state, browserCookie: start.cookieValue, stateKey: config.oidc.stateKey, ...overrides,
  });
}

async function attempt(pool: Pool, config: OidcRepositoryConfig, organizationId: string, proof: OtpProof | null = null) {
  const result = await consume(pool, config, await flow(pool, config, organizationId, proof));
  assert.ok(result);
  return result;
}

async function link(pool: Pool, config: OidcRepositoryConfig, organizationId: string, account: Account, claims = verified(account.email)) {
  return finishOidcIdentity(pool, { attempt: await attempt(pool, config, organizationId, account.proof), claims, currentOtp: account.proof }, config);
}

async function scopedSession(pool: Pool, userId: string, linkId: string, epoch: number) {
  const id = randomUUID();
  await pool.query(`INSERT INTO "session" ("id", "userId", "token", "oidcLinkId", "oidcEpoch", "createdAt", "updatedAt", "expiresAt")
    VALUES ($1, $2, $3, $4, $5, now(), now(), now() + interval '1 hour')`, [id, userId, opaque(), linkId, epoch]);
  return id;
}

async function seedLegacyRows(pool: Pool) {
  const id = Object.fromEntries(["user", "session", "organization", "workspace", "device", "binding", "handoff", "code", "grant"].map(name => [name, randomUUID()])) as Record<string, string>;
  await transaction(pool, async db => {
    await db.query(`INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
      VALUES ($1, 'Legacy member', 'legacy@example.test', true, now(), now())`, [id.user]);
    await db.query(`INSERT INTO "session" (id, token, "userId", "createdAt", "updatedAt", "expiresAt")
      VALUES ($1, $2, $3, now(), now(), now() + interval '1 hour')`, [id.session, opaque(), id.user]);
    await db.query("INSERT INTO momo_organizations (id, name) VALUES ($1, 'Legacy organization')", [id.organization]);
    await db.query("INSERT INTO momo_memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')", [id.organization, id.user]);
    await db.query(`INSERT INTO momo_desktop_devices (id, organization_id, user_id, platform, name, credential_hash, credential_expires_at, authorization_version)
      SELECT $1, organization_id, user_id, 'darwin', 'Legacy device', $2, now() + interval '1 day', authorization_version
      FROM momo_memberships WHERE organization_id = $3 AND user_id = $4`, [id.device, hash(opaque()), id.organization, id.user]);
    await db.query("INSERT INTO momo_workspaces (id, organization_id, name, slug) VALUES ($1, $2, 'Legacy workspace', 'legacy-workspace')", [id.workspace, id.organization]);
    await db.query("INSERT INTO momo_workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [id.workspace, id.user]);
    await db.query(`INSERT INTO momo_runtime_bindings (id, workspace_id, organization_id, origin, token_hash)
      VALUES ($1, $2, $3, 'https://legacy.example.test', $4)`, [id.binding, id.workspace, id.organization, hash(opaque())]);
    const { authorization_version: memberVersion } = (await db.query<{ authorization_version: number }>(
      "SELECT authorization_version FROM momo_workspace_members WHERE workspace_id = $1 AND user_id = $2", [id.workspace, id.user])).rows[0];
    const challenge = createHash("sha256").update(opaque()).digest("base64url");
    await db.query(`INSERT INTO momo_handoff_requests (id, workspace_id, binding_id, binding_version, source_hash, state, challenge,
      status, user_id, account_session_id, member_version, role, code_id, created_at, expires_at)
      VALUES ($1, $2, $3, 1, $4, $5, $6, 'approved', $7, $8, $9, 'admin', $10, now(), now() + interval '5 minutes')`,
    [id.handoff, id.workspace, id.binding, hash(opaque()), opaque(), challenge, id.user, id.session, memberVersion, id.code]);
    await db.query(`INSERT INTO momo_handoff_codes (id, request_id, workspace_id, binding_id, binding_version, user_id, account_session_id,
      member_version, role, token_hash, issued_at, expires_at, authority_expires_at, consumed_at)
      VALUES ($1, $2, $3, $4, 1, $5, $6, $7, 'admin', $8, now(), now() + interval '1 minute', now() + interval '1 hour', now())`,
    [id.code, id.handoff, id.workspace, id.binding, id.user, id.session, memberVersion, hash(opaque())]);
    await db.query(`INSERT INTO momo_workspace_grants (id, code_id, workspace_id, binding_id, binding_version, user_id, account_session_id,
      member_version, role, token_hash, issued_at, expires_at, authority_expires_at)
      VALUES ($1, $2, $3, $4, 1, $5, $6, $7, 'admin', $8, now(), now() + interval '1 hour', now() + interval '1 hour')`,
    [id.grant, id.code, id.workspace, id.binding, id.user, id.session, memberVersion, hash(opaque())]);
  });
}

async function legacySnapshot(pool: Pool, migrated: boolean) {
  const tables = ['"user"', '"session"', "momo_organizations", "momo_memberships", "momo_desktop_devices", "momo_workspaces", "momo_workspace_members", "momo_runtime_bindings", "momo_handoff_requests", "momo_handoff_codes", "momo_workspace_grants"];
  const strips: Record<string, string> = migrated ? { '"session"': " - 'oidcLinkId' - 'oidcEpoch'", momo_memberships: " - 'oidc_unlinked_at'" } : {};
  return Object.fromEntries(await Promise.all(tables.map(async table => {
    const row = (await pool.query<{ digest: string }>(`SELECT md5(jsonb_agg(to_jsonb(t)${strips[table] ?? ""})::text) AS digest FROM ${table} t`)).rows[0];
    assert.ok(row.digest);
    return [table, row.digest];
  })));
}

test("OIDC repository on an isolated platform and PostgreSQL", async t => {
  const fixture = await startRuntimePlatformFixture();
  const { pool } = fixture;
  const replica = connectDatabase(pool.options.connectionString!);
  t.after(async () => { try { await replica.end(); } finally { await fixture.close(); } });
  const alice = await account(fixture, "alpha-owner");
  const bob = await account(fixture, "beta-owner");
  const member = await account(fixture, "alpha-member");
  const alpha = await organization(fixture, alice, "Alpha OIDC fixture");
  const beta = await organization(fixture, bob, "Beta OIDC fixture");
  await invite(fixture, alpha, alice, member, "admin");
  const makeProvider = (organizationId: string) => ({
    id: randomUUID(), organizationId, label: "Fixture identity provider", issuer: verified(member.email).issuer,
    clientId: "fixture-client", clientSecret: opaque(), signingAlg: "RS256" as const,
    endpointOrigins: ["https://token.example.test", "https://authorize.example.test"],
  });
  const alphaProvider = makeProvider(alpha), betaProvider = makeProvider(beta);
  const config: OidcRepositoryConfig = {
    authSecret: opaque(), oidc: { consoleOrigin: fixture.consoleOrigin, stateKey: randomBytes(32), providers: parseOidcProviders([alphaProvider, betaProvider]) },
  };
  const withProviders = (...providers: (typeof alphaProvider)[]): OidcRepositoryConfig => ({
    ...config, oidc: { ...config.oidc!, providers: parseOidcProviders(providers) },
  });

  await t.test("activates only a current approved revision and reserves provider UUID/organization/issuer", async () => {
    assert.equal(await effectiveProvider(pool, config, alpha), null);
    await assert.rejects(approve(pool, config, alpha, member), { code: "owner_required" });
    await assert.rejects(approve(pool, config, alpha, bob), { code: "organization_not_found" });
    await assert.rejects(changeOidcApproval(pool, { organizationId: alpha, ownerId: alice.proof.userId, enabled: true }, config), { code: "oidc_approval_changed" });
    assert.deepEqual(await approve(pool, config, alpha, alice), { provider: { id: alphaProvider.id, label: alphaProvider.label, issuer: alphaProvider.issuer, enabled: true, needsApproval: false } });
    const first = (await effectiveProvider(pool, config, alpha))!;
    assert.equal(first.epoch, 1);
    await approve(pool, config, alpha, alice);
    assert.equal((await effectiveProvider(replica, config, alpha))?.epoch, first.epoch);
    const display = withProviders({ ...alphaProvider, label: "Renamed", endpointOrigins: [...alphaProvider.endpointOrigins].reverse() });
    display.oidc!.stateKey = randomBytes(32);
    assert.equal((await effectiveProvider(replica, display, alpha))?.digest, first.digest);
    assert.equal(await effectiveProvider(pool, { ...config, authSecret: opaque() }, alpha), null);
    for (const next of [
      { ...alphaProvider, clientSecret: opaque() }, { ...alphaProvider, clientId: "new-client" },
      { ...alphaProvider, issuer: "https://id.example.test/federation" }, { ...alphaProvider, signingAlg: "ES256" as const },
      { ...alphaProvider, endpointOrigins: ["https://authorize.example.test"] },
    ]) assert.equal(await effectiveProvider(pool, { ...config, oidc: { ...config.oidc!, providers: parseOidcProviders([next]) } }, alpha), null);
    assert.equal(await effectiveProvider(pool, { ...config, oidc: { ...config.oidc!, consoleOrigin: "https://console.example.test" } }, alpha), null);

    const rotated = withProviders({ ...alphaProvider, clientSecret: opaque() });
    const staleFlow = await flow(pool, config, alpha);
    await assert.rejects(changeOidcApproval(replica, { organizationId: alpha, ownerId: alice.proof.userId, enabled: true, expectedDigest: first.digest }, rotated), { code: "oidc_approval_changed" });
    await approve(replica, rotated, alpha, alice);
    assert.equal((await effectiveProvider(pool, rotated, alpha))?.epoch, 2);
    assert.equal(await effectiveProvider(pool, config, alpha), null);
    assert.equal(await consume(pool, config, staleFlow), null);
    await assert.rejects(approve(pool, withProviders({ ...alphaProvider, id: randomUUID() }), alpha, alice), { status: 409 });
    assert.deepEqual(await approve(pool, { authSecret: config.authSecret }, alpha, alice, false), { provider: null });
    assert.equal(await effectiveProvider(pool, rotated, alpha), null);
    await assert.rejects(approve(pool, withProviders({ ...alphaProvider, organizationId: beta }), beta, bob), { status: 409 });
    await assert.rejects(approve(pool, withProviders({ ...alphaProvider, issuer: "https://id.example.test/federation" }), alpha, alice), { status: 409 });
    const audit = await pool.query("SELECT actor_user_id, action, resource_id FROM momo_audit_events WHERE organization_id = $1 AND action LIKE 'oidc.%' ORDER BY created_at", [alpha]);
    assert.deepEqual(audit.rows, ["oidc.provider_enabled", "oidc.provider_enabled", "oidc.provider_disabled"].map(action => ({ actor_user_id: alice.proof.userId, action, resource_id: alphaProvider.id })));
    await approve(pool, config, alpha, alice);
    await approve(pool, config, beta, bob);
  });

  await t.test("commits a single browser-bound flow across replicas and keeps secrets out of rows", async () => {
    const request = randomUUID();
    const start = await flow(pool, config, alpha, null, "192.0.2.1", `/connect?request=${request}`);
    assert.match(start.flow.verifier, /^[A-Za-z0-9._~-]{43,128}$/u);
    const rows = (await pool.query("SELECT * FROM momo_oidc_flows WHERE state_hash = $1", [hash(start.flow.state)])).rows;
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.cookie_hash, hash(start.cookieValue));
    assert.equal(row.source_hash.length, 64);
    assert.equal(row.expires_at.getTime() - row.created_at.getTime(), 300_000);
    for (const value of [start.flow.state, start.cookieValue, start.flow.nonce, start.flow.verifier, "192.0.2.1"]) {
      assert.ok(!JSON.stringify({ ...row, sealed: row.sealed.toString("base64") }).includes(value));
      assert.ok(!row.sealed.includes(value));
    }
    assert.equal(await consume(pool, config, start, { browserCookie: "" }), null);
    assert.equal(await consume(pool, config, start, { browserCookie: opaque() }), null);
    assert.equal(await consume(pool, config, start, { providerId: betaProvider.id }), null);
    const results = await Promise.all([consume(pool, config, start), consume(replica, config, start)]);
    assert.equal(results.filter(Boolean).length, 1);
    const consumed = results.find(Boolean)!;
    assert.deepEqual(consumed.flow, start.flow);
    assert.equal(consumed.returnPath, `/connect?request=${request}`);
    assert.equal((await replica.query("SELECT 1 FROM momo_oidc_flows WHERE state_hash = $1", [hash(start.flow.state)])).rowCount, 0);

    const expired = await flow(pool, config, alpha);
    await pool.query("UPDATE momo_oidc_flows SET created_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute' WHERE state_hash = $1", [hash(expired.flow.state)]);
    assert.equal(await consume(replica, config, expired), null);
    const correct = await flow(pool, config, alpha, null, "192.0.2.1", "//outside.example.test/workspaces");
    const tampered = await flow(pool, config, alpha);
    await pool.query("UPDATE momo_oidc_flows SET sealed = (SELECT sealed FROM momo_oidc_flows WHERE state_hash = $2) WHERE state_hash = $1", [hash(tampered.flow.state), hash(correct.flow.state)]);
    assert.equal(await consume(replica, config, tampered), null);
    assert.equal((await consume(replica, config, correct))?.returnPath, "/workspaces");
    const rotated = await flow(pool, config, alpha);
    const nextConfig = withProviders(alphaProvider, betaProvider);
    nextConfig.oidc!.stateKey = randomBytes(32);
    assert.equal(await consume(replica, nextConfig, rotated), null);
    assert.equal(await consume(replica, config, rotated), null);
  });

  await t.test("serializes shared per-source and global capacity across independent connection pools", async () => {
    const starts = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => flow(i % 2 ? replica : pool, config, i % 2 ? alpha : beta, null, "192.0.2.100")));
    assert.equal(starts.filter(item => item.status === "fulfilled").length, 10);
    for (const item of starts) if (item.status === "rejected") assert.equal(item.reason.status, 429);
    const restarted = connectDatabase(pool.options.connectionString!);
    try {
      await assert.rejects(flow(restarted, config, alpha, null, "192.0.2.100"), { status: 429 });
    } finally {
      await restarted.end();
    }
    await pool.query("UPDATE momo_oidc_flows SET created_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute' WHERE state_hash = (SELECT state_hash FROM momo_oidc_flows LIMIT 1)");
    await flow(replica, config, alpha, null, "192.0.2.100");
    const remaining = (await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM momo_oidc_flows")).rows[0].count;
    assert.equal(remaining, 10);
    const active = (await effectiveProvider(pool, config, alpha))!;
    await pool.query(`INSERT INTO momo_oidc_flows (state_hash, cookie_hash, source_hash, provider_id, organization_id, epoch, revision, intent, return_path, sealed, created_at, expires_at)
      SELECT lpad(i::text, 64, '0'), lpad(i::text, 64, '1'), lpad(i::text, 64, '2'), $1, $2, $3, $4, 'login', '/workspaces',
        decode(repeat('00', 64), 'hex'), now(), now() + interval '300 seconds' FROM generate_series(1, $5::integer) AS i`, [alphaProvider.id, alpha, active.epoch, active.digest, 999 - remaining]);
    const last = await Promise.allSettled([flow(pool, config, alpha, null, "192.0.2.111"), flow(replica, config, beta, null, "192.0.2.112")]);
    assert.equal(last.filter(item => item.status === "fulfilled").length, 1);
    for (const item of last) if (item.status === "rejected") assert.equal(item.reason.status, 429);
    assert.equal((await pool.query("SELECT 1 FROM momo_oidc_flows")).rowCount, 1000);
    await pool.query("DELETE FROM momo_oidc_flows");
  });

  await t.test("links exact existing identities with fresh OTP and preserves global ownership", async () => {
    const unknown = await attempt(pool, config, alpha);
    await assert.rejects(finishOidcIdentity(pool, { attempt: unknown, claims: verified(alice.email), currentOtp: null }, config), denied);
    const active = await attempt(pool, config, alpha, alice.proof);
    for (const currentOtp of [null, bob.proof, { ...alice.proof, sessionId: randomUUID() }, { ...alice.proof, createdAt: new Date(0) }]) {
      await assert.rejects(finishOidcIdentity(pool, { attempt: active, claims: verified(alice.email), currentOtp }, config), denied);
    }
    for (const claims of [verified(bob.email), { ...verified(alice.email), emailVerified: false }, { ...verified(alice.email), issuer: "https://id.example.test/federation" }]) {
      await assert.rejects(finishOidcIdentity(pool, { attempt: active, claims, currentOtp: alice.proof }, config), denied);
    }
    await assert.rejects(flow(pool, config, beta, alice.proof), denied);
    const secondProof = await account(fixture, "alpha-owner");
    const stale = await attempt(pool, config, alpha, secondProof.proof);
    const staleAt = (await pool.query<{ created: Date }>(`UPDATE "session" SET "createdAt" = now() - interval '6 minutes' WHERE id = $1 RETURNING "createdAt" AS created`, [secondProof.proof.sessionId])).rows[0].created;
    await assert.rejects(finishOidcIdentity(pool, { attempt: stale, claims: verified(alice.email), currentOtp: secondProof.proof }, config), denied);
    await assert.rejects(flow(pool, config, alpha, { ...secondProof.proof, createdAt: staleAt }), denied);

    const linkA = await attempt(pool, config, alpha, alice.proof);
    const linkB = await attempt(replica, config, beta, bob.proof);
    const before = (await pool.query('SELECT (SELECT count(*) FROM "user") AS users, (SELECT count(*) FROM "account") AS accounts, (SELECT count(*) FROM momo_memberships) AS memberships')).rows[0];
    const raced = await Promise.allSettled([
      finishOidcIdentity(pool, { attempt: linkA, claims: verified(alice.email), currentOtp: alice.proof }, config),
      finishOidcIdentity(replica, { attempt: linkB, claims: verified(bob.email), currentOtp: bob.proof }, config),
    ]);
    assert.equal(raced.filter(item => item.status === "fulfilled").length, 1);
    const winnerIndex = raced.findIndex(item => item.status === "fulfilled");
    const winner = winnerIndex === 0 ? alice : bob;
    const loser = winnerIndex === 0 ? bob : alice;
    const winnerOrg = winnerIndex === 0 ? alpha : beta;
    const loserOrg = winnerIndex === 0 ? beta : alpha;
    const deniedAttempt = raced.find(item => item.status === "rejected");
    assert.equal(deniedAttempt?.reason.code, denied.code);
    const winnerResult = raced[winnerIndex];
    assert.ok(winnerResult.status === "fulfilled");
    const existing = await link(pool, config, winnerOrg, winner, verified(` ${winner.email.toUpperCase()} `));
    assert.deepEqual(existing, winnerResult.value);
    const loggedIn = await finishOidcIdentity(replica, {
      attempt: await attempt(replica, config, winnerOrg), claims: { ...verified(loser.email), emailVerified: false }, currentOtp: null,
    }, config);
    assert.deepEqual(loggedIn, existing);
    await assert.rejects(link(pool, config, winnerOrg, winner, verified(winner.email, "fixturesubject")), denied);
    const distinct = await link(pool, config, loserOrg, loser, verified(loser.email, "fixturesubject"));
    assert.notEqual(distinct.userId, existing.userId);
    const after = (await pool.query('SELECT (SELECT count(*) FROM "user") AS users, (SELECT count(*) FROM "account") AS accounts, (SELECT count(*) FROM momo_memberships) AS memberships')).rows[0];
    assert.deepEqual(after, before);
    assert.equal((await pool.query("SELECT 1 FROM momo_audit_events WHERE action = 'oidc.identity_linked'")).rowCount, 2);
    await assert.rejects(pool.query('UPDATE momo_oidc_identities SET user_id = $1 WHERE issuer = $2 AND subject = $3', [loser.proof.userId, verified(winner.email).issuer, "FixtureSubject"]), { code: "23514" });
    const winnerSession = await scopedSession(pool, winner.proof.userId, existing.linkId, existing.epoch);
    const scopedProof = (await pool.query<{ createdAt: Date }>('SELECT "createdAt" FROM "session" WHERE id = $1', [winnerSession])).rows[0];
    await assert.rejects(flow(pool, config, winnerOrg, { ...winner.proof, sessionId: winnerSession, createdAt: scopedProof.createdAt }), denied);
    const loserSession = await scopedSession(pool, loser.proof.userId, distinct.linkId, distinct.epoch);
    await assert.rejects(scopedSession(pool, loser.proof.userId, existing.linkId, existing.epoch), { code: "23503" });
    const pending = await flow(pool, config, winnerOrg, winner.proof);
    const loginInExchange = await attempt(replica, config, winnerOrg);
    const linkInExchange = await attempt(replica, config, winnerOrg, winner.proof);
    await unlinkOidcIdentity(replica, winnerOrg, winner.proof.userId);
    await unlinkOidcIdentity(pool, winnerOrg, winner.proof.userId);
    assert.equal(await consume(pool, config, pending), null);
    assert.deepEqual((await pool.query<{ id: string }>('SELECT id FROM "session" WHERE id = ANY($1) ORDER BY id', [[winnerSession, loserSession, winner.proof.sessionId]])).rows.map(row => row.id).sort(), [loserSession, winner.proof.sessionId].sort());
    assert.equal((await pool.query("SELECT 1 FROM momo_audit_events WHERE action = 'oidc.link_removed'")).rowCount, 1);
    await assert.rejects(finishOidcIdentity(replica, { attempt: linkInExchange, claims: verified(winner.email), currentOtp: winner.proof }, config), denied);
    await assert.rejects(pool.query('DELETE FROM momo_oidc_identities WHERE issuer = $1 AND subject = $2', [verified(winner.email).issuer, "FixtureSubject"]), { code: "23514" });
    const explicitlyRelinked = await link(replica, config, winnerOrg, winner);
    assert.notEqual(explicitlyRelinked.linkId, existing.linkId);
    assert.equal(explicitlyRelinked.epoch, existing.epoch);
    await assert.rejects(finishOidcIdentity(replica, { attempt: loginInExchange, claims: verified(winner.email), currentOtp: null }, config), denied);
    await unlinkOidcIdentity(pool, loserOrg, loser.proof.userId);
    await assert.rejects(link(replica, config, loserOrg, loser), denied);
    assert.equal((await pool.query("SELECT 1 FROM momo_oidc_identities")).rowCount, 2);
  });

  await t.test("invalidates consumed attempts on membership removal/reinvite or disable/reapproval", async () => {
    const consent = await link(pool, config, alpha, member, verified(member.email, "FixtureMember"));
    const sessionId = await scopedSession(pool, member.proof.userId, consent.linkId, consent.epoch);
    const competing = await attempt(replica, config, alpha, member.proof);
    const pending = await flow(replica, config, alpha, member.proof);
    const unlinkedOtp = await attempt(replica, config, alpha);
    const removed = await fixture.request(`${prefix}/organizations/${alpha}/members/${member.proof.userId}`, {
      method: "DELETE", headers: { cookie: alice.cookie },
    });
    assert.equal(removed.status, 204);
    assert.equal((await pool.query('SELECT 1 FROM "session" WHERE id = $1', [sessionId])).rowCount, 0);
    assert.equal(await consume(replica, config, pending), null);
    await invite(fixture, alpha, alice, member);
    await assert.rejects(finishOidcIdentity(replica, { attempt: competing, claims: verified(member.email, "FixtureMember"), currentOtp: member.proof }, config), denied);
    await assert.rejects(finishOidcIdentity(replica, { attempt: unlinkedOtp, claims: verified(member.email, "FixtureMember"), currentOtp: null }, config), denied);
    assert.equal((await pool.query("SELECT role FROM momo_memberships WHERE organization_id = $1 AND user_id = $2", [alpha, member.proof.userId])).rows[0].role, "member");
    const relinked = await link(replica, config, alpha, member, verified(member.email, "FixtureMember"));
    assert.notEqual(relinked.linkId, consent.linkId);
    const current = await attempt(replica, config, alpha, member.proof);
    const signedOut = await account(fixture, "alpha-member");
    const late = await attempt(pool, config, alpha, signedOut.proof);
    assert.equal((await fixture.request("/api/auth/sign-out", fixtureJson({}, { cookie: signedOut.cookie }))).status, 200);
    await assert.rejects(finishOidcIdentity(replica, { attempt: late, claims: verified(member.email, "FixtureMember"), currentOtp: signedOut.proof }, config), denied);
    await pool.query('UPDATE "user" SET "emailVerified" = false WHERE id = $1', [member.proof.userId]);
    try {
      await assert.rejects(finishOidcIdentity(replica, { attempt: current, claims: verified(member.email, "FixtureMember"), currentOtp: member.proof }, config), denied);
    } finally {
      await pool.query('UPDATE "user" SET "emailVerified" = true WHERE id = $1', [member.proof.userId]);
    }

    const scoped = await scopedSession(pool, member.proof.userId, relinked.linkId, relinked.epoch);
    const other = await link(pool, config, beta, bob, verified(bob.email, "OtherFixtureSubject"));
    const otherScoped = await scopedSession(pool, other.userId, other.linkId, other.epoch);
    const inExchange = await attempt(replica, config, alpha);
    const next = await flow(replica, config, alpha);
    await approve(pool, config, alpha, alice, false);
    assert.equal(await consume(replica, config, next), null);
    await assert.rejects(finishOidcIdentity(replica, { attempt: inExchange, claims: verified(member.email, "FixtureMember"), currentOtp: null }, config), denied);
    await approve(pool, config, alpha, alice);
    assert.equal((await effectiveProvider(replica, config, alpha))?.epoch, relinked.epoch + 2);
    await assert.rejects(finishOidcIdentity(replica, { attempt: inExchange, claims: verified(member.email, "FixtureMember"), currentOtp: null }, config), denied);
    await assert.rejects(finishOidcIdentity(replica, { attempt: await attempt(replica, config, alpha), claims: verified(member.email, "FixtureMember"), currentOtp: null }, config), denied);
    const renewed = await link(replica, config, alpha, member, verified(member.email, "FixtureMember"));
    assert.equal(renewed.linkId, relinked.linkId);
    assert.equal(renewed.epoch, relinked.epoch + 2);
    assert.deepEqual((await pool.query<{ id: string }>('SELECT id FROM "session" WHERE id = ANY($1)', [[scoped, otherScoped, member.proof.sessionId]])).rows.map(row => row.id).sort(), [otherScoped, member.proof.sessionId].sort());
  });

  await t.test("upgrades the available pre-OIDC migration baseline twice without changing existing accounts, devices or grants", async t => {
    await assert.rejects(pool.query('UPDATE "session" SET "oidcEpoch" = 1 WHERE id = $1', [alice.proof.sessionId]), { code: "23514" });
    const directory = new URL("../migrations/", import.meta.url);
    const baseline = (await readdir(directory)).filter(name => /^000[1-9]_[a-z0-9_]+\.sql$/u.test(name)).sort();
    assert.equal(baseline.length >= 7, true);
    await pool.query("CREATE SCHEMA oidc_upgrade_fixture");
    const legacy = new Pool({ connectionString: pool.options.connectionString, options: "-c search_path=oidc_upgrade_fixture,pg_catalog" });
    t.after(() => legacy.end());
    await transaction(legacy, async db => {
      await db.query("CREATE TABLE momo_schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
      for (const file of baseline) {
        const sql = await readFile(new URL(file, directory), "utf8");
        await db.query(sql);
        await db.query("INSERT INTO momo_schema_migrations (version, checksum) VALUES ($1, $2)", [file, hash(sql)]);
      }
    });
    await seedLegacyRows(legacy);
    const prior = (await legacy.query("SELECT version, checksum, applied_at FROM momo_schema_migrations ORDER BY version")).rows;
    const previousData = await legacySnapshot(legacy, false);
    await migrate(legacy);
    await migrate(legacy);
    assert.deepEqual(await legacySnapshot(legacy, true), previousData);
    const rows = (await legacy.query("SELECT version, checksum, applied_at FROM momo_schema_migrations ORDER BY version")).rows;
    assert.deepEqual(rows.slice(0, baseline.length), prior);
    assert.equal(rows[baseline.length].version, "0010_oidc.sql");
    assert.equal((await legacy.query('SELECT id FROM "session" WHERE "oidcLinkId" IS NULL AND "oidcEpoch" IS NULL')).rowCount, 1);
    assert.equal((await fixture.request(`${prefix}/session`, { headers: { cookie: member.cookie } })).status, 200);
    await fixture.recordEvidence({ event: "oidc_repository_migrations_verified", priorMigrations: baseline });
    t.diagnostic(`Baseline migrations: ${baseline.join(", ")}`);
  });
});
