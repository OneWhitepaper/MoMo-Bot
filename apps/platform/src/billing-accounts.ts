import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { BillingAccountState, BillingAccountStatus, BillingAccountSummary, BillingKey, BillingKeyPage, BillingModelPage, BillingUsagePage } from "@momo/platform-contracts";
import type { DatabaseClient } from "./authorization.ts";
import { lockOrganization } from "./authorization.ts";
import { PlatformError } from "./errors.ts";
import { NewApiGatewayError } from "./new-api-gateway.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";

export interface AccountRow {
  id: string;
  organization_id: string | null;
  name: string | null;
  can_manage: boolean;
  wallet_id: string | null;
  activating: boolean;
}

const accountSelect = `SELECT a.id, a.organization_id, o.name, b.wallet_id,
    (a.owner_user_id IS NOT NULL OR m.role IN ('owner', 'admin')) AS can_manage,
    EXISTS (SELECT 1 FROM momo_gateway_operations g WHERE g.account_id = a.id AND g.kind = 'activate' AND g.status = 'pending') AS activating
  FROM momo_billing_accounts a
  LEFT JOIN momo_organizations o ON o.id = a.organization_id
  LEFT JOIN momo_memberships m ON m.organization_id = a.organization_id AND m.user_id = $1
  LEFT JOIN momo_gateway_bindings b ON b.account_id = a.id
  WHERE (a.owner_user_id = $1 OR m.user_id = $1)`;

function summary(row: AccountRow): BillingAccountSummary {
  return { id: row.id, kind: row.organization_id ? "organization" : "personal", organizationId: row.organization_id,
    name: row.name ?? "个人钱包", canManage: row.can_manage };
}

export function accountMissing(): never {
  throw new PlatformError(404, "billing_account_not_found", "账务账号不存在或你没有访问权限。");
}

export async function accountFor(db: DatabaseClient, userId: string, accountId: string, manage = false): Promise<AccountRow> {
  const account = (await db.query<AccountRow>(`${accountSelect} AND a.id = $2`, [userId, accountId])).rows[0];
  if (!account) accountMissing();
  if (manage && !account.can_manage) throw new PlatformError(403, "permission_denied", "此操作需要账务账号管理权限。");
  return account;
}

export async function lockAccountPermission(db: Parameters<typeof lockOrganization>[0], userId: string, accountId: string): Promise<AccountRow> {
  const account = await accountFor(db, userId, accountId, true);
  if (account.organization_id) await lockOrganization(db, account.organization_id);
  return accountFor(db, userId, accountId, true);
}

export async function listBillingAccounts(pool: Pool, userId: string): Promise<BillingAccountSummary[]> {
  await pool.query("INSERT INTO momo_billing_accounts(id, owner_user_id) VALUES ($1, $2) ON CONFLICT (owner_user_id) DO NOTHING", [randomUUID(), userId]);
  const result = await pool.query<AccountRow>(`${accountSelect} ORDER BY a.organization_id IS NOT NULL, lower(o.name), a.id`, [userId]);
  return result.rows.map(summary);
}

export async function organizationAccount(pool: Pool, userId: string, organizationId: string): Promise<AccountRow | undefined> {
  return (await pool.query<AccountRow>(`${accountSelect} AND a.organization_id = $2`, [userId, organizationId])).rows[0];
}

export type BillingPageOptions = { limit: number; cursor?: string };

function bindingStatus(account: AccountRow, gateway?: NewApiGateway): BillingAccountStatus {
  if (account.activating) return "activating";
  if (!account.wallet_id) return gateway ? "inactive" : "unavailable";
  return gateway ? "ready" : "unavailable";
}

function emptyPage(status: BillingAccountStatus) {
  return { status, items: [], nextCursor: null };
}

function upstreamReadingError(error: unknown): void {
  if (!(error instanceof NewApiGatewayError)) throw error;
  if (error.code === "invalid_request") throw new PlatformError(400, "invalid_cursor", "分页参数无效。");
}

export async function billingAccountState(account: AccountRow, gateway?: NewApiGateway): Promise<BillingAccountState> {
  const accountSummary = summary(account);
  const status = bindingStatus(account, gateway);
  if (!gateway || status !== "ready") return { account: accountSummary, status, quota: null };
  try {
    const wallet = await gateway.readAccount(account.id);
    if (wallet.walletId !== account.wallet_id) return { account: accountSummary, status: "unavailable", quota: null };
    return { account: accountSummary, status: "ready", quota: { remaining: wallet.quota, remainingSource: wallet.quotaSource, used: wallet.usedQuota, usedSource: wallet.usedQuotaSource, quotaPerUnit: wallet.quotaPerUnit } };
  } catch (error) {
    upstreamReadingError(error);
    return { account: accountSummary, status: "unavailable", quota: null };
  }
}

