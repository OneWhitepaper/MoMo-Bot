import { randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { consoleProbeInput, consoleProbePurpose, type ProbeInput, type ProbePurpose, type ProbeWork } from "../../../packages/platform-contracts/src/workspace-console-probe.ts";
import type { PlatformConfig } from "./config.ts";
import { readOidcSessionScope, type PlatformAccount } from "./oidc/session-access.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { activeBinding, databaseTime, hashWorkspaceSecret, resolveRuntimeBinding } from "./workspace-access.ts";
import { workspaceForConsole } from "./workspace-console-access.ts";
import { lockWorkspaceAuthority } from "./workspace-locks.ts";
import { invalidRuntimeCredential } from "./runtime-snapshots.ts";
import { verifyLiveConsoleGrant } from "./hosted-handoff.ts";

interface ProbeRow {
  ticket_hash: string; nonce: string; organization_id: string; workspace_id: string; binding_id: string; binding_version: number;
  actor_id: string; account_session_id: string; purpose: unknown; issued_at: Date; expires_at: Date; consumed_at: Date | null;
}
const absent = () => new PlatformError(404, "workspace_not_found", "工作区不存在或不可访问。");
const unavailable = () => new PlatformError(503, "runtime_usage_unavailable", "工作区当前无法提供此读取，请稍后重试。");
const limited = () => new PlatformError(429, "runtime_probe_limit", "读取请求过多，请稍后重试。");

export function createWorkspaceRuntimeProbes({ pool, config }: { pool: Pool; config: PlatformConfig }) {
  const within = <T>(fn: (db: PoolClient) => Promise<T>) => transaction(pool, async db => {
    await db.query("SET LOCAL lock_timeout = '1500ms'"); await db.query("SET LOCAL statement_timeout = '3000ms'");
    return fn(db);
  });
  async function authorize(db: PoolClient, account: Pick<PlatformAccount, "userId" | "sessionId">, workspaceId: string, purpose: ProbePurpose) {
    const session = await db.query('SELECT id FROM "session" WHERE id=$1 AND "userId"=$2 AND "expiresAt">clock_timestamp() FOR SHARE', [account.sessionId, account.userId]);
    if (!session.rowCount) throw absent();
    let oidc: PlatformAccount["oidc"];
    try { oidc = await readOidcSessionScope(db, config, account.sessionId, account.userId); }
    catch { throw absent(); }
    const workspace = await workspaceForConsole(db, account.userId, { id: workspaceId }, purpose.kind.startsWith("usage-") ? "manage" : "settings-read", oidc?.organizationId);
    const binding = await activeBinding(db, workspaceId);
    if (workspace.status !== "running" || !binding) throw unavailable();
    if ((purpose.kind === "slack-view" || purpose.kind === "slack-edit") && !await verifyLiveConsoleGrant(db,
      { workspaceId, bindingId: binding.id, userId: account.userId, accountSessionId: account.sessionId, grantDigest: purpose.grantDigest })) throw absent();
    return { workspace, binding };
  }
  const work = (row: ProbeRow): ProbeWork => ({ version: 1, bindingId: row.binding_id, workspaceId: row.workspace_id, actorId: row.actor_id,
    deadline: row.expires_at.getTime(), purpose: consoleProbePurpose.parse(row.purpose) });
  async function load(db: PoolClient, input: ProbeInput, requireConsumed: boolean): Promise<ProbeRow> {
    const found = (await db.query<ProbeRow>("SELECT * FROM momo_workspace_console_probes WHERE ticket_hash=$1 AND nonce=$2",
      [hashWorkspaceSecret(input.ticket), input.nonce])).rows[0];
    if (!found || await lockWorkspaceAuthority(db, found.workspace_id, [found.actor_id]) !== found.organization_id) throw absent();
    const row = (await db.query<ProbeRow>("SELECT * FROM momo_workspace_console_probes WHERE ticket_hash=$1 AND nonce=$2 AND expires_at>clock_timestamp() FOR UPDATE",
      [found.ticket_hash, input.nonce])).rows[0];
    if (!row || Boolean(row.consumed_at) !== requireConsumed) throw absent();
    const purpose = consoleProbePurpose.parse(row.purpose);
    let current: Awaited<ReturnType<typeof authorize>>;
    try { current = await authorize(db, { userId: row.actor_id, sessionId: row.account_session_id }, row.workspace_id, purpose); }
    catch { throw absent(); }
    if (current.binding.id !== row.binding_id || current.binding.authorization_version !== row.binding_version || current.workspace.organizationId !== row.organization_id) throw absent();
    return row;
  }
  return {
    async issue({ account, workspaceId, purpose: raw }: { account: PlatformAccount; workspaceId: string; purpose: ProbePurpose }): Promise<{ input: ProbeInput; origin: string; work: ProbeWork }> {
      const purpose = consoleProbePurpose.parse(raw);
      return within(async db => {
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 392814))", [`momo-console-probe:${account.userId}`]);
        if (!await lockWorkspaceAuthority(db, workspaceId, [account.userId])) throw absent();
        const { workspace, binding } = await authorize(db, account, workspaceId, purpose), now = await databaseTime(db);
        await db.query("DELETE FROM momo_workspace_console_probes WHERE binding_id=$1 AND expires_at<=$2", [binding.id, now]);
        const counts = (await db.query<{ actor: number; binding: number; outstanding: number }>(`SELECT
          (SELECT count(*)::int FROM momo_workspace_console_probe_issues WHERE actor_id=$1 AND issued_at>$3::timestamptz-interval '60 seconds') AS actor,
          (SELECT count(*)::int FROM momo_workspace_console_probe_issues WHERE binding_id=$2 AND issued_at>$3::timestamptz-interval '60 seconds') AS binding,
          (SELECT count(*)::int FROM momo_workspace_console_probes WHERE binding_id=$2 AND expires_at>$3 AND consumed_at IS NULL) AS outstanding`, [account.userId, binding.id, now])).rows[0]!;
        if (counts.actor >= 12 || counts.binding >= 60 || counts.outstanding >= 4) throw limited();
        const input: ProbeInput = { version: 1, ticket: randomBytes(32).toString("base64url"), nonce: randomBytes(32).toString("base64url") };
        const deadline = new Date(now.getTime() + 15_000);
        await db.query(`INSERT INTO momo_workspace_console_probes(ticket_hash,nonce,organization_id,workspace_id,binding_id,binding_version,actor_id,account_session_id,purpose,issued_at,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)`, [hashWorkspaceSecret(input.ticket), input.nonce, workspace.organizationId, workspaceId, binding.id,
          binding.authorization_version, account.userId, account.sessionId, JSON.stringify(purpose), now, deadline]);
        await db.query("INSERT INTO momo_workspace_console_probe_issues(id,binding_id,actor_id,issued_at) VALUES ($1,$2,$3,$4)", [randomUUID(), binding.id, account.userId, now]);
        return { input, origin: binding.origin, work: { version: 1, bindingId: binding.id, workspaceId, actorId: account.userId, deadline: deadline.getTime(), purpose } };
      });
    },
    async redeem(token: string, raw: ProbeInput): Promise<ProbeWork> {
      const input = consoleProbeInput.parse(raw);
      return within(async db => {
        const hint = await resolveRuntimeBinding(db, token);
        if (!hint || hint.status !== "running") throw invalidRuntimeCredential();
        const target = (await db.query<{ workspace_id: string; binding_id: string }>("SELECT workspace_id,binding_id FROM momo_workspace_console_probes WHERE ticket_hash=$1 AND nonce=$2",
          [hashWorkspaceSecret(input.ticket), input.nonce])).rows[0];
        if (!target || target.workspace_id !== hint.workspace_id || target.binding_id !== hint.id) throw absent();
        const row = await load(db, input, false), binding = await resolveRuntimeBinding(db, token);
        if (!binding || binding.id !== row.binding_id || binding.authorization_version !== row.binding_version || binding.status !== "running") throw invalidRuntimeCredential();
        const consumed = await db.query("UPDATE momo_workspace_console_probes SET consumed_at=clock_timestamp() WHERE ticket_hash=$1 AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING ticket_hash", [row.ticket_hash]);
        if (consumed.rowCount !== 1) throw absent();
        return work(row);
      });
    },
    async verify(raw: ProbeInput, account: PlatformAccount, workspaceId: string): Promise<ProbeWork> {
      const input = consoleProbeInput.parse(raw);
      return within(async db => {
        const row = await load(db, input, true);
        if (row.actor_id !== account.userId || row.account_session_id !== account.sessionId || row.workspace_id !== workspaceId) throw absent();
        return work(row);
      });
    },
    async completeSlack<T>(raw: ProbeInput, account: PlatformAccount, workspaceId: string, respond: (db: PoolClient, work: ProbeWork) => Promise<T>): Promise<T> {
      const input = consoleProbeInput.parse(raw);
      return within(async db => {
        const row = await load(db, input, true);
        const verified = work(row);
        if (row.actor_id !== account.userId || row.account_session_id !== account.sessionId || row.workspace_id !== workspaceId ||
            verified.purpose.kind !== "slack-view" && verified.purpose.kind !== "slack-edit") throw absent();
        await db.query("DELETE FROM momo_workspace_console_probes WHERE ticket_hash=$1", [row.ticket_hash]);
        return respond(db, verified);
      });
    },
    async discardSlack(input: ProbeInput, account: PlatformAccount): Promise<void> {
      await within(async db => {
        await db.query(`DELETE FROM momo_workspace_console_probes WHERE ticket_hash=$1 AND nonce=$2 AND actor_id=$3 AND account_session_id=$4
          AND purpose->>'kind' IN ('slack-view','slack-edit')`, [hashWorkspaceSecret(input.ticket), input.nonce, account.userId, account.sessionId]);
      });
    },
    async cleanup(): Promise<void> {
      await within(async db => {
        await db.query("DELETE FROM momo_workspace_console_probes WHERE ticket_hash IN (SELECT ticket_hash FROM momo_workspace_console_probes WHERE expires_at<=clock_timestamp() ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)");
        await db.query("DELETE FROM momo_workspace_console_probe_issues WHERE id IN (SELECT id FROM momo_workspace_console_probe_issues WHERE issued_at<=clock_timestamp()-interval '60 seconds' ORDER BY issued_at LIMIT 1000 FOR UPDATE SKIP LOCKED)");
      });
    },
  };
}
