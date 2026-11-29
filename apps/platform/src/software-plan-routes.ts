import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { PlatformConfig } from "./config.ts";
import { transaction } from "./database.ts";
import { PlatformError } from "./errors.ts";
import { requirePlatformOperator } from "./fleet-authorization.ts";
import { readOidcSessionScope, type PlatformAccount } from "./oidc/session-access.ts";
import {
  changeSoftwareGrant, createSoftwarePlan, listSoftwarePlans, listSoftwareWorkspaces, readOperatorSoftwareGrants,
  readOrganizationSoftwareEntitlements, readOrganizationSoftwareGrantHistory, softwareCursorInvalid,
} from "./software-plans.ts";
import { softwareFeatures } from "./workspace-access.ts";

const base = "/api/platform/v1";
const uuid = z.uuid().refine(value => value.toLowerCase() === value);
const planKey = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/u);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const planInput = z.strictObject({
  requestId: uuid, planKey, expectedLatestRevision: revision,
  label: z.string().trim().min(1).max(80).refine(value => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)),
  features: z.array(z.enum(softwareFeatures)).min(1).max(softwareFeatures.length).refine(value => new Set(value).size === value.length),
  maxGrantDays: z.number().int().min(1).max(365),
});
const grantInput = z.discriminatedUnion("intent", [
  z.strictObject({ requestId: uuid, expectedRevision: revision, intent: z.literal("grant"), planKey,
    planRevision: revision.min(1), expiresAt: z.iso.datetime({ precision: 3 }) }),
  z.strictObject({ requestId: uuid, expectedRevision: revision, intent: z.literal("revoke") }),
]);

interface Options {
  request: Request;
  account: PlatformAccount;
  config: PlatformConfig;
  pool: Pool;
  jsonBody(request: Request): Promise<unknown>;
}

const invalid = () => new PlatformError(400, "invalid_request", "请检查软件套餐、有效期和请求字段。");
const unavailable = () => new PlatformError(404, "not_found", "接口不存在。");
const accountRequired = () => new PlatformError(401, "account_session_required", "请使用账号登录凭据。");

function response(body: object, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
}

function query(url: URL, allowed: readonly string[]): URLSearchParams {
  if (url.search.length > 256 || [...url.searchParams].some(([key]) => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) throw invalid();
  return url.searchParams;
}

function uuidAfter(after: string | null): string | null {
  if (after !== null && !uuid.safeParse(after).success) throw softwareCursorInvalid();
  return after;
}

function planAfter(after: string | null): { planKey: string; revision: number } | null {
  if (after === null) return null;
  const match = /^([a-z][a-z0-9-]{1,30}):([1-9][0-9]{0,15})$/u.exec(after);
  const revision = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(revision)) throw softwareCursorInvalid();
  return { planKey: match[1], revision };
}

function checkedId(value: string | null): string {
  const parsed = uuid.safeParse(value);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

function requireMutationOrigin(request: Request, config: PlatformConfig): void {
  const origin = request.headers.get("origin");
  if (!origin || !config.allowedOrigins.includes(origin)) throw new PlatformError(403, "origin_required", "此操作需要可信请求来源。");
}

export async function handleSoftwarePlanRoute({ request, account, config, pool, jsonBody }: Options): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(base + "/")) return;
  const path = url.pathname.slice(base.length);
  const tenant = /^\/organizations\/([^/]+)\/software-entitlements(?:\/workspaces\/([^/]+)\/grants)?$/u.exec(path);
  const operation = path.startsWith("/operations/software/");
  if (!tenant && !operation) return;
  if (account.oidc) throw unavailable();
  if (request.headers.has("authorization") || !request.headers.has("cookie")) throw accountRequired();
  if (request.method === "GET" && (request.headers.has("transfer-encoding") || ![null, "0"].includes(request.headers.get("content-length")))) throw invalid();
  if (tenant && request.method === "GET") {
    const organizationId = checkedId(tenant[1]);
    const after = uuidAfter(query(url, ["after"]).get("after"));
    return response(tenant[2]
      ? await readOrganizationSoftwareGrantHistory(pool, account.userId, organizationId, checkedId(tenant[2]), after)
      : await readOrganizationSoftwareEntitlements(pool, account.userId, organizationId, after));
  }
  if (!operation) throw unavailable();
  await requirePlatformOperator(pool, account.userId);
  const operator = { id: account.userId, async recheck(client: PoolClient) {
    if (await readOidcSessionScope(client, config, account.sessionId, account.userId)) throw unavailable();
    await requirePlatformOperator(client, account.userId);
  } };
  const read = <T extends object>(operation: (client: PoolClient) => Promise<T>): Promise<Response> => transaction(pool, async client => {
    await operator.recheck(client);
    return response(await operation(client));
  });
  if (path === "/operations/software/plans") {
    if (request.method === "GET") return read(client => listSoftwarePlans(client, planAfter(query(url, ["after"]).get("after"))));
    if (request.method === "POST") {
      requireMutationOrigin(request, config);
      query(url, []);
      const parsed = planInput.safeParse(await jsonBody(request));
      if (!parsed.success) throw invalid();
      return response(await createSoftwarePlan(pool, operator, parsed.data), 201);
    }
  }
  if (path === "/operations/software/workspaces" && request.method === "GET") {
    const search = query(url, ["organizationId", "after"]);
    return read(client => listSoftwareWorkspaces(client, checkedId(search.get("organizationId")), uuidAfter(search.get("after"))));
  }
  const workspace = /^\/operations\/software\/workspaces\/([^/]+)\/(grants?)$/u.exec(path);
  if (workspace?.[2] === "grants" && request.method === "GET") {
    return response(await readOperatorSoftwareGrants(pool, operator, checkedId(workspace[1]), uuidAfter(query(url, ["after"]).get("after"))));
  }
  if (workspace?.[2] === "grant" && request.method === "PUT") {
    requireMutationOrigin(request, config);
    query(url, []);
    const id = checkedId(workspace[1]);
    const parsed = grantInput.safeParse(await jsonBody(request));
    if (!parsed.success) throw invalid();
    return response(await changeSoftwareGrant(pool, operator, id, parsed.data));
  }
  throw unavailable();
}
