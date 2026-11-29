import type { ChildProcess } from "node:child_process";
import { addAbortListener } from "node:events";
import assert from "node:assert/strict";
import { cloudPidAbsent } from "./cloud-home-cleanup.ts";

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const maxOutput = 16_384;
const pid = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 1;

interface BrowserReceiptOptions {
  owner: string;
  attempt: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  stopGraceMs?: number;
  confirmRemote: (pid: number) => Promise<void>;
}

export async function collectCloudBrowserProcess(child: ChildProcess, options: BrowserReceiptOptions) {
  assert.ok(UUID.test(options.owner) && UUID.test(options.attempt));
  const localPid = child.pid;
  let stdout = "", overflow = false, interrupted = false, transportError = false, forced = false, fallback: NodeJS.Timeout | undefined;
  const closed = new Promise<boolean>(done => child.once("close", () => done(true)));
  let expire!: (result: boolean) => void;
  const waitLimit = new Promise<boolean>(done => { expire = done; });
  const stop = () => {
    if (interrupted) return;
    interrupted = true;
    if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end("stop\n");
    fallback = setTimeout(() => {
      forced = true;
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      fallback = setTimeout(() => expire(false), 2000);
    }, options.stopGraceMs ?? 25_000);
  };
  child.once("error", () => { transportError = true; stop(); });
  child.stdin?.on("error", () => { transportError = true; });
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    if (!overflow && Buffer.byteLength(stdout) + Buffer.byteLength(chunk) <= maxOutput) stdout += chunk;
    else { overflow = true; stop(); }
  });
  child.stderr?.resume();
  const onAbort = options.signal && addAbortListener(options.signal, stop);
  const timeout = setTimeout(stop, options.timeoutMs ?? 210_000);
  let exited: boolean;
  try { exited = await Promise.race([closed, waitLimit]); }
  finally { clearTimeout(timeout); clearTimeout(fallback); onAbort?.[Symbol.dispose](); }
  assert.ok(exited && pid(localPid) && cloudPidAbsent(localPid), "Owned browser transport exit unconfirmed");
  const error = "Owned Linux browser cleanup receipt is invalid or missing";
  assert.ok(!overflow && !transportError && !forced && child.signalCode === null && child.exitCode === 0, error);
  let rows: unknown[];
  try { rows = stdout.trim().split("\n").map(line => JSON.parse(line)); } catch { throw new Error(error); }
  assert.equal(rows.length, 2, error);
  const [begin, end] = rows as Array<Record<string, unknown>>;
  const identity = (row: Record<string, unknown>, phase: string) => row && row.version === 1 && row.owner === options.owner && row.attempt === options.attempt && row.phase === phase && pid(row.supervisorPid);
  assert.ok(identity(begin, "started") && Object.keys(begin).length === 5 && identity(end, "stopped") && Object.keys(end).length === 9 && begin.supervisorPid === end.supervisorPid && end.childrenReaped === true && typeof end.cancelled === "boolean" &&
    typeof end.exitCode === "number" && Number.isInteger(end.exitCode) && end.exitCode >= -64 && end.exitCode <= 255 &&
    (pid(end.browserPid) ? end.browserPid !== end.supervisorPid : end.browserPid === null && end.cancelled && end.exitCode === -15), error);
  await options.confirmRemote(end.supervisorPid as number);
  if (pid(end.browserPid)) await options.confirmRemote(end.browserPid);
  return { interrupted, transport: { pid: localPid, exitCode: child.exitCode, absent: true }, remote: end as {
    version: 1; owner: string; attempt: string; supervisorPid: number; phase: "stopped"; browserPid: number | null; exitCode: number; cancelled: boolean; childrenReaped: true;
  } };
}
