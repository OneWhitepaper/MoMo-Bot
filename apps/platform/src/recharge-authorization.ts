import type { DatabaseClient } from "./authorization.ts";
import type { PoolClient } from "pg";
import { requirePlatformOperator } from "./fleet-authorization.ts";
import { PlatformError } from "./errors.ts";

export async function requireRechargeOperator(db: DatabaseClient, userId: string) {
  await requirePlatformOperator(db, userId);
  if ((await db.query("SELECT user_id FROM momo_recharge_operators WHERE user_id=$1 AND revoked_at IS NULL FOR SHARE", [userId])).rowCount !== 1) {
    throw new PlatformError(403, "recharge_operator_required", "此操作需要独立的充值运营授权。");
  }
}

export async function requireRechargeReviewers(db: PoolClient, actorId: string, reviewerOf?: string) {
  if (reviewerOf === actorId) throw new PlatformError(409, "independent_review_required", "此操作需要另一名获得充值运营授权的人员复核。");
  for (const userId of [...new Set([actorId, ...(reviewerOf ? [reviewerOf] : [])])].sort()) await requireRechargeOperator(db, userId);
}

export async function rechargeOperatorBinding(db: DatabaseClient, accountId: string) {
  const result = await db.query<{ account_id: string; wallet_id: string; organization_id: string | null }>(`SELECT a.id AS account_id,b.wallet_id,a.organization_id
    FROM momo_billing_accounts a JOIN momo_gateway_bindings b ON b.account_id=a.id WHERE a.id=$1
    AND NOT EXISTS (SELECT 1 FROM momo_gateway_operations g WHERE g.account_id=a.id AND g.kind='activate' AND g.status='pending') FOR SHARE OF a,b`, [accountId]);
  if (!result.rows[0]) throw new PlatformError(404, "billing_account_not_found", "账务账号不存在或尚未绑定。");
  return result.rows[0];
}
