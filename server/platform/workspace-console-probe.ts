import type { IncomingMessage, ServerResponse } from "node:http";
import type { RuntimeSnapshot } from "../../packages/platform-contracts/src/runtime-snapshot.ts";
import { consoleProbeBodyLimit, consoleProbeCsvLimit, consoleProbeInput, consoleProbeJsonLimit, consoleProbePath,
  consoleProbeRedeemPath, consoleProbeWork, slackProbeResult, type ProbeWork, type SlackProbePurpose, type SlackProbeResult } from "../../packages/platform-contracts/src/workspace-console-probe.ts";
import type { RuntimeSnapshotBinding } from "./runtime-settings.ts";
import { runtimeTokenPattern } from "./runtime-settings.ts";
import type { createWorkspaceUsageReports } from "./workspace-usage-report.ts";
import { usageUnavailable, WorkspaceUsageError } from "./workspace-usage-ledger.ts";

type LiveBinding = Pick<RuntimeSnapshot, "workspaceId" | "bindingId" | "accessState" | "expiresAt">;
const failure = (status: number, code: string) => new WorkspaceUsageError(status, code);

function readInput(request: IncomingMessage, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const done = (error?: Error) => {
      request.off("data", onData); request.off("end", onEnd); request.off("error", onError); signal.removeEventListener("abort", onAbort);
      if (error) { request.resume(); reject(error); }
      else {
        try { resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))); }
        catch { reject(failure(400, "invalid_console_probe")); }
      }
    };
    const onAbort = () => done(usageUnavailable());
    const onError = () => done(usageUnavailable());
    const onEnd = () => done();
    const onData = (data: Buffer) => {
      size += data.byteLength;
      if (size > consoleProbeBodyLimit) { done(failure(413, "console_probe_too_large")); return; }
      chunks.push(data);
    };
    const length = request.headers["content-length"];
    if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > consoleProbeBodyLimit)) { done(failure(413, "console_probe_too_large")); return; }
    if (signal.aborted) { onAbort(); return; }
    request.on("data", onData); request.once("end", onEnd); request.once("error", onError); signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readWork(response: Response, signal: AbortSignal): Promise<ProbeWork> {
  if (!/^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "")) throw usageUnavailable();
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > consoleProbeJsonLimit)) throw usageUnavailable();
  const reader = response.body?.getReader();
  if (!reader) throw usageUnavailable();
  try {
    let size = 0; const chunks: Uint8Array[] = [];
    for (;;) {
      signal.throwIfAborted(); const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > consoleProbeJsonLimit) throw usageUnavailable(); chunks.push(value);
    }
    return consoleProbeWork.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
  } finally { void reader.cancel().catch(() => {}); }
}

