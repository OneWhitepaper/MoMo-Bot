import { randomUUID } from "node:crypto";
import type { RechargeOperation } from "@momo/platform-contracts";
import type { Pool, PoolClient } from "pg";
import { recordAudit } from "./authorization.ts";
import { accountFor, lockAccountPermission } from "./billing-accounts.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { RechargeGatewayError, type RechargeGateway } from "./recharge-gateway.ts";
import { rechargeReadId } from "./recharge-read-gateway.ts";

interface Command {
  operation_id: string; account_id: string; creator_user_id: string; expected_wallet_id: string; quote_id: string;
  state: "queued" | "checking" | "mapped" | "rejected" | "cancelled";
  receipt_id: string | null; result_code: string | null; attempt_count: number; lease_token: string | null;
}
const missing = () => new PlatformError(404, "operation_not_found", "充值创建请求不存在或不可访问。");
const conflict = () => new PlatformError(409, "operation_conflict", "此请求标识已用于其他充值，请保留原请求参数。");
const unavailable = () => new PlatformError(409, "billing_account_not_ready", "账务账号尚未就绪。");
const terminalCodes = new Set(["invalid_request", "operation_conflict", "quote_expired", "open_order_exists"]);
const projection = (row: Command): RechargeOperation => ({ operationId: row.operation_id, status: row.state === "queued" || row.state === "checking" ? "pending" : row.state,
  receiptId: row.receipt_id, errorCode: row.result_code });
function ids(...values: string[]) { if (values.some(value => !rechargeReadId.safeParse(value).success)) throw new PlatformError(400, "invalid_request", "充值请求标识无效。"); }

