import { consoleProbeInput, consoleProbeRedeemPath } from "../../../packages/platform-contracts/src/workspace-console-probe.ts";
import { PlatformError } from "./errors.ts";
import { invalidRuntimeCredential } from "./runtime-snapshots.ts";
import { runtimeTokenPattern } from "./workspace-access.ts";
import type { createWorkspaceRuntimeProbes } from "./workspace-runtime-probe.ts";

export async function workspaceProbeRedeemRoute(request: Request, probes: ReturnType<typeof createWorkspaceRuntimeProbes> | undefined,
  jsonBody: (request: Request) => Promise<unknown>): Promise<Response> {
  const url = new URL(request.url);
  if (!probes || request.method !== "POST" || url.pathname !== consoleProbeRedeemPath) throw new PlatformError(404, "not_found", "接口不存在。");
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/iu)?.[1];
  if (!token || !runtimeTokenPattern.test(token) || request.headers.has("cookie") || request.headers.has("origin")) throw invalidRuntimeCredential();
  if (url.search) throw new PlatformError(400, "invalid_request", "读取请求包含无效字段。");
  const input = consoleProbeInput.parse(await jsonBody(request));
  return Response.json(await probes.redeem(token, input), { headers: { "cache-control": "no-store" } });
}
