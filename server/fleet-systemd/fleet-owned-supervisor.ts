import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fleetOwnedWorkerMessage } from "./fleet-owned-worker-protocol.ts";

type Reason = "retirement_required" | "worker_unavailable" | "worker_failed" | "startup_timeout" | "predecessor_unknown"
  | "shutdown_requested" | "arguments_not_supported";
type Refused = { status: "unavailable"; reason: Reason };
type Started = { status: "ready"; generation: number } | Refused;
type Stopped = { status: "stopped" } | Refused;
type Event = { sequence: number; generation: number; event: string; at: string; pid: number | null; exitCode?: number | null; signal?: NodeJS.Signals | null };
type Owned = { child: ChildProcess; generation: number; ready: boolean; stopping: boolean; exited: boolean; closeSeen: boolean; closed: boolean; ipcClosed: boolean;
  stdoutClosed: boolean; stderrClosed: boolean; resolveStart: (result: Started) => void; started: Promise<Started>;
  joined: Promise<void>; resolveJoined: () => void; startupTimer?: ReturnType<typeof setTimeout>; stop?: Promise<Stopped> };
const startupMs = 2000, gracefulMs = 12_000, terminateMs = 1000, joinMs = 2000;
const unavailable = (reason: Reason): Refused => ({ status: "unavailable", reason });
const worker = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./fleet-owned-worker.ts" : "./fleet-owned-worker.js", import.meta.url));
let owned: Owned | undefined, pendingStart: Promise<Started> | undefined, pendingStop: Promise<Stopped> | undefined;
let blocked: Reason | null = null, generation = 0, sequence = 0;
const events: Event[] = [];
const record = (owner: Owned, event: string, termination: { exitCode: number | null; signal: NodeJS.Signals | null } | Record<string, never> = {}) => {
  events.push({ sequence: ++sequence, generation: owner.generation, event, at: process.hrtime.bigint().toString(), pid: owner.child.pid ?? null, ...termination });
  if (events.length > 128) events.shift();
};

function completeJoin(owner: Owned) {
  if (owner.closed || !owner.closeSeen || (!owner.exited && owner.child.pid !== undefined) || !owner.stdoutClosed || !owner.stderrClosed || !owner.ipcClosed) return;
  owner.closed = true;
  clearTimeout(owner.startupTimer);
  record(owner, "joined");
  owner.resolveJoined();
}

function terminate(owner: Owned): Promise<Stopped> {
  if (owner.stop) return owner.stop;
  owner.stopping = true;
  clearTimeout(owner.startupTimer);
  record(owner, "shutdown_requested");
  if (!blocked) owner.resolveStart(unavailable("shutdown_requested"));
  let grace: ReturnType<typeof setTimeout>, force: ReturnType<typeof setTimeout>, deadline: ReturnType<typeof setTimeout>;
  const signal = (value: "SIGTERM" | "SIGKILL") => {
    if (owner.exited || owner.closed || owner.child.exitCode !== null || owner.child.signalCode !== null) return;
    record(owner, value);
    try { if (!owner.child.kill(value)) blocked ??= "worker_failed"; }
    catch { blocked ??= "worker_failed"; }
  };
  owner.stop = new Promise<Stopped>(resolve => {
    const finish = (result: Stopped) => { clearTimeout(grace); clearTimeout(force); clearTimeout(deadline); resolve(result); };
    owner.joined.then(() => finish({ status: "stopped" }));
    grace = setTimeout(() => signal("SIGTERM"), gracefulMs);
    force = setTimeout(() => signal("SIGKILL"), gracefulMs + terminateMs);
    deadline = setTimeout(() => {
      blocked = "predecessor_unknown";
      record(owner, "join_timeout");
      finish(unavailable(blocked));
    }, gracefulMs + terminateMs + joinMs);
    if (owner.child.connected) {
      try { owner.child.send({ type: "shutdown" }, error => { if (error && !owner.closed) blocked ??= "worker_failed"; }); }
      catch { blocked ??= "worker_failed"; }
    }
  });
  const stopped = owner.stop;
  pendingStop = stopped;
  stopped.then(() => {
    if (owned === owner && owner.closed) owned = undefined;
    if (pendingStop === stopped) pendingStop = undefined;
    if (pendingStart === owner.started) pendingStart = undefined;
  });
  return stopped;
}