export function createRechargeOperations(pool: Pool, gateway: RechargeGateway) {
  async function activePermission(db: PoolClient, userId: string, accountId: string) {
    if (!(await db.query('SELECT id FROM "user" WHERE id=$1 AND "emailVerified" FOR SHARE', [userId])).rowCount) throw new PlatformError(403, "permission_denied", "账号授权已失效。");
    const account = await lockAccountPermission(db, userId, accountId);
    if (!account.wallet_id || account.activating) throw unavailable();
    return account;
  }
  async function submit(userId: string, accountId: string, operationId: string, quoteId: string): Promise<RechargeOperation> {
    ids(accountId, operationId, quoteId);
    return transaction(pool, async db => {
      const account = await activePermission(db, userId, accountId);
      const inserted = await db.query(`INSERT INTO momo_model_recharge_commands(operation_id,account_id,creator_user_id,expected_wallet_id,quote_id,state)
        VALUES($1,$2,$3,$4,$5,'queued') ON CONFLICT(operation_id) DO NOTHING RETURNING operation_id`, [operationId, accountId, userId, account.wallet_id, quoteId]);
      const row = (await db.query<Command>("SELECT * FROM momo_model_recharge_commands WHERE operation_id=$1 FOR UPDATE", [operationId])).rows[0];
      if (!row || row.account_id !== accountId || row.creator_user_id !== userId || row.quote_id !== quoteId || row.expected_wallet_id !== account.wallet_id) throw conflict();
      if (inserted.rowCount) await recordAudit(db, account.organization_id, userId, "recharge.requested", operationId);
      return projection(row);
    });
  }
  async function lookup(userId: string, accountId: string, operationId: string): Promise<RechargeOperation> {
    ids(accountId, operationId);
    const account = await accountFor(pool, userId, accountId, true);
    const row = (await pool.query<Command>("SELECT * FROM momo_model_recharge_commands WHERE operation_id=$1 AND account_id=$2 AND creator_user_id=$3", [operationId, accountId, userId])).rows[0];
    if (!row) throw missing();
    if (!account.wallet_id || account.activating || account.wallet_id !== row.expected_wallet_id) throw unavailable();
    return projection(row);
  }
  async function claim(): Promise<Command | null> {
    const { rows: [row] } = await pool.query<Command>(`UPDATE momo_model_recharge_commands SET lease_token=$1,lease_until=clock_timestamp()+interval '20 seconds',attempt_count=attempt_count+1
      WHERE operation_id=(SELECT operation_id FROM momo_model_recharge_commands WHERE state IN ('queued','checking')
        AND next_attempt_at<=clock_timestamp() AND (lease_until IS NULL OR lease_until<=clock_timestamp()) ORDER BY next_attempt_at,operation_id FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING *`, [randomUUID()]);
    return row ?? null;
  }
  async function reschedule(row: Command) {
    const delay = Math.min(300, 2 ** Math.min(8, row.attempt_count));
    await pool.query(`UPDATE momo_model_recharge_commands SET lease_token=NULL,lease_until=NULL,next_attempt_at=clock_timestamp()+($3::int*interval '1 second')
      WHERE operation_id=$1 AND lease_token=$2 AND state IN ('queued','checking')`, [row.operation_id, row.lease_token, delay]);
  }
  async function finish(row: Command, state: "mapped" | "rejected" | "cancelled", receiptId: string | null, code: string | null) {
    await pool.query(`UPDATE momo_model_recharge_commands SET state=$3,receipt_id=$4,result_code=$5,lease_token=NULL,lease_until=NULL
      WHERE operation_id=$1 AND lease_token=$2 AND state IN ('queued','checking')`, [row.operation_id, row.lease_token, state, receiptId, code]);
  }
  async function admitDispatch(job: Command): Promise<boolean> {
    return transaction(pool, async db => {
      await db.query("SET LOCAL lock_timeout='3s'");
      let permitted = false;
      try { permitted = (await activePermission(db, job.creator_user_id, job.account_id)).wallet_id === job.expected_wallet_id; }
      catch (error) { if (!(error instanceof PlatformError)) throw error; }
      const { rows: [row] } = await db.query<Command>(`SELECT * FROM momo_model_recharge_commands WHERE operation_id=$1 AND lease_token=$2
        AND lease_until>clock_timestamp() AND state IN ('queued','checking') FOR UPDATE`, [job.operation_id, job.lease_token]);
      if (!row) return false;
      if (!permitted) {
        if (row.state === "queued") await db.query(`UPDATE momo_model_recharge_commands SET state='cancelled',result_code='authority_lost',lease_token=NULL,lease_until=NULL WHERE operation_id=$1`, [row.operation_id]);
        else await db.query(`UPDATE momo_model_recharge_commands SET lease_token=NULL,lease_until=NULL,next_attempt_at=clock_timestamp()+interval '30 seconds' WHERE operation_id=$1`, [row.operation_id]);
        return false;
      }
      await db.query(`UPDATE momo_model_recharge_commands SET state='checking',lease_until=clock_timestamp()+interval '20 seconds' WHERE operation_id=$1`, [row.operation_id]);
      return true;
    });
  }
  async function runOnce(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const job = await claim(); if (!job) return false;
    const binding = { accountId: job.account_id, walletId: job.expected_wallet_id };
    try {
      const previous = await gateway.operation(binding, job.operation_id, signal);
      if (previous) { await finish(job, "mapped", previous.receiptId, null); return true; }
      if (signal?.aborted || !await admitDispatch(job)) { if (signal?.aborted) await reschedule(job); return true; }
      try {
        const created = await gateway.create(binding, { operationId: job.operation_id, quoteId: job.quote_id }, signal);
        await finish(job, "mapped", created.receiptId, null);
      } catch (error) {
        if (error instanceof RechargeGatewayError && terminalCodes.has(error.code)) await finish(job, "rejected", null, error.code);
        else await reschedule(job);
      }
    } catch { await reschedule(job); }
    return true;
  }
  function start() {
    const controller = new AbortController(); let running = false;
    const tick = async () => {
      if (running || controller.signal.aborted) return;
      running = true;
      try { for (let count = 0; count < 10 && !controller.signal.aborted && await runOnce(controller.signal); count++) continue; }
      catch { process.stderr.write("Recharge command recovery deferred.\n"); }
      finally { running = false; }
    };
    const timer = setInterval(() => { void tick(); }, 1000); timer.unref(); void tick();
    return () => { controller.abort(); clearInterval(timer); };
  }
  return { submit, lookup, runOnce, start };
}
