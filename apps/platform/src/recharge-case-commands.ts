import { createHash, randomUUID } from "node:crypto";
import type { RechargeCase, RechargeCaseCommand } from "@momo/platform-contracts";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { recordAudit } from "./authorization.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { rechargeCaseActionInput, rechargeOpenCaseInput } from "./recharge-case-schema.ts";
import { RechargeCaseGatewayError, type RechargeCaseGateway } from "./recharge-cases-gateway.ts";
import { rechargeOperatorBinding, requireRechargeOperator, requireRechargeReviewers } from "./recharge-authorization.ts";
import { rechargeReadId } from "./recharge-read-gateway.ts";

interface CommandRow {
  operation_id: string; actor_id: string; account_id: string; expected_wallet_id: string; receipt_id: string; case_id: string | null;
  action: string; request_digest: string; state: RechargeCaseCommand["status"]; result_json: string | null; result_code: string | null;
  lease_token: string | null; lease_active: boolean;
}
const conflict = () => new PlatformError(409, "operation_conflict", "此请求标识已用于其他运营操作，请保留原参数重试。");
const invalid = () => new PlatformError(400, "invalid_request", "请检查充值运营请求字段。");
const unavailable = () => new PlatformError(503, "recharge_unavailable", "充值运营结果暂时无法确认，请保留原请求标识查询。");
const stateConflict = () => new PlatformError(409, "state_conflict", "工单已发生变化，请刷新后核对。");
const projection = (row: CommandRow): RechargeCaseCommand => ({ operationId: row.operation_id, status: row.state,
  result: row.result_json ? JSON.parse(row.result_json) as RechargeCaseCommand["result"] : null, errorCode: row.result_code });
const checked = <T>(schema: z.ZodType<T>, value: unknown): T => { const parsed = schema.safeParse(value); if (!parsed.success) throw invalid(); return parsed.data; };

export function createRechargeCaseCommands(pool: Pool, gateway: RechargeCaseGateway) {
  async function run(actorId: string, accountId: string, receiptId: string, caseId: string | null, input: unknown, signal?: AbortSignal, currentSession?: (db: PoolClient) => Promise<void>): Promise<RechargeCaseCommand> {
    checked(rechargeReadId, accountId); checked(rechargeReadId, receiptId); if (caseId !== null) checked(rechargeReadId, caseId);
    const parsed = caseId === null ? checked(rechargeOpenCaseInput, input) : checked(rechargeCaseActionInput, input);
    const action = "action" in parsed ? parsed.action : undefined;
    const actionName = action?.type ?? "open_case";
    const digest = createHash("sha256").update(JSON.stringify({ actorId, accountId, receiptId, caseId, input: parsed })).digest("hex");
    const operationId = parsed.operationId;
    function matches(row: CommandRow, walletId: string) {
      if (row.actor_id !== actorId || row.account_id !== accountId || row.receipt_id !== receiptId || row.case_id !== caseId || row.request_digest !== digest || row.expected_wallet_id !== walletId) throw conflict();
      return row;
    }
    async function stored(db: PoolClient) {
      return (await db.query<CommandRow>(`SELECT *,lease_until>clock_timestamp() AS lease_active FROM momo_recharge_case_commands WHERE operation_id=$1 FOR UPDATE`, [operationId])).rows[0];
    }
    const initial = await transaction(pool, async db => {
      await db.query("SET LOCAL lock_timeout='3s'");
      await currentSession?.(db);
      await requireRechargeOperator(db, actorId);
      const binding = await rechargeOperatorBinding(db, accountId);
      const row = await stored(db);
      if (row) matches(row, binding.wallet_id);
      return { binding, row };
    });
    if (initial.row && (initial.row.state !== "pending" || initial.row.lease_active)) return projection(initial.row);
    if (signal?.aborted) throw unavailable();
    const binding = { accountId, walletId: initial.binding.wallet_id };
    let reviewerOf: string | undefined;
    if (caseId && action) {
      const current = (await gateway.cases(binding, receiptId, signal)).items.find(item => item.caseId === caseId);
      if (!current) throw new PlatformError(404, "case_not_found", "充值工单不存在。");
      if (action.type === "approve_evidence") reviewerOf = current.evidence?.submittedBy;
      if (action.type === "approve_write_off") reviewerOf = current.writeOff?.proposedBy;
      if ((action.type === "approve_evidence" || action.type === "approve_write_off") && !reviewerOf) throw stateConflict();
    }
    const leaseToken = randomUUID();
    const admission = await transaction(pool, async db => {
      await db.query("SET LOCAL lock_timeout='3s'");
      await currentSession?.(db);
      await requireRechargeReviewers(db, actorId, reviewerOf);
      const current = await rechargeOperatorBinding(db, accountId);
      if (current.wallet_id !== binding.walletId || signal?.aborted) throw unavailable();
      const inserted = await db.query(`INSERT INTO momo_recharge_case_commands(operation_id,actor_id,account_id,expected_wallet_id,receipt_id,case_id,action,request_digest)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(operation_id) DO NOTHING RETURNING operation_id`,
      [operationId, actorId, accountId, binding.walletId, receiptId, caseId, actionName, digest]);
      const row = await stored(db); if (!row) throw unavailable(); matches(row, binding.walletId);
      if (row.state !== "pending" || row.lease_active) return { dispatch: false, result: projection(row) };
      await db.query("UPDATE momo_recharge_case_commands SET lease_token=$2,lease_until=clock_timestamp()+interval '20 seconds' WHERE operation_id=$1", [operationId, leaseToken]);
      if (inserted.rowCount) await recordAudit(db, current.organization_id, actorId, "recharge.case.requested", operationId);
      return { dispatch: true, result: projection(row) };
    });
    if (!admission.dispatch) return admission.result;
    async function complete(result: RechargeCase | null, code: string | null) {
      const summary = result ? JSON.stringify({ caseId: result.caseId, receiptId: result.receiptId, revision: result.revision, updatedAt: result.updatedAt }) : null;
      await transaction(pool, async db => {
        const changed = await db.query(`UPDATE momo_recharge_case_commands SET state=$3,result_json=$4,result_code=$5,completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL
          WHERE operation_id=$1 AND lease_token=$2 AND state='pending' RETURNING operation_id`, [operationId, leaseToken, result ? "applied" : "rejected", summary, code]);
        if (changed.rowCount) await recordAudit(db, initial.binding.organization_id, actorId, result ? "recharge.case.applied" : "recharge.case.rejected", operationId);
      });
    }
    try {
      const result = caseId && "action" in parsed
        ? await gateway.actOnCase(binding, receiptId, caseId, { ...parsed, operatorId: actorId }, signal)
        : await gateway.openCase(binding, receiptId, { ...checked(rechargeOpenCaseInput, parsed), operatorId: actorId }, signal);
      await complete(result, null);
    } catch (error) {
      if (error instanceof RechargeCaseGatewayError && ["invalid_request", "not_found", "operation_conflict", "state_conflict"].includes(error.code)) await complete(null, error.code);
      else await pool.query("UPDATE momo_recharge_case_commands SET lease_token=NULL,lease_until=NULL WHERE operation_id=$1 AND lease_token=$2 AND state='pending'", [operationId, leaseToken]);
    }
    return transaction(pool, async db => {
      await currentSession?.(db);
      await requireRechargeOperator(db, actorId);
      const current = await rechargeOperatorBinding(db, accountId);
      const row = await stored(db); if (!row) throw unavailable(); matches(row, current.wallet_id);
      if (signal?.aborted) throw unavailable();
      return projection(row);
    });
  }
  return { run };
}
