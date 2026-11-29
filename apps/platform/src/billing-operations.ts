import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { BillingKeyDelivery, BillingKeyRevocation, BillingOperation } from "@momo/platform-contracts";
import { z } from "zod";
import { recordAudit } from "./authorization.ts";
import { synchronizeRuntimeGeneration } from "./runtime-generation.ts";
import { lockOrganizations, lockWorkspaces } from "./workspace-locks.ts";
import { accountFor, isoTime, lockAccountPermission } from "./billing-accounts.ts";
import type { AccountRow } from "./billing-accounts.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { NewApiGatewayError } from "./new-api-gateway.ts";
import type { GatewayOperation, NewApiGateway, NewApiGatewayErrorCode } from "./new-api-gateway.ts";

const controls = /\p{Cc}/u;
const modelName = z.string().min(1).refine(value => Buffer.byteLength(value) <= 255 && value.trim() === value && !controls.test(value) && !/[,*]/.test(value));
export const billingKeyInput = z.strictObject({
  operationId: z.uuid(),
  name: z.string().trim().min(1).refine(value => Buffer.byteLength(value) <= 50 && !controls.test(value)),
  models: z.array(modelName).min(1).max(50).refine(values => new Set(values).size === values.length),
  expiresAt: z.iso.datetime({ offset: true }),
  quota: z.string().regex(/^[1-9]\d{0,9}$/).refine(value => Number(value) <= 2147483647),
  replacesKeyId: z.uuid().optional(),
});

type KeyInput = z.output<typeof billingKeyInput>;
interface DesiredKey { name: string; models: string[]; expiresAt: number; quota: string; replacesKeyId: string | null }
interface OperationRow {
  id: string;
  gateway_operation_id: string;
  account_id: string;
  creator_user_id: string;
  kind: BillingOperation["kind"];
  status: BillingOperation["status"];
  desired: DesiredKey | null;
  key_id: string | null;
  gateway_key_id: string | null;
  error_code: string | null;
  attempted_at: Date | null;
  created_at: Date;
  acknowledged_at: Date | null;
  delivery_unavailable_at: Date | null;
  revocation_requested_at: Date | null;
  revoked_at: Date | null;
}

function view(row: OperationRow, currentDelivery?: GatewayOperation["deliveryStatus"]): BillingOperation {
  let deliveryStatus: BillingOperation["deliveryStatus"] = null;
  if (row.kind === "create_key") {
    if (row.revoked_at) deliveryStatus = "revoked";
    else if (row.revocation_requested_at && row.status !== "failed") deliveryStatus = "revocation_pending";
    else if (row.acknowledged_at || currentDelivery === "acknowledged") deliveryStatus = "acknowledged";
    else if (row.delivery_unavailable_at || currentDelivery === "unavailable") deliveryStatus = "unavailable";
    else if (row.status === "succeeded" && currentDelivery === "pending") deliveryStatus = "available";
  }
  return { id: row.id, kind: row.kind, status: row.status, keyId: row.status === "succeeded" ? row.key_id : null,
    errorCode: row.error_code, createdAt: row.created_at.toISOString(), deliveryStatus };
}

function operationMissing(): never {
  throw new PlatformError(404, "operation_not_found", "此操作不存在或你没有访问权限。");
}

function unavailable(): never {
  throw new PlatformError(503, "gateway_unavailable", "模型服务暂不可用，请稍后重试。");
}

const terminalReasons = new Set<NewApiGatewayErrorCode>(["invalid_request", "operation_conflict", "replacement_not_ready", "key_limit_reached", "delivery_unavailable", "body_too_large", "unsupported_media_type", "invalid_model"]);

async function findOperation(db: Pool | PoolClient, id: string): Promise<OperationRow | undefined> {
  return (await db.query<OperationRow>("SELECT * FROM momo_gateway_operations WHERE id = $1", [id])).rows[0];
}

async function visibleOperation(db: Pool | PoolClient, userId: string, accountId: string, operationId: string, keyOnly = false): Promise<OperationRow> {
  const operation = await findOperation(db, operationId);
  if (!operation || operation.account_id !== accountId || (operation.kind === "create_key" && operation.creator_user_id !== userId) || (keyOnly && operation.kind !== "create_key")) operationMissing();
  return operation;
}

