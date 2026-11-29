import { z } from "zod";
import { consoleProbeCsvLimit, consoleProbeJsonLimit, type ProbePurpose } from "../../../packages/platform-contracts/src/workspace-console-probe.ts";
import { runtimeUsagePageSchema } from "../../../packages/platform-contracts/src/workspace-usage.ts";
import type { PlatformAccount } from "./oidc/session-access.ts";
import { PlatformError } from "./errors.ts";
import type { RuntimeProbeTransport } from "./runtime-probe-transport.ts";
import type { createWorkspaceRuntimeProbes } from "./workspace-runtime-probe.ts";

const route = /^\/api\/platform\/v1\/workspaces\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\/runtime-usage(\.csv)?$/u;
const token = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const unavailable = () => new PlatformError(503, "runtime_usage_unavailable", "工作区当前无法提供用量，请稍后重试。");
const invalid = () => new PlatformError(400, "invalid_runtime_usage_request", "请检查 UTC 月份和分页参数。");
const errors = { runtime_usage_snapshot_expired: [410, "此用量快照已过期，请刷新报表。"], runtime_usage_too_large: [422, "此月份用量超出单次报表上限。"],
  runtime_usage_busy: [429, "工作区正在处理其他报表，请稍后重试。"], runtime_usage_unavailable: [503, "工作区当前无法提供用量，请稍后重试。"],
  invalid_runtime_usage_request: [400, "请检查 UTC 月份和分页参数。"] } as const;

function purposeFor(url: URL, csv: boolean): Extract<ProbePurpose, { month: string }> {
  const { searchParams: params } = url;
  if ([...params.keys()].some(key => !["month", "snapshot", "after"].includes(key)) || new Set(params.keys()).size !== params.size) throw invalid();
  const month = params.get("month");
  if (!month || !/^\d{4}-(0[1-9]|1[0-2])$/u.test(month)) throw invalid();
  const now = new Date(), index = Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1, current = now.getUTCFullYear() * 12 + now.getUTCMonth();
  if (index > current || index < current - 11) throw invalid();
  const snapshotId = params.get("snapshot"), after = params.get("after");
  if (csv) {
    if (!snapshotId || !token.test(snapshotId) || after !== null) throw invalid();
    return { kind: "usage-export", month, snapshotId };
  }
  if (snapshotId === null && after === null) return { kind: "usage-open", month };
  if (!snapshotId || !token.test(snapshotId) || !after || !/^[1-9]\d{0,3}$/u.test(after) || Number(after) > 5_000) throw invalid();
  return { kind: "usage-page", month, snapshotId, after: Number(after) };
}

async function responseBytes(response: Response, maximum: number, signal: AbortSignal): Promise<Buffer> {
  const reader = response.body?.getReader(); if (!reader) throw unavailable();
  let size = 0; const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      signal.throwIfAborted(); const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > maximum) throw unavailable(); chunks.push(value);
    }
    signal.throwIfAborted(); return Buffer.concat(chunks);
  } finally { void reader.cancel().catch(() => {}); }
}

export async function handleWorkspaceUsageRoute(options: {
  request: Request; account: PlatformAccount; probes: ReturnType<typeof createWorkspaceRuntimeProbes> | undefined; transport: RuntimeProbeTransport | undefined;
}): Promise<Response | undefined> {
  const { request, account, probes, transport } = options;
  const url = new URL(request.url), match = route.exec(url.pathname);
  if (!match || request.method !== "GET") return undefined;
  if (request.headers.has("authorization") || !request.headers.has("cookie")) throw new PlatformError(401, "account_session_required", "请使用账号登录凭据。");
  if (request.headers.has("transfer-encoding") || ![null, "0"].includes(request.headers.get("content-length"))) throw invalid();
  const purpose = purposeFor(url, Boolean(match[2])), workspaceId = match[1]!;
  if (!probes || !transport) throw unavailable();
  const issued = await probes.issue({ account, workspaceId, purpose });
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]);
  let response: Response, bytes: Buffer;
  try {
    response = await transport(issued.origin, issued.input, signal);
    bytes = await responseBytes(response, purpose.kind === "usage-export" ? consoleProbeCsvLimit : consoleProbeJsonLimit, signal);
  } catch { throw unavailable(); }
  const verifyCurrent = async () => {
    await probes.verify(issued.input, account, workspaceId);
    signal.throwIfAborted();
  };
  const headers = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };
  if (response.status === 200 && purpose.kind === "usage-export") {
    const expected = { "x-momo-probe-version": "1", "x-momo-probe-binding": issued.work.bindingId, "x-momo-probe-workspace": workspaceId,
      "x-momo-probe-nonce": issued.input.nonce, "x-momo-probe-snapshot": purpose.snapshotId, "x-momo-probe-source": "runtime_ledger", "x-momo-probe-bytes": String(bytes.length) };
    if (response.headers.get("content-type") !== "text/csv; charset=utf-8" || Object.entries(expected).some(([name, value]) => response.headers.get(name) !== value)) throw unavailable();
    await verifyCurrent();
    return new Response(new Uint8Array(bytes), { headers: { ...headers, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="momo-runtime-usage-${purpose.month}.csv"` } });
  }
  let raw: unknown;
  try {
    if (!/^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "")) throw unavailable();
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { throw unavailable(); }
  const identity = { version: z.literal(1), bindingId: z.literal(issued.work.bindingId), workspaceId: z.literal(workspaceId), nonce: z.literal(issued.input.nonce) };
  if (response.status !== 200) {
    const parsed = z.strictObject({ ...identity, error: z.strictObject({ code: z.enum(Object.keys(errors) as [keyof typeof errors, ...(keyof typeof errors)[]]) }) }).safeParse(raw);
    if (!parsed.success) throw unavailable();
    const [status, message] = errors[parsed.data.error.code]; if (status !== response.status) throw unavailable();
    await verifyCurrent();
    throw new PlatformError(status, parsed.data.error.code, message);
  }
  const parsed = z.strictObject({ ...identity, result: runtimeUsagePageSchema }).safeParse(raw);
  if (!parsed.success || purpose.kind === "usage-export") throw unavailable();
  const page = parsed.data.result, after = purpose.kind === "usage-page" ? purpose.after : 0;
  if (page.month !== purpose.month || purpose.kind === "usage-page" && page.snapshotId !== purpose.snapshotId ||
      after + page.rows.length > page.rowCount || page.nextAfter !== (after + page.rows.length < page.rowCount ? after + page.rows.length : null) ||
      after < page.rowCount && page.rows.length === 0 || page.rows.some(row => !row.day.startsWith(`${purpose.month}-`))) throw unavailable();
  await verifyCurrent();
  return Response.json(page, { headers });
}
