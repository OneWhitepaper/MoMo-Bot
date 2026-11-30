// GET /api/updates/check: whether a newer version exists, and how this install is updated. Read-only, so client sessions may ask.
// ?fresh=1 is a press of Check for updates, which skips the hour-long cache (server/update-check.ts).
// GET and POST /api/updates/server: the Update server button, for an admin's session only (server/server-update.ts).
import type { IncomingMessage } from "node:http";

import type { AdminActor } from "../admin-activity.ts";
import { serverVersion } from "../environment.ts";
import { SERVER_ROOT } from "../proxy-paths.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { ServerUpdater } from "../server-update.ts";
import { installKind, type UpdateCheck } from "../update-check.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface UpdateCheckRouteDeps {
  check(options?: { fresh?: boolean }): Promise<UpdateCheck>;
  server?: ServerUpdater;
  actor?(auth: RequestAuth, req: IncomingMessage): AdminActor;
}

/** SECURITY: a person's admin session, never loopback: on a server, loopback is a bot's shell or a process beside it. This
 * guards the button only. The request file it leaves is in a folder of the server's user, so until the bots' sandbox is
 * on for self-hosted servers anything running as that user, a bot included, can leave it too; what that can cause is
 * only the standard update (server/server-update.ts). */
export function mayUpdateServer(auth: RequestAuth): boolean {
  return auth.kind === "session" && auth.scopes.includes("admin");
}

export function createUpdateCheckRoutes(deps: UpdateCheckRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, json, auth }) => {
    if (path === "/api/updates/server" && deps.server && (method === "GET" || method === "POST")) {
      if (!mayUpdateServer(auth)) return json(res, 403, { error: "Only an admin of this server, signed in, can update it.", code: "admin_only" });
      if (method === "GET") return json(res, 200, await deps.server.status());
      const done = await deps.server.request(deps.actor?.(auth, req) ?? { kind: "loopback" });
      return json(res, done.status, done.body);
    }
    if (path !== "/api/updates/check" || method !== "GET") return PASS;
    try {
      return json(res, 200, await deps.check({ fresh: url.searchParams.get("fresh") === "1" }));
    } catch (error) {
      return json(res, 502, { error: `Could not check for updates: ${error instanceof Error ? error.message : String(error)}` });
    }
  };
}

export function serverUpdateChecker(where: { desktopManaged: boolean; managed: boolean }): () => Promise<UpdateCheck> {
  const install = installKind({ ...where, serverRoot: SERVER_ROOT });
  return async () => ({ current: serverVersion(), install, available: false });
}

export function updateRouteDeps(where: {
  desktopManaged: boolean;
  managed: boolean;
}): UpdateCheckRouteDeps {
  return { check: serverUpdateChecker(where) };
}
