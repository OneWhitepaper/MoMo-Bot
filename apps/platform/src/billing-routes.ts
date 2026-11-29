import type { Pool } from "pg";
import { z } from "zod";
import type { AccountRow } from "./billing-accounts.ts";
import { accountFor, billingAccountState, billingKeys, billingModels, billingUsage, listBillingAccounts, usageCsv } from "./billing-accounts.ts";
import { billingKeyInput } from "./billing-operations.ts";
import { billingModelPrice } from "./billing-model-price.ts";
import type { createBillingOperations } from "./billing-operations.ts";
import { PlatformError } from "./errors.ts";
import type { NewApiGateway } from "./new-api-gateway.ts";
import type { RechargeReadGateway } from "./recharge-read-gateway.ts";
import { handleRechargeReadRoute } from "./recharge-read-routes.ts";

const uuid = z.uuid();
const pageInput = z.strictObject({ limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().int().max(100)).optional(),
  cursor: z.string().refine(value => Buffer.byteLength(value) <= 1024 && !/\p{Cc}/u.test(value)).optional() });

function pageOptions(url: URL) {
  const query = Object.fromEntries(url.searchParams);
  if (Object.keys(query).length !== url.searchParams.size) throw new PlatformError(400, "invalid_cursor", "分页参数无效。");
  const parsed = pageInput.parse(query);
  return { ...parsed, limit: parsed.limit ?? 50 };
}

export async function handleBillingRoute({ path, url, request, userId, pool, gateway, rechargeReads, operations, jsonBody }: {
  path: string; url: URL; request: Request; userId: string; pool: Pool; gateway?: NewApiGateway;
  rechargeReads?: RechargeReadGateway;
  operations: ReturnType<typeof createBillingOperations>; jsonBody: (request: Request) => Promise<unknown>;
}): Promise<Response | undefined> {
  const { method } = request;
  if (path === "/billing-accounts" && method === "GET") return Response.json({ accounts: await listBillingAccounts(pool, userId) });
  const match = /^\/billing-accounts\/([^/]+)(.*)$/.exec(path);
  if (!match) return undefined;
  const accountId = uuid.parse(match[1]);
  const rest = match[2];
  if (rest === "/recharge" || rest.startsWith("/recharge/")) {
    return rechargeReads && await handleRechargeReadRoute({ rest, url, request, userId, accountId, pool, gateway: rechargeReads });
  }
  async function readPage<T>(read: (account: AccountRow) => Promise<T>, manage = false): Promise<T> {
    const result = await read(await accountFor(pool, userId, accountId, manage));
    await accountFor(pool, userId, accountId, manage);
    return result;
  }
  if (rest === "" && method === "GET") return Response.json(await readPage(account => billingAccountState(account, gateway)));
  if (rest === "/activate" && method === "POST") {
    const operation = await operations.activate(userId, accountId);
    return Response.json({ operation }, { status: operation.status === "pending" ? 202 : 200 });
  }
  if (rest === "/models" && method === "GET") return Response.json(await readPage(account => billingModels(account, pageOptions(url), gateway)));
  if (rest === "/model-price" && method === "GET") return billingModelPrice({ pool, userId, accountId, url, request, gateway });
  if (rest === "/keys") {
    if (method === "GET") return Response.json(await readPage(account => billingKeys(pool, account, pageOptions(url), gateway), true));
    if (method === "POST") {
      const operation = await operations.submitKey(userId, accountId, billingKeyInput.parse(await jsonBody(request)));
      return Response.json({ operation }, { status: operation.status === "pending" ? 202 : 200 });
    }
  }
  if (rest === "/operations" && method === "GET") return Response.json({ operations: await operations.list(userId, accountId) });
  const operation = /^\/operations\/([^/]+)(?:\/(delivery|acknowledge))?$/.exec(rest);
  if (operation) {
    const id = uuid.parse(operation[1]);
    if (!operation[2] && method === "GET") return Response.json({ operation: await operations.read(userId, accountId, id) });
    if (operation[2] === "delivery" && method === "POST") return Response.json(await operations.deliver(userId, accountId, id), { headers: { "cache-control": "no-store" } });
    if (operation[2] === "acknowledge" && method === "POST") {
      await operations.acknowledge(userId, accountId, id);
      return new Response(null, { status: 204 });
    }
  }
  const key = /^\/keys\/([^/]+)$/.exec(rest);
  if (key && method === "DELETE") {
    const result = await operations.revoke(userId, accountId, uuid.parse(key[1]));
    return Response.json(result, { status: result.status === "revoked" ? 200 : 202 });
  }
  if ((rest === "/usage" || rest === "/usage.csv") && method === "GET") {
    const page = await readPage(account => billingUsage(account, pageOptions(url), gateway));
    return rest === "/usage.csv" ? usageCsv(page) : Response.json(page);
  }
  return undefined;
}
