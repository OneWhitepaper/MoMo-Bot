import { createHash } from "node:crypto";
import type { BrandTemplateScope } from "../../../packages/platform-contracts/src/operator-console.ts";
import type { DatabaseClient } from "./authorization.ts";
import { PlatformError } from "./errors.ts";

const resultLimit = 8192;
type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

interface Operation {
  actorId: string;
  scope: "software-plans" | "software-grants" | "slack-management" | BrandTemplateScope;
  requestId: string;
  resourceId: string;
  normalizedInput: JsonValue;
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

const operationConflict = () => new PlatformError(409, "operation_conflict", "此请求标识已用于其他操作，请保留原请求参数重试。");

/** Reserve an intent before acquiring tenant or resource locks. The reservation alone records no outcome. */
export async function reserveConsoleOperatorReceipt(pool: DatabaseClient, operation: Operation) {
  const { actorId, scope, requestId, resourceId, normalizedInput } = operation;
  const digest = createHash("sha256").update(canonicalJson(normalizedInput)).digest("hex");
  await pool.query(`INSERT INTO momo_console_operator_requests (actor_id,scope,request_id,resource_id,request_digest)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (actor_id,scope,request_id) DO NOTHING`, [actorId, scope, requestId, resourceId, digest]);
  return { actorId, scope, requestId, resourceId, digest };
}

type Reservation = Awaited<ReturnType<typeof reserveConsoleOperatorReceipt>>;

/** The caller reauthorizes the operator and locks the resource before running this transaction step. */
export async function withConsoleOperatorReceipt<T extends object>(client: DatabaseClient, receipt: Reservation, mutate: () => Promise<T>): Promise<T> {
  const { actorId, scope, requestId, resourceId, digest } = receipt;
  const key = [actorId, scope, requestId];
  const { rows: [stored] } = await client.query<{ resource_id: string; request_digest: string; result_json: string | null }>(`
    SELECT resource_id,request_digest,result_json FROM momo_console_operator_requests WHERE actor_id = $1 AND scope = $2 AND request_id = $3 FOR UPDATE`, key);
  if (!stored || stored.resource_id !== resourceId || stored.request_digest !== digest) throw operationConflict();
  if (stored.result_json !== null) return JSON.parse(stored.result_json) as T;
  const result = await mutate();
  const serialized = JSON.stringify(result);
  if (Buffer.byteLength(serialized) > resultLimit) throw new Error("Console operator receipt exceeds its result limit.");
  await client.query(`UPDATE momo_console_operator_requests SET result_json = $4 WHERE actor_id = $1 AND scope = $2 AND request_id = $3`, [...key, serialized]);
  return result;
}