export async function billingModels(account: AccountRow, page: BillingPageOptions, gateway?: NewApiGateway): Promise<BillingModelPage> {
  const { status } = await billingAccountState(account, gateway);
  if (!gateway || status !== "ready") return emptyPage(status);
  try {
    const result = await gateway.listModels(account.id, page);
    return { status: "ready", nextCursor: result.nextCursor, items: result.items.map(item => ({ id: item.id, name: item.id })) };
  } catch (error) {
    upstreamReadingError(error);
    return emptyPage("unavailable");
  }
}

export async function billingUsage(account: AccountRow, page: BillingPageOptions, gateway?: NewApiGateway): Promise<BillingUsagePage> {
  const view = await billingAccountState(account, gateway);
  const origin = { source: "gateway_settled" as const, quotaPerUnit: view.quota?.quotaPerUnit ?? null };
  if (!gateway || view.status !== "ready") return { ...origin, ...emptyPage(view.status) };
  try {
    const result = await gateway.listUsage(account.id, page);
    return { ...origin, status: "ready", nextCursor: result.nextCursor, items: result.items.map(record => ({
      id: record.id, model: record.model, createdAt: isoTime(record.createdAt), quota: record.quota, inputTokens: record.promptTokens,
      outputTokens: record.completionTokens, requestId: record.requestId,
    })) };
  } catch (error) {
    upstreamReadingError(error);
    return { ...origin, quotaPerUnit: null, ...emptyPage("unavailable"),
      ...(error instanceof NewApiGatewayError && error.code === "usage_unavailable" ? { unavailableReason: "consume_logging_disabled" } : {}),
    };
  }
}

export function isoTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

interface KeyBindingRow {
  key_id: string;
  gateway_key_id: string;
  revocation_requested_at: Date | null;
  revoked_at: Date | null;
}

export async function billingKeys(pool: Pool, account: AccountRow, page: BillingPageOptions, gateway?: NewApiGateway): Promise<BillingKeyPage> {
  const { status } = await billingAccountState(account, gateway);
  if (!gateway || status !== "ready") return emptyPage(status);
  const paging = { ...page };
  if (page.cursor) {
    const cursor = await pool.query<{ gateway_key_id: string }>(`SELECT gateway_key_id FROM momo_gateway_operations
      WHERE account_id = $1 AND key_id::text = $2 AND gateway_key_id IS NOT NULL`, [account.id, page.cursor]);
    if (!cursor.rows[0]) throw new PlatformError(400, "invalid_cursor", "分页参数无效。");
    paging.cursor = cursor.rows[0].gateway_key_id;
  }
  try {
    const result = await gateway.listKeys(account.id, paging);
    const bindings = await pool.query<KeyBindingRow>(`SELECT key_id, gateway_key_id, revocation_requested_at, revoked_at FROM momo_gateway_operations
      WHERE account_id = $1 AND gateway_key_id = ANY($2::text[])`, [account.id, result.items.map(key => key.keyId)]);
    const byGatewayId = new Map(bindings.rows.map(binding => [binding.gateway_key_id, binding]));
    const items = result.items.flatMap<BillingKey>(key => {
      const binding = byGatewayId.get(key.keyId);
      if (!binding) return [];
      const status = binding.revoked_at || key.status === "revoked" ? "revoked" : binding.revocation_requested_at ? "revocation_pending" : key.status;
      return [{ id: binding.key_id, name: key.name, models: key.models, createdAt: isoTime(key.createdAt), expiresAt: isoTime(key.expiresAt),
        remainingQuota: key.remainingQuota, quotaSource: key.quotaSource, usedQuota: key.usedQuota, usedQuotaSource: key.usedQuotaSource, status }];
    });
    if (result.nextCursor && !items.length) return emptyPage("unavailable");
    return { status: "ready", items, nextCursor: result.nextCursor ? (items.at(-1)?.id ?? null) : null };
  } catch (error) {
    upstreamReadingError(error);
    return emptyPage("unavailable");
  }
}

function csvText(value: string): string {
  const startsFormula = /^[\p{White_Space}\p{Cc}\uFEFF]*[=+\-@＝＋－＠]|^[\t\r\n]/u.test(value);
  return `"${(startsFormula ? `'${value}` : value).replaceAll('"', '""')}"`;
}

export function usageCsv(page: BillingUsagePage): Response {
  if (page.unavailableReason === "consume_logging_disabled") throw new PlatformError(503, "consume_logging_disabled", "网关已关闭用量记录，无法导出。");
  if (page.status !== "ready") throw new PlatformError(503, "gateway_unavailable", "暂时无法导出此账务账号的用量。");
  const header = "source,id,model,created_at,quota,quota_per_unit,input_tokens,output_tokens,request_id";
  const lines = page.items.map(record => [page.source, csvText(record.id), csvText(record.model), record.createdAt, record.quota,
    page.quotaPerUnit, record.inputTokens, record.outputTokens, csvText(record.requestId)].join(","));
  return new Response(`${[header, ...lines].join("\r\n")}\r\n`, { headers: {
    "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="momo-model-usage.csv"',
    ...(page.nextCursor ? { "x-momo-next-cursor": page.nextCursor } : {}),
  } });
}
