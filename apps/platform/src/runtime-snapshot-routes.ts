import { PlatformError } from "./errors.ts";
import { createRuntimeSnapshots, invalidRuntimeCredential, settingsAppliedInput } from "./runtime-snapshots.ts";
import { runtimeTokenPattern } from "./workspace-access.ts";

const runtimeSelf = "/api/platform/v1/runtime/self";
export const appliedSettingsPath = `${runtimeSelf}/applied`;
export const appliedSettingsBodyLimit = 4_096;
export const isRuntimeSnapshotPath = (path: string) => path === runtimeSelf || path === appliedSettingsPath;

export async function runtimeSnapshotRoute(request: Request, url: URL, snapshots: ReturnType<typeof createRuntimeSnapshots> | undefined,
  jsonBody: (request: Request) => Promise<unknown>): Promise<Response> {
  const issue = url.pathname === runtimeSelf && request.method === "GET";
  const apply = url.pathname === appliedSettingsPath && request.method === "POST";
  if (!snapshots || !(issue || apply)) throw new PlatformError(404, "not_found", "接口不存在。");
  const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token || !runtimeTokenPattern.test(token) || request.headers.has("cookie") || request.headers.has("origin")) throw invalidRuntimeCredential();
  if (url.search || issue && (request.headers.has("transfer-encoding") || ![null, "0"].includes(request.headers.get("content-length")))) {
    throw new PlatformError(400, "invalid_request", "运行实例配置请求包含无效字段。");
  }
  const headers = { "cache-control": "no-store" };
  if (issue) return Response.json(await snapshots.issue(token), { headers });
  if (!await snapshots.acknowledge(token, settingsAppliedInput.parse(await jsonBody(request)))) {
    throw new PlatformError(409, "runtime_application_conflict", "运行实例配置已过期或与当前版本不一致。");
  }
  return new Response(null, { status: 204, headers });
}
