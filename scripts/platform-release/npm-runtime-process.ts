import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const outputLimit = 4 * 1024 ** 2;
const pipeDeadline = 750;
const killDeadline = 2_000;

export function processError(error: unknown) {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return { message: error instanceof Error ? error.message : String(error), code: typeof code === "string" ? code : null };
}

type ErrorReceipt = ReturnType<typeof processError>;
type Exit = {
  pid: number | null;
  code: number | null;
  signal: NodeJS.Signals | null;
  exitObserved: boolean;
  closed: boolean;
  timedOut: boolean;
  spawnError: ErrorReceipt | null;
  streamError: ErrorReceipt | null;
  outputOverflow: boolean;
  outputBytes: number;
  retainedBytes: number;
  forcedPipeClose: boolean;
  signalsSent: NodeJS.Signals[];
  signalErrors: ErrorReceipt[];
};

function capture() {
  let storage = Buffer.alloc(0), used = 0;
  return {
    append(bytes: Buffer, size: number) {
      if (size === 0) return;
      const needed = used + size;
      if (needed > storage.length) {
        const grown = Buffer.alloc(Math.min(outputLimit, Math.max(needed, storage.length * 2, 4096)));
        storage.copy(grown, 0, 0, used);
        storage = grown;
      }
      bytes.copy(storage, used, 0, size);
      used = needed;
    },
    bytes: () => storage.subarray(0, used),
  };
}

async function before<T>(promise: Promise<T>, timeout: number) {
  const timer = new AbortController();
  try { return await Promise.race([promise, delay(timeout, undefined, { signal: timer.signal })]); }
  finally { timer.abort(); }
}

export function startNpmFixtureProcess(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const receipt: Exit = { pid: child.pid ?? null, code: null, signal: null, exitObserved: false, closed: false, timedOut: false,
    spawnError: null, streamError: null, outputOverflow: false, outputBytes: 0, retainedBytes: 0, forcedPipeClose: false, signalsSent: [], signalErrors: [] };
  let spawnFailure: Error | undefined, streamFailure: Error | undefined;
  const terminal = new Promise<"terminal">(done => {
    child.once("exit", (code, signal) => {
      Object.assign(receipt, { code, signal, exitObserved: true });
      done("terminal");
    });
    child.on("error", error => {
      if (receipt.pid !== null) { receipt.signalErrors.push(processError(error)); return; }
      spawnFailure = error;
      receipt.spawnError = processError(error);
      done("terminal");
    });
  });
  const closed = new Promise<true>(done => child.once("close", () => {
    receipt.closed = !receipt.forcedPipeClose && receipt.streamError === null;
    done(true);
  }));
  const stdout = capture(), stderr = capture();
  const overflow = new Promise<"overflow">(done => {
    const receive = (target: ReturnType<typeof capture>) => (bytes: Buffer) => {
      receipt.outputBytes += bytes.length;
      const retained = Math.min(bytes.length, outputLimit - receipt.retainedBytes);
      target.append(bytes, retained);
      receipt.retainedBytes += retained;
      if (retained < bytes.length && !receipt.outputOverflow) {
        receipt.outputOverflow = true;
        done("overflow");
      }
    };
    const streamError = (error: Error) => { streamFailure ??= error; receipt.streamError ??= processError(error); };
    child.stdout.on("data", receive(stdout)).on("error", streamError);
    child.stderr.on("data", receive(stderr)).on("error", streamError);
  });
  const output = () => Buffer.concat([stdout.bytes(), stderr.bytes()], receipt.retainedBytes);
  const tail = (bytes: number) => output().subarray(-bytes).toString("utf8");
  const signalChild = (signal: NodeJS.Signals) => {
    if (receipt.pid === null || receipt.exitObserved) return;
    try { if (child.kill(signal)) receipt.signalsSent.push(signal); }
    catch (error) { receipt.signalErrors.push(processError(error)); }
  };

  let finishing: Promise<void> | undefined;
  const finish = (termDeadline: number) => finishing ??= (async () => {
    if (receipt.pid !== null && !receipt.exitObserved) {
      signalChild("SIGTERM");
      if (!await before(terminal, termDeadline)) {
        receipt.timedOut = true;
        signalChild("SIGKILL");
        await before(terminal, killDeadline);
      }
    }
    if (!await before(closed, pipeDeadline)) {
      receipt.forcedPipeClose = true;
      child.stdout.destroy();
      child.stderr.destroy();
    }
    if (receipt.pid !== null && !receipt.exitObserved) child.unref();
  })();

  const checkCapture = () => {
    if (spawnFailure) throw spawnFailure;
    assert.equal(receipt.outputOverflow, false, "Fixture process output exceeds limit");
    if (streamFailure) throw streamFailure;
  };
  const checkExit = (label: string) => {
    checkCapture();
    assert.equal(receipt.timedOut, false, `${label} exceeded deadline`);
    assert.equal(receipt.exitObserved, true, `${label} exit was not confirmed`);
    assert.equal(receipt.closed, true, `${label} output pipes did not close`);
    assert.equal(receipt.code, 0, tail(1500) || `${label} exited unsuccessfully`);
    assert.equal(receipt.signal, null);
  };

  return {
    receipt, finish, checkCapture, checkExit, tail, output,
    async run(timeout: number) {
      if (await before(Promise.race([terminal, overflow]), timeout) === undefined) receipt.timedOut = true;
      await finish(5_000);
      checkExit("Fixture command");
      return stdout.bytes().toString("utf8");
    },
  };
}