function refuse(owner: Owned, reason: Reason) {
  blocked ??= reason;
  record(owner, "refused");
  const result = unavailable(blocked);
  terminate(owner).then(stopped => owner.resolveStart(stopped.status === "stopped" ? result : stopped));
}

function launch(): Promise<Started> {
  let resolveStart!: (result: Started) => void, resolveJoined!: () => void;
  const started = new Promise<Started>(resolve => { resolveStart = resolve; });
  const joined = new Promise<void>(resolve => { resolveJoined = resolve; });
  const child = spawn(process.execPath, [worker], { env: { LANG: "C" }, stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json" });
  const owner: Owned = { child, generation: ++generation, ready: false, stopping: false, exited: false, closeSeen: false, closed: false, ipcClosed: !child.connected,
    stdoutClosed: false, stderrClosed: false, resolveStart, started, joined, resolveJoined };
  owned = owner;
  pendingStart = started;
  record(owner, "spawned");
  for (const [pipe, name] of [[child.stdout!, "stdout"], [child.stderr!, "stderr"]] as const) {
    pipe.resume();
    pipe.once("close", () => {
      if (name === "stdout") owner.stdoutClosed = true; else owner.stderrClosed = true;
      record(owner, `${name}_closed`); completeJoin(owner);
    });
    pipe.on("error", () => refuse(owner, "worker_failed"));
  }
  child.on("message", value => {
    const message = fleetOwnedWorkerMessage(value);
    if (!message) { refuse(owner, "worker_failed"); return; }
    if (message.type === "refused") { refuse(owner, message.reason); return; }
    if (message.type === "drained") {
      if (!owner.stopping) refuse(owner, "worker_failed");
      else record(owner, "drained");
      return;
    }
    if (owner.ready || owner.stopping) { if (!owner.stopping) refuse(owner, "worker_failed"); return; }
    owner.ready = true;
    clearTimeout(owner.startupTimer);
    record(owner, "ready");
    owner.resolveStart({ status: "ready", generation: owner.generation });
  });
  child.once("disconnect", () => {
    owner.ipcClosed = true; record(owner, "ipc_disconnected");
    if (!owner.stopping) refuse(owner, "worker_failed");
    completeJoin(owner);
  });
  child.on("error", () => refuse(owner, "worker_failed"));
  child.once("exit", (exitCode, signal) => { owner.exited = true; record(owner, "exit", { exitCode, signal }); if (!owner.stopping) refuse(owner, "worker_failed"); });
  child.once("close", (exitCode, signal) => {
    owner.closeSeen = true;
    record(owner, "child_closed", { exitCode, signal });
    completeJoin(owner);
  });
  owner.startupTimer = setTimeout(() => refuse(owner, "startup_timeout"), startupMs);
  return started;
}

export const fleetOwnedSupervisor = Object.freeze({
  start(): Promise<Started> {
    if (arguments.length) return Promise.resolve(unavailable("arguments_not_supported"));
    if (blocked) return Promise.resolve(unavailable(blocked));
    if (pendingStop) return pendingStop.then(result => result.status === "stopped" ? fleetOwnedSupervisor.start() : result);
    if (pendingStart) return pendingStart;
    if (owned) return Promise.resolve(unavailable("predecessor_unknown"));
    return launch();
  },
  shutdown(): Promise<Stopped> {
    if (arguments.length) return Promise.resolve(unavailable("arguments_not_supported"));
    if (pendingStop) return pendingStop;
    if (!owned || owned.closed) return Promise.resolve({ status: "stopped" });
    return terminate(owned);
  },
  inspect() {
    return Object.freeze({ phase: !owned || owned.closed ? "stopped" : owned.stopping ? "stopping" : owned.ready ? "ready" : "starting",
      generation, reason: blocked, events: Object.freeze(events.map(event => Object.freeze({ ...event }))) });
  },
});
