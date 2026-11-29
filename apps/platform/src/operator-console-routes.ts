import type { Pool } from "pg";
import type { PlatformConfig } from "./config.ts";
import { transaction } from "./database.ts";
import { requirePlatformOperator } from "./fleet-authorization.ts";
import { listOperatorFleetHosts } from "./fleet-hosts.ts";
import { enqueueOperatorFleetJob, readFleetJob, readFleetRegistrationTarget } from "./fleet-jobs.ts";
import { readOidcSessionScope, type PlatformAccount } from "./oidc/session-access.ts";
import { listOperatorDeletedWorkspaces, readOperatorDirectory, readOperatorOrganization, readOperatorUser } from "./operator-directory.ts";
import { invalidOperatorQuery, operatorMissing, operatorQuery } from "./operator-pagination.ts";
import { listBrandRevisions, listBrandTemplates, mutateBrandTemplate, readBrandReceipt, readBrandTarget, readBrandTemplate } from "./brand-templates.ts";
import { readOperatorAudit } from "./operator-audit.ts";

const prefix = "/api/platform/v1/operations";
export const fleetJobRegistrationPath = `${prefix}/fleet/jobs`;

export async function handleOperatorConsoleRoute({ request, account, config, pool, fleetDispatchEnabled, jsonBody }: {
  request: Request; account: PlatformAccount; config: PlatformConfig; pool: Pool; fleetDispatchEnabled: boolean;
  jsonBody(request: Request): Promise<unknown>;
}): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(prefix + "/")) return;
  const path = url.pathname.slice(prefix.length);
  const route = /^\/(users|organizations)(?:\/([^/]+))?$/u.exec(path);
  const deleted = /^\/organizations\/([^/]+)\/deleted-workspaces$/u.exec(path);
  const templates = /^\/brand-templates(?:\/([^/]+)(?:\/(revisions|archive)(?:\/([^/]+))?)?)?$/u.exec(path);
  const target = /^\/workspaces\/([^/]+)\/(brand-template-target|brand-template-applications)$/u.exec(path);
  const receipt = /^\/brand-template-operations\/([^/]+)$/u.exec(path);
  const fleetJob = /^\/fleet\/jobs\/([^/]+)$/u.exec(path);
  const fleetTarget = fleetDispatchEnabled && request.method === "GET" && /^\/fleet\/targets\/([^/]+)$/u.exec(path);
  const fleetRegistration = fleetDispatchEnabled && request.method === "POST" && url.pathname === fleetJobRegistrationPath;
  const fleetHosts = path === "/fleet/hosts" && request.method === "GET";
  if (!route && !deleted && !templates && !target && !receipt && !fleetJob && !fleetTarget && !fleetRegistration && !fleetHosts && path !== "/audit") return;
  if (account.oidc) throw operatorMissing();
  if (request.method === "GET" && (request.headers.has("transfer-encoding") || ![null, "0"].includes(request.headers.get("content-length")))) throw invalidOperatorQuery();
  const result = await transaction(pool, async client => {
    if (await readOidcSessionScope(client, config, account.sessionId, account.userId)) throw operatorMissing();
    await requirePlatformOperator(client, account.userId);
    if (fleetRegistration) return { job: await enqueueOperatorFleetJob(client, account.userId, await jsonBody(request)) };
    if (fleetTarget) {
      if (url.href.includes("?")) throw invalidOperatorQuery();
      return readFleetRegistrationTarget(client, fleetTarget[1]);
    }
    if (fleetJob && request.method === "GET") {
      if (url.href.includes("?")) throw invalidOperatorQuery();
      return { job: await readFleetJob(client, fleetJob[1]) };
    }
    if (fleetHosts) return listOperatorFleetHosts(client, url);
    if (path === "/audit" && request.method === "GET") return readOperatorAudit(client, url);
    if (deleted && request.method === "GET") return listOperatorDeletedWorkspaces(client, deleted[1], url);
    if (route && request.method === "GET") {
      if (!route[2]) return readOperatorDirectory(client, route[1] as "users" | "organizations", url);
      operatorQuery(url, []);
      return route[1] === "users" ? { user: await readOperatorUser(client, route[2]) } : { organization: await readOperatorOrganization(client, route[2]) };
    }
    if (templates) {
      const [, id, action, version] = templates;
      if (request.method === "GET") {
        if (!id) return listBrandTemplates(client, url);
        if (action === "revisions") return version ? readBrandTemplate(client, id, version, url) : listBrandRevisions(client, id, url);
      }
      if (request.method === "POST" && !version) {
        operatorQuery(url, []);
        if (!id) return mutateBrandTemplate(client, account.userId, "brand-template.create", null, await jsonBody(request));
        if (action === "revisions" || action === "archive") return mutateBrandTemplate(client, account.userId,
          action === "revisions" ? "brand-template.revise" : "brand-template.archive", id, await jsonBody(request));
      }
    }
    if (target) {
      operatorQuery(url, []);
      if (request.method === "GET" && target[2] === "brand-template-target") return readBrandTarget(client, target[1]);
      if (request.method === "POST" && target[2] === "brand-template-applications") return mutateBrandTemplate(client, account.userId, "brand-template.apply", target[1], await jsonBody(request));
    }
    if (receipt && request.method === "GET") return readBrandReceipt(client, account.userId, receipt[1], url);
    throw operatorMissing();
  });
  const status = fleetRegistration ? 202 : path === "/brand-templates" && request.method === "POST" ? 201 : 200;
  return Response.json(result, { status, headers: { "cache-control": "private, no-store" } });
}
