import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createWorkspaceRuntimeProbes } from "../src/workspace-runtime-probe.ts";
import { bindWorkspaceRuntime, setWorkspaceMember } from "../src/workspace-access.ts";
import { transaction } from "../src/database.ts";
import { createTestConfig } from "./fixture.ts";
import { fixtureAccountWorkspace, startRuntimePlatformFixture } from "./runtime-fixture.ts";
import type { PlatformAccount } from "../src/oidc/session-access.ts";

async function fixture() {
  const platform = await startRuntimePlatformFixture();
  try {
    const [a, b, member] = await Promise.all([platform.login("probe-owner-a@example.test"), platform.login("probe-owner-b@example.test"), platform.login("probe-member@example.test")]);
    const [workspace, other] = await Promise.all([fixtureAccountWorkspace(platform, a.cookie, "Probe A"), fixtureAccountWorkspace(platform, b.cookie, "Probe B")]);
    const account = async (user: { userId: string }): Promise<PlatformAccount> => ({ userId: user.userId, sessionId: (await platform.pool.query<{ id: string }>('SELECT id FROM "session" WHERE "userId" = $1', [user.userId])).rows[0]!.id, oidc: null });
    const [ownerA, ownerB, memberA] = await Promise.all([account(a), account(b), account(member)]);
    await platform.pool.query("INSERT INTO momo_memberships(organization_id,user_id,role) VALUES ($1,$2,'member')", [workspace.organizationId, memberA.userId]);
    await transaction(platform.pool, db => setWorkspaceMember(db, { kind: "user", userId: ownerA.userId }, workspace.id, memberA.userId, "admin"));
    const bind = async (workspaceId: string) => {
      const binding = await transaction(platform.pool, db => bindWorkspaceRuntime(db, { kind: "operator", id: "probe-fixture" }, workspaceId, `https://${workspaceId}.runtime.example.test`));
      await platform.pool.query("UPDATE momo_workspaces SET status='running' WHERE id=$1", [workspaceId]);
      return binding;
    };
    const [runtimeA, runtimeB] = await Promise.all([bind(workspace.id), bind(other.id)]);
    const probes = createWorkspaceRuntimeProbes({ pool: platform.pool, config: createTestConfig(platform.platformOrigin) });
    const month = new Date().toISOString().slice(0, 7);
    const issue = (actor = ownerA, workspaceId = workspace.id) => probes.issue({ account: actor, workspaceId, purpose: { kind: "usage-open", month } });
    return { ...platform, ownerA, ownerB, memberA, workspace, other, runtimeA, runtimeB, probes, issue, bind };
  } catch (error) { await platform.close(); throw error; }
}

test("one-use probes bind purpose, actor, account session and current runtime", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  for (const [actor, id] of [[f.ownerB, f.workspace.id], [f.ownerA, f.other.id], [f.ownerA, randomUUID()], [f.memberA, f.workspace.id]] as const) {
    await assert.rejects(f.issue(actor, id), error => [403, 404].includes((error as { status: number }).status));
  }
  const issued = await f.issue();
  assert.equal(issued.work.workspaceId, f.workspace.id); assert.equal(issued.work.actorId, f.ownerA.userId);
  await assert.rejects(f.probes.redeem(f.runtimeB.token, issued.input), { status: 404 });
  await assert.rejects(f.probes.redeem("omb_workspace_fake", issued.input), { status: 401 });
  await assert.rejects(f.probes.redeem(f.runtimeA.token, { ...issued.input, nonce: "A".repeat(43) }), { status: 404 });
  assert.deepEqual(await f.probes.redeem(f.runtimeA.token, issued.input), issued.work);
  await assert.rejects(f.probes.redeem(f.runtimeA.token, issued.input), { status: 404 });
  assert.deepEqual(await f.probes.verify(issued.input, f.ownerA, f.workspace.id), issued.work);
  await assert.rejects(f.probes.verify(issued.input, f.ownerB, f.workspace.id), { status: 404 });
  const row = (await f.pool.query("SELECT * FROM momo_workspace_console_probes")).rows[0];
  assert.ok(!JSON.stringify(row).includes(issued.input.ticket));
  assert.ok(!JSON.stringify(row).includes(f.runtimeA.token));
  await f.pool.query('DELETE FROM "session" WHERE id=$1', [f.ownerA.sessionId]);
  await assert.rejects(f.probes.verify(issued.input, f.ownerA, f.workspace.id), { status: 404 });
});

test("probe redemption and result recheck reject membership loss, expiry, rotation and suspension", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const issued = await f.issue(); await f.probes.redeem(f.runtimeA.token, issued.input);
  await f.pool.query("UPDATE momo_memberships SET role='member' WHERE organization_id=$1 AND user_id=$2", [f.workspace.organizationId, f.ownerA.userId]);
  await assert.rejects(f.probes.verify(issued.input, f.ownerA, f.workspace.id), { status: 404 });
  await f.pool.query("UPDATE momo_memberships SET role='owner' WHERE organization_id=$1 AND user_id=$2", [f.workspace.organizationId, f.ownerA.userId]);
  const old = await f.issue();
  await f.pool.query("UPDATE momo_workspace_console_probes SET issued_at=statement_timestamp()-interval '16 seconds',expires_at=statement_timestamp()-interval '1 second' WHERE nonce=$1", [old.input.nonce]);
  await assert.rejects(f.probes.redeem(f.runtimeA.token, old.input), { status: 404 });
  const rotated = await f.issue(), current = await f.bind(f.workspace.id);
  await assert.rejects(f.probes.redeem(f.runtimeA.token, rotated.input), { status: 401 });
  await assert.rejects(f.probes.redeem(current.token, rotated.input), { status: 404 });
  const suspended = await f.issue(); await f.pool.query("UPDATE momo_workspaces SET status='suspended' WHERE id=$1", [f.workspace.id]);
  await assert.rejects(f.probes.redeem(current.token, suspended.input), { status: 401 });
  await assert.rejects(f.issue(), { status: 503 });
});

test("probe rates survive expired-ticket cleanup and concurrent readers cannot double-consume", { timeout: 75_000 }, async t => {
  const f = await fixture(); t.after(() => f.close());
  const one = await f.issue();
  const attempts = await Promise.allSettled([f.probes.redeem(f.runtimeA.token, one.input), f.probes.redeem(f.runtimeA.token, one.input)]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  for (let i = 1; i < 12; i++) { const next = await f.issue(); await f.probes.redeem(f.runtimeA.token, next.input); }
  await f.pool.query("UPDATE momo_workspace_console_probes SET issued_at=statement_timestamp()-interval '16 seconds',expires_at=statement_timestamp()-interval '1 second'");
  await f.probes.cleanup();
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM momo_workspace_console_probes")).rows[0].n, 0);
  await assert.rejects(f.issue(), { status: 429 });
  await f.pool.query("UPDATE momo_workspace_console_probe_issues SET issued_at=clock_timestamp()-interval '61 seconds'");
  await f.probes.cleanup();
  for (let i = 0; i < 4; i++) await f.issue();
  await assert.rejects(f.issue(), { status: 429 });
});