function operationMatches(result: GatewayOperation, row: OperationRow): boolean {
  return result.externalAccountId === row.account_id && result.operationId === row.gateway_operation_id &&
    result.kind === (row.kind === "activate" ? "account_create" : "key_create") && (!row.gateway_key_id || row.gateway_key_id === result.resourceId);
}

async function replacement(db: Pool | PoolClient, accountId: string, keyId: string): Promise<string> {
  const result = await db.query<{ gateway_key_id: string }>(`SELECT gateway_key_id FROM momo_gateway_operations
    WHERE account_id = $1 AND key_id = $2 AND gateway_key_id IS NOT NULL`, [accountId, keyId]);
  if (!result.rows[0]) throw new PlatformError(404, "key_not_found", "此密钥不存在或你没有访问权限。");
  return result.rows[0].gateway_key_id;
}

function needsDeliveryStatus(row: OperationRow): boolean {
  return row.kind === "create_key" && row.status === "succeeded" && !row.acknowledged_at && !row.revocation_requested_at;
}

export function createBillingOperations(pool: Pool, gateway?: NewApiGateway) {
  let activeOperations = 0;
  let activeDeliveryReads = 0;

  async function readDeliveryStatus(row: OperationRow, signal = AbortSignal.timeout(1500)): Promise<GatewayOperation["deliveryStatus"]> {
    if (!gateway || signal.aborted || !needsDeliveryStatus(row) || activeDeliveryReads >= 8) return undefined;
    activeDeliveryReads++;
    try {
      const remote = await gateway.readOperation(row.gateway_operation_id, signal);
      if (signal.aborted || !remote || !operationMatches(remote, row)) return undefined;
      if (remote.deliveryStatus === "acknowledged") {
        await pool.query("UPDATE momo_gateway_operations SET acknowledged_at = COALESCE(acknowledged_at, now()) WHERE id = $1", [row.id]);
      } else if (remote.deliveryStatus === "unavailable" && !row.delivery_unavailable_at) {
        await pool.query("UPDATE momo_gateway_operations SET delivery_unavailable_at = COALESCE(delivery_unavailable_at, now()) WHERE id = $1", [row.id]);
      }
      return remote.deliveryStatus;
    } catch (error) {
      if (!(error instanceof NewApiGatewayError)) throw error;
      return undefined;
    } finally { activeDeliveryReads--; }
  }

  function configured(): NewApiGateway {
    return gateway ?? unavailable();
  }

  async function withOperation<T>(id: string, action: (db: PoolClient) => Promise<T>): Promise<T | undefined> {
    if (activeOperations >= 4) return undefined;
    activeOperations++;
    let db: PoolClient | undefined;
    let locked = false;
    let broken = false;
    const disconnected = () => { broken = true; };
    try {
      db = await pool.connect();
      db.on("error", disconnected);
      const acquired = await db.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 12658573)) AS acquired", [id]);
      locked = acquired.rows[0].acquired;
      if (locked) return await action(db);
    } finally {
      if (db && locked && !broken) {
        try { await db.query("SELECT pg_advisory_unlock(hashtextextended($1, 12658573))", [id]); }
        catch { broken = true; }
      }
      db?.release(broken);
      db?.off("error", disconnected);
      activeOperations--;
    }
  }

  async function confirmed(db: PoolClient, row: OperationRow, resourceId: string, remoteDeliveryStatus?: GatewayOperation["deliveryStatus"]): Promise<void> {
    if (row.kind === "activate") {
      await db.query("BEGIN");
      try {
        const { rows: [account] } = await db.query<{ organization_id: string | null }>("SELECT organization_id FROM momo_billing_accounts WHERE id = $1", [row.account_id]);
        let workspaces: string[] = [];
        if (account?.organization_id) {
          await lockOrganizations(db, [account.organization_id]);
          workspaces = await lockWorkspaces(db, account.organization_id);
        }
        const saved = await db.query("INSERT INTO momo_gateway_bindings (account_id, wallet_id) VALUES ($1, $2) ON CONFLICT (account_id) DO NOTHING", [row.account_id, resourceId]);
        const binding = await db.query<{ wallet_id: string }>("SELECT wallet_id FROM momo_gateway_bindings WHERE account_id = $1", [row.account_id]);
        if (binding.rows[0]?.wallet_id !== resourceId) throw new NewApiGatewayError("unavailable");
        if (saved.rowCount) for (const workspaceId of workspaces) await synchronizeRuntimeGeneration(db, workspaceId);
        await db.query("UPDATE momo_gateway_operations SET status = 'succeeded' WHERE id = $1", [row.id]);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw error;
      }
    } else {
      await db.query(`UPDATE momo_gateway_operations SET status = 'succeeded', gateway_key_id = $2,
        acknowledged_at = CASE WHEN $3 = 'acknowledged' THEN COALESCE(acknowledged_at, now()) ELSE acknowledged_at END,
        delivery_unavailable_at = CASE WHEN $3 = 'unavailable' THEN COALESCE(delivery_unavailable_at, now()) ELSE delivery_unavailable_at END,
        next_attempt_at = now() WHERE id = $1 AND (gateway_key_id IS NULL OR gateway_key_id = $2)`, [row.id, resourceId, remoteDeliveryStatus ?? null]);
    }
  }

  async function backoff(db: PoolClient, id: string): Promise<void> {
    await db.query("UPDATE momo_gateway_operations SET next_attempt_at = now() + interval '2 seconds' WHERE id = $1", [id]);
  }

  async function revoked(db: PoolClient, row: OperationRow): Promise<void> {
    if (!gateway || !row.gateway_key_id || !row.revocation_requested_at || row.revoked_at) return;
    try {
      await gateway.revokeKey(row.account_id, row.gateway_key_id);
    } catch (error) {
      if (!(error instanceof NewApiGatewayError)) throw error;
      await backoff(db, row.id);
      return;
    }
    await db.query("UPDATE momo_gateway_operations SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1", [row.id]);
  }

  async function processOperation(id: string): Promise<void> {
    if (!gateway) return;
    await withOperation(id, async db => {
      let row = await findOperation(db, id);
      if (!row) return;
      if (row.status === "pending") {
        try {
          if (row.attempted_at) {
            const previous = await gateway.readOperation(row.gateway_operation_id);
            if (previous) {
              if (!operationMatches(previous, row)) throw new NewApiGatewayError("unavailable");
              await confirmed(db, row, previous.resourceId, previous.deliveryStatus);
              row = (await findOperation(db, id))!;
            }
          }
          if (row.status === "pending") {
            const attempt = (await db.query<OperationRow>(`UPDATE momo_gateway_operations SET attempted_at = COALESCE(attempted_at, now())
              WHERE id = $1 AND revocation_requested_at IS NULL RETURNING *`, [id])).rows[0];
            if (!attempt) {
              if (!row.attempted_at) {
                await db.query("UPDATE momo_gateway_operations SET status = 'failed', error_code = 'permission_lost' WHERE id = $1", [id]);
              } else await backoff(db, id);
              return;
            }
            if (attempt.kind === "activate") {
              const wallet = await gateway.createAccount(attempt.gateway_operation_id, attempt.account_id);
              await confirmed(db, attempt, wallet.walletId);
            } else {
              const desired = attempt.desired!;
              const replacesKeyId = desired.replacesKeyId ? await replacement(db, attempt.account_id, desired.replacesKeyId) : undefined;
              const key = await gateway.createKey(attempt.account_id, { ...desired, replacesKeyId, operationId: attempt.gateway_operation_id, creatorId: attempt.creator_user_id });
              await confirmed(db, attempt, key.keyId);
            }
            row = (await findOperation(db, id))!;
          }
        } catch (error) {
          if (!(error instanceof NewApiGatewayError)) throw error;
          if (terminalReasons.has(error.code)) {
            await db.query("UPDATE momo_gateway_operations SET status = 'failed', error_code = $2 WHERE id = $1", [id, error.code]);
          } else await backoff(db, id);
          return;
        }
      }
      if (row.revocation_requested_at) await revoked(db, row);
    });
  }

  async function responseFor(id: string): Promise<BillingOperation> {
    const row = await findOperation(pool, id);
    if (!row) operationMissing();
    return view(row);
  }

  async function activate(userId: string, accountId: string): Promise<BillingOperation> {
    await accountFor(pool, userId, accountId, true);
    configured();
    const id = await transaction(pool, async db => {
      const account = await lockAccountPermission(db, userId, accountId);
      const result = await db.query<{ id: string }>(`INSERT INTO momo_gateway_operations (id, gateway_operation_id, account_id, creator_user_id, kind)
        VALUES ($1, $2, $3, $4, 'activate') ON CONFLICT (account_id) WHERE kind = 'activate' DO NOTHING RETURNING id`, [randomUUID(), randomUUID(), accountId, userId]);
      if (result.rows[0]) {
        await recordAudit(db, account.organization_id, userId, "billing.activation_requested", accountId);
        return result.rows[0].id;
      }
      return (await db.query<{ id: string }>("SELECT id FROM momo_gateway_operations WHERE account_id = $1 AND kind = 'activate'", [accountId])).rows[0].id;
    });
    await processOperation(id);
    await accountFor(pool, userId, accountId, true);
    return responseFor(id);
  }

  async function submitKey(userId: string, accountId: string, input: KeyInput): Promise<BillingOperation> {
    await accountFor(pool, userId, accountId, true);
    configured();
    const desired: DesiredKey = { name: input.name, models: [...input.models].sort(), expiresAt: Math.floor(Date.parse(input.expiresAt) / 1000),
      quota: input.quota, replacesKeyId: input.replacesKeyId ?? null };
    const id = await transaction(pool, async db => {
      const account = await lockAccountPermission(db, userId, accountId);
      const existing = await findOperation(db, input.operationId);
      if (!existing) {
        if (!account.wallet_id) throw new PlatformError(409, "wallet_not_active", "请先激活账务账号。");
        if (!Number.isSafeInteger(desired.expiresAt) || desired.expiresAt <= Math.floor(Date.now() / 1000) || desired.expiresAt > 253402300799) {
          throw new PlatformError(400, "invalid_expiry", "请选择未来的到期时间。");
        }
        if (desired.replacesKeyId) await replacement(db, accountId, desired.replacesKeyId);
        const result = await db.query<{ id: string; key_id: string }>(`INSERT INTO momo_gateway_operations (id, gateway_operation_id, account_id, creator_user_id, kind, desired, key_id)
          VALUES ($1, $2, $3, $4, 'create_key', $5::jsonb, $6) ON CONFLICT (id) DO NOTHING RETURNING id, key_id`,
          [input.operationId, randomUUID(), accountId, userId, JSON.stringify(desired), randomUUID()]);
        if (result.rows[0]) {
          await recordAudit(db, account.organization_id, userId, "billing.key_requested", result.rows[0].key_id);
          return result.rows[0].id;
        }
      }
      const matched = await db.query<OperationRow>(`SELECT * FROM momo_gateway_operations WHERE id = $1 AND account_id = $2 AND creator_user_id = $3
        AND kind = 'create_key' AND desired = $4::jsonb`, [input.operationId, accountId, userId, JSON.stringify(desired)]);
      if (!matched.rows[0]) throw new PlatformError(409, "operation_conflict", "此操作编号已用于不同请求。");
      return matched.rows[0].id;
    });
    await processOperation(id);
    return readVisible(userId, accountId, id);
  }

  async function list(userId: string, accountId: string): Promise<BillingOperation[]> {
    await accountFor(pool, userId, accountId, true);
    const load = () => pool.query<OperationRow>(`SELECT * FROM momo_gateway_operations WHERE account_id = $1 AND (kind = 'activate' OR creator_user_id = $2)
      ORDER BY (status = 'pending') DESC, created_at DESC, id LIMIT 100`, [accountId, userId]);
    const initial = (await load()).rows;
    const candidates = initial.filter(needsDeliveryStatus);
    const queue = [...candidates.filter(row => !row.delivery_unavailable_at), ...candidates.filter(row => row.delivery_unavailable_at)].values();
    const delivery = new Map<string, GatewayOperation["deliveryStatus"]>();
    const signal = AbortSignal.timeout(1500);
    async function refresh() {
      while (!signal.aborted) {
        const next = queue.next();
        if (next.done) return;
        delivery.set(next.value.id, await readDeliveryStatus(next.value, signal));
      }
    }
    await Promise.all(Array.from({ length: 4 }, refresh));
    await accountFor(pool, userId, accountId, true);
    return (await load()).rows.map(row => view(row, delivery.get(row.id)));
  }

  async function readVisible(userId: string, accountId: string, id: string): Promise<BillingOperation> {
    await accountFor(pool, userId, accountId, true);
    const operation = await visibleOperation(pool, userId, accountId, id);
    const delivery = await readDeliveryStatus(operation);
    await accountFor(pool, userId, accountId, true);
    return view(await visibleOperation(pool, userId, accountId, id), delivery);
  }

  async function read(userId: string, accountId: string, id: string): Promise<BillingOperation> {
    await accountFor(pool, userId, accountId, true);
    await visibleOperation(pool, userId, accountId, id);
    await processOperation(id);
    return readVisible(userId, accountId, id);
  }

  async function deliveryPermission(db: Pool | PoolClient, userId: string, accountId: string, id: string, acknowledge: boolean) {
    await accountFor(db, userId, accountId, true);
    const row = await visibleOperation(db, userId, accountId, id, true);
    if (row.revocation_requested_at || row.revoked_at || (!acknowledge && (row.acknowledged_at || row.delivery_unavailable_at))) {
      throw new PlatformError(410, "delivery_unavailable", "此密钥无法交付。");
    }
    if (row.status !== "succeeded" || !row.gateway_key_id || !row.key_id) {
      throw new PlatformError(409, "delivery_not_ready", "密钥尚未准备好交付。");
    }
    return { ...row, key_id: row.key_id, gateway_key_id: row.gateway_key_id };
  }

  function deliveryError(error: unknown): never {
    if (!(error instanceof NewApiGatewayError)) throw error;
    if (error.code === "delivery_unavailable") throw new PlatformError(410, "delivery_unavailable", "此密钥无法交付。");
    if (error.code === "revocation_pending") throw new PlatformError(503, "revocation_pending", "密钥正在撤销，请稍后重试。");
    unavailable();
  }

  async function deliver(userId: string, accountId: string, id: string): Promise<BillingKeyDelivery> {
    const row = await deliveryPermission(pool, userId, accountId, id, false);
    let delivery;
    try { delivery = await configured().deliverKey(row.gateway_operation_id, userId); }
    catch (error) { deliveryError(error); }
    await deliveryPermission(pool, userId, accountId, id, false);
    if (delivery.keyId !== row.gateway_key_id || delivery.expiresAt * 1000 <= Date.now()) unavailable();
    return { keyId: row.key_id, secret: delivery.secret, expiresAt: isoTime(delivery.expiresAt) };
  }

  async function acknowledge(userId: string, accountId: string, id: string): Promise<void> {
    const row = await deliveryPermission(pool, userId, accountId, id, true);
    if (row.acknowledged_at) return;
    try { await configured().acknowledgeKey(row.gateway_operation_id, userId); }
    catch (error) { deliveryError(error); }
    await pool.query("UPDATE momo_gateway_operations SET acknowledged_at = COALESCE(acknowledged_at, now()) WHERE id = $1", [id]);
    await accountFor(pool, userId, accountId, true);
  }

  async function revoke(userId: string, accountId: string, keyId: string): Promise<BillingKeyRevocation> {
    const id = await transaction(pool, async db => {
      const account: AccountRow = await lockAccountPermission(db, userId, accountId);
      const selected = await db.query<OperationRow>("SELECT * FROM momo_gateway_operations WHERE account_id = $1 AND key_id = $2 AND gateway_key_id IS NOT NULL FOR UPDATE", [accountId, keyId]);
      const row = selected.rows[0];
      if (!row) throw new PlatformError(404, "key_not_found", "此密钥不存在或你没有访问权限。");
      if (!row.revocation_requested_at) {
        await db.query("UPDATE momo_gateway_operations SET revocation_requested_at = now(), next_attempt_at = now() WHERE id = $1", [row.id]);
        await recordAudit(db, account.organization_id, userId, "billing.key_revocation_requested", keyId);
      }
      return row.id;
    });
    await processOperation(id);
    return { status: (await findOperation(pool, id))?.revoked_at ? "revoked" : "revocation_pending" };
  }

  function start() {
    if (!gateway) return () => {};
    let work: Promise<void> | undefined;
    const timer = setInterval(() => {
      work ??= (async () => {
        const due = await pool.query<{ id: string }>(`SELECT id FROM momo_gateway_operations WHERE next_attempt_at <= now()
          AND (status = 'pending' OR (revocation_requested_at IS NOT NULL AND revoked_at IS NULL AND gateway_key_id IS NOT NULL))
          ORDER BY next_attempt_at, id LIMIT 4`);
        await Promise.all(due.rows.map(row => processOperation(row.id)));
      })().catch(() => { process.stderr.write("Platform gateway reconciliation interrupted.\n"); }).finally(() => { work = undefined; });
    }, 500).unref();
    return () => clearInterval(timer);
  }

  return { activate, submitKey, list, read, deliver, acknowledge, revoke, start };
}