export function createWorkspaceConsoleProbe(options: {
  binding: RuntimeSnapshotBinding; token: string; live: () => LiveBinding | null;
  reports: ReturnType<typeof createWorkspaceUsageReports>;
  slack?: (purpose: SlackProbePurpose, signal: AbortSignal) => Promise<SlackProbeResult>;
}) {
  const { binding, token, live, reports, slack } = options;
  const origin = URL.parse(binding.platformOrigin), publicOrigin = URL.parse(binding.publicOrigin);
  if (!origin || origin.origin !== binding.platformOrigin || origin.protocol !== "https:" ||
      !publicOrigin || publicOrigin.origin !== binding.publicOrigin || publicOrigin.protocol !== "https:" || !runtimeTokenPattern.test(token)) throw new Error("Console probes require the current runtime binding");
  let active = 0;
  function current() {
    const snapshot = live();
    if (!snapshot || snapshot.workspaceId !== binding.workspaceId || snapshot.bindingId !== binding.bindingId ||
      snapshot.accessState !== "running" || snapshot.expiresAt <= Date.now()) { reports.clear(); throw usageUnavailable(); }
  }
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    if (request.url?.split("?")[0] !== consoleProbePath) return false;
    response.setHeader("cache-control", "no-store"); response.setHeader("x-content-type-options", "nosniff");
    const shutdown = new AbortController(), timer = setTimeout(() => shutdown.abort(), 8_000);
    timer.unref();
    const disconnected = () => { if (!response.writableEnded) shutdown.abort(); };
    response.once("close", disconnected);
    let entered = false, nonce: string | undefined;
    const envelope = () => ({ version: 1, bindingId: binding.bindingId, workspaceId: binding.workspaceId, ...(nonce ? { nonce } : {}) });
    try {
      if (request.url !== consoleProbePath || request.method !== "POST") throw failure(400, "invalid_console_probe");
      if (request.headers.cookie !== undefined || request.headers.origin !== undefined || request.headers.authorization !== undefined ||
        request.headers.host !== publicOrigin.host) throw failure(403, "console_probe_forbidden");
      if (!/^application\/json(?:\s*;|$)/iu.test(String(request.headers["content-type"] ?? ""))) throw failure(415, "json_required");
      current();
      if (active >= 4) throw failure(429, "runtime_usage_busy");
      active++; entered = true;
      const parsed = consoleProbeInput.safeParse(await readInput(request, shutdown.signal));
      if (!parsed.success) throw failure(400, "invalid_console_probe");
      const input = parsed.data;
      const reply = await fetch(new URL(consoleProbeRedeemPath, origin), { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(input), signal: shutdown.signal, redirect: "error", cache: "no-store", credentials: "omit" });
      let work: ProbeWork;
      try {
        if (reply.status === 404) throw failure(404, "console_probe_unavailable");
        if (reply.status !== 200) throw usageUnavailable();
        work = await readWork(reply, shutdown.signal);
      } finally { if (reply.body && !reply.body.locked) void reply.body.cancel().catch(() => {}); }
      current();
      if (work.workspaceId !== binding.workspaceId || work.bindingId !== binding.bindingId || work.deadline <= Date.now() || work.deadline > Date.now() + 15_000) throw usageUnavailable();
      nonce = input.nonce;
      const { purpose } = work, scope = { workspaceId: work.workspaceId, bindingId: work.bindingId, actorId: work.actorId };
      const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(Math.max(1, work.deadline - Date.now()))]);
      if (purpose.kind === "usage-export") {
        const output = reports.csv({ scope, month: purpose.month, snapshotId: purpose.snapshotId, signal }), bytes = Buffer.from(output.csv);
        current(); signal.throwIfAborted();
        if (bytes.length > consoleProbeCsvLimit) throw usageUnavailable();
        response.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-length": bytes.length,
          "x-momo-probe-version": "1", "x-momo-probe-workspace": work.workspaceId, "x-momo-probe-binding": work.bindingId,
          "x-momo-probe-nonce": nonce, "x-momo-probe-snapshot": output.snapshotId, "x-momo-probe-source": "runtime_ledger", "x-momo-probe-bytes": String(bytes.length) });
        response.end(bytes);
      } else {
        const result = purpose.kind === "usage-open" ? await reports.capture({ scope, month: purpose.month, signal })
          : purpose.kind === "usage-page" ? reports.page({ scope, month: purpose.month, snapshotId: purpose.snapshotId, after: purpose.after, signal })
          : slack && (purpose.kind === "slack-view" || purpose.kind === "slack-edit") ? slackProbeResult.parse(await slack(purpose, signal))
          : (() => { throw usageUnavailable(); })();
        current(); signal.throwIfAborted();
        const bytes = Buffer.from(JSON.stringify({ ...envelope(), result }));
        if (bytes.length > consoleProbeJsonLimit) throw usageUnavailable();
        response.writeHead(200, { "content-type": "application/json", "content-length": bytes.length }).end(bytes);
      }
    } catch (error) {
      const known = error instanceof WorkspaceUsageError ? error : usageUnavailable();
      request.resume();
      if (!response.destroyed && !response.writableEnded) {
        response.writeHead(known.status, { "content-type": "application/json", connection: "close" })
          .end(JSON.stringify({ ...(nonce ? envelope() : {}), error: { code: known.code } }));
      }
    } finally { clearTimeout(timer); response.off("close", disconnected); if (entered) active--; }
    return true;
  };
}
