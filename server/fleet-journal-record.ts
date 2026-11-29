import { assertFleetCommandReplay, createFleetCommandIdentity, parseFleetHostCommand, type FleetHostCommand } from "./fleet-journal.ts";

export type FleetJournalStatus = "queued" | "running" | "recovering" | "succeeded" | "failed" | "cancelled";
export type FleetCheckpointOutcome = "started" | "confirmed" | "unknown" | "failed";
export type FleetJournalErrorCode = "host_busy" | "host_offline" | "identity_conflict" | "health_failed" | "artifact_invalid"
  | "operator_required" | "backup_restore_required" | "execution_failed" | "effect_unknown" | "input_conflict";

export interface FleetCheckpoint {
  sequence: number;
  phase: string;
  workspaceId: string | null;
  outcome: FleetCheckpointOutcome;
  at: string;
  evidenceSha256?: string;
}

export interface FleetJournalRecord {
  version: 1;
  command: FleetHostCommand;
  inputSha256: string;
  status: FleetJournalStatus;
  checkpoints: FleetCheckpoint[];
  errorCode: FleetJournalErrorCode | null;
}

export interface FleetJournalRecovery {
  kind: "unstarted" | "recorded_terminal" | "operator_required" | "needs_observation";
  operationId: string;
  lastConfirmed: FleetCheckpoint | null;
  unresolved: { started: FleetCheckpoint; outcome: FleetCheckpoint | null } | null;
  errorCode: FleetJournalErrorCode | null;
}

const statuses: readonly string[] = ["queued", "running", "recovering", "succeeded", "failed", "cancelled"];
const outcomes: readonly string[] = ["started", "confirmed", "unknown", "failed"];
const errors: readonly string[] = ["host_busy", "host_offline", "identity_conflict", "health_failed", "artifact_invalid",
  "operator_required", "backup_restore_required", "execution_failed", "effect_unknown", "input_conflict"];
const operatorErrors: readonly (FleetJournalErrorCode | null)[] = ["identity_conflict", "artifact_invalid", "operator_required", "backup_restore_required", "input_conflict"];
const conflictSentinel = Symbol();

function invalid(): never { throw new Error("Invalid fleet journal input"); }
function conflict(): never { throw conflictSentinel; }

function boundary<T>(work: () => T): T {
  try { return work(); }
  catch (error) {
    if (error === conflictSentinel) throw new Error("Fleet journal conflict");
    invalid();
  }
}

function object(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length) invalid();
  const owned: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== "string" || !fields.includes(key)) invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
    owned[key] = descriptor.value;
  }
  return owned;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid();
  const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > 10000) invalid();
  if (Reflect.ownKeys(value).length !== length + 1) invalid();
  const owned: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
    owned[index] = descriptor.value;
  }
  return owned;
}

function state(status: unknown, errorCode: unknown): { status: FleetJournalStatus; errorCode: FleetJournalErrorCode | null } {
  if (typeof status !== "string" || !statuses.includes(status)) invalid();
  if (errorCode !== null && (typeof errorCode !== "string" || !errors.includes(errorCode))) invalid();
  if ((status === "recovering" || status === "failed") !== (errorCode !== null)) invalid();
  return { status: status as FleetJournalStatus, errorCode: errorCode as FleetJournalErrorCode | null };
}

function checkpoint(value: unknown, command: FleetHostCommand): FleetCheckpoint {
  const attested = value !== null && typeof value === "object" && Object.hasOwn(value, "evidenceSha256");
  const fields = ["sequence", "phase", "workspaceId", "outcome", "at"];
  const record = object(value, attested ? [...fields, "evidenceSha256"] : fields);
  const { sequence, phase, workspaceId, outcome, at } = record;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 1 || sequence > 10000) invalid();
  if (typeof phase !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(phase)) invalid();
  const targets = command.kind === "remote" ? command.workspaceIds : "workspaceId" in command ? [command.workspaceId] : [];
  if (workspaceId !== null && (typeof workspaceId !== "string" || !targets.includes(workspaceId))) invalid();
  if (typeof outcome !== "string" || !outcomes.includes(outcome)) invalid();
  if (typeof at !== "string" || !/^(?:19[7-9][0-9]|[2-9][0-9]{3})-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)
    || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) invalid();
  const phases = ["diagnostic_network", "diagnostic_unit", "diagnostic_start", "diagnostic_identity"];
  if (phases.includes(phase) || attested) {
    if (command.kind !== "remote" || command.action !== "recover" || !command.recoverySeedSha256 || sequence < 5 || sequence > 12
      || phase !== phases[(sequence - 5) >> 1] || typeof record.evidenceSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(record.evidenceSha256)) invalid();
    return { sequence, phase, workspaceId, outcome: outcome as FleetCheckpointOutcome, at, evidenceSha256: record.evidenceSha256 };
  }
  return { sequence, phase, workspaceId, outcome: outcome as FleetCheckpointOutcome, at };
}

function history(checkpoints: FleetCheckpoint[]): Pick<FleetJournalRecovery, "lastConfirmed" | "unresolved"> {
  let lastConfirmed: FleetCheckpoint | null = null;
  let unresolved: FleetJournalRecovery["unresolved"] = null;
  for (let index = 0; index < checkpoints.length; index++) {
    const current = checkpoints[index]!;
    if (current.sequence !== index + 1 || (index > 0 && current.at < checkpoints[index - 1]!.at)) invalid();
    if (unresolved?.outcome) invalid();
    if (current.outcome === "started") {
      if (unresolved) invalid();
      unresolved = { started: current, outcome: null };
    } else {
      if (!unresolved || current.phase !== unresolved.started.phase || current.workspaceId !== unresolved.started.workspaceId) invalid();
      if (current.outcome === "confirmed") { lastConfirmed = current; unresolved = null; }
      else unresolved.outcome = current;
    }
  }
  return { lastConfirmed, unresolved };
}

function bounded(record: FleetJournalRecord): FleetJournalRecord {
  if (Buffer.byteLength(JSON.stringify(record), "utf8") > 8 * 1024 * 1024) invalid();
  return record;
}

function journal(value: unknown): FleetJournalRecord {
  const record = object(value, ["version", "command", "inputSha256", "status", "checkpoints", "errorCode"]);
  if (record.version !== 1) invalid();
  const identity = assertFleetCommandReplay({ command: record.command, inputSha256: record.inputSha256 }, record.command);
  const command = parseFleetHostCommand(JSON.stringify(identity.command));
  const currentState = state(record.status, record.errorCode);
  const checkpoints = array(record.checkpoints).map((value) => checkpoint(value, command));
  const { unresolved } = history(checkpoints);
  if ((currentState.status === "queued" || currentState.status === "cancelled") && checkpoints.length !== 0) invalid();
  if (["succeeded", "failed"].includes(currentState.status) && unresolved) invalid();
  if (currentState.status === "running" && unresolved?.outcome) invalid();
  if (currentState.status === "recovering" && unresolved?.outcome) {
    const required = unresolved.outcome.outcome === "unknown" ? "effect_unknown" : "execution_failed";
    if (currentState.errorCode !== required) invalid();
  }
  return bounded({ version: 1, command, inputSha256: identity.inputSha256, status: currentState.status, checkpoints, errorCode: currentState.errorCode });
}

function rawValue(raw: unknown): unknown {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 8 * 1024 * 1024) invalid();
  let cursor = 0;
  const whitespace = () => { while (cursor < raw.length && /[\t\n\r ]/.test(raw[cursor]!)) cursor++; };
  const string = (): string => {
    const start = cursor++;
    while (cursor < raw.length) {
      const char = raw[cursor++]!;
      if (char === '"') return JSON.parse(raw.slice(start, cursor)) as string;
      if (char === "\\") cursor++;
    }
    invalid();
  };
  const value = (depth: number): void => {
    whitespace();
    const char = raw[cursor];
    if (char === "{" || char === "[") {
      if (depth >= 32) invalid();
      cursor++; whitespace();
      const closing = char === "{" ? "}" : "]";
      if (raw[cursor] === closing) { cursor++; return; }
      const keys = new Set<string>();
      for (;;) {
        if (char === "{") {
          if (raw[cursor] !== '"') invalid();
          const key = string();
          if (keys.has(key)) invalid();
          keys.add(key); whitespace();
          if (raw[cursor++] !== ":") invalid();
        }
        value(depth + 1); whitespace();
        if (raw[cursor] === closing) { cursor++; return; }
        if (raw[cursor++] !== ",") invalid();
        whitespace();
      }
    }
    if (char === '"') { string(); return; }
    const start = cursor;
    while (cursor < raw.length && !/[\t\n\r ,}\]]/.test(raw[cursor]!)) cursor++;
    if (!/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$/.test(raw.slice(start, cursor))) invalid();
  };
  value(0); whitespace();
  if (cursor !== raw.length) invalid();
  return JSON.parse(raw);
}

export function parseFleetJournalRecord(raw: string): FleetJournalRecord {
  return boundary(() => journal(rawValue(raw)));
}

export function createFleetJournalRecord(command: unknown): FleetJournalRecord {
  return boundary(() => journal({ version: 1, ...createFleetCommandIdentity(command), status: "queued", checkpoints: [], errorCode: null }));
}

export function appendFleetCheckpoint(record: unknown, input: unknown): FleetJournalRecord {
  return boundary(() => {
    const owned = journal(record);
    const next = checkpoint(input, owned.command);
    const previous = owned.checkpoints[next.sequence - 1];
    if (previous) {
      if (previous.phase !== next.phase || previous.workspaceId !== next.workspaceId || previous.outcome !== next.outcome || previous.at !== next.at || previous.evidenceSha256 !== next.evidenceSha256) conflict();
      return owned;
    }
    if (owned.status !== "running" || next.sequence !== owned.checkpoints.length + 1) conflict();
    const tail = owned.checkpoints.at(-1);
    if (tail && next.at < tail.at) conflict();
    if (!tail || tail.outcome === "confirmed") {
      if (next.outcome !== "started") conflict();
    } else if (next.outcome === "started" || next.phase !== tail.phase || next.workspaceId !== tail.workspaceId) conflict();
    owned.checkpoints.push(next);
    if (next.outcome === "unknown" || next.outcome === "failed") {
      owned.status = "recovering";
      owned.errorCode = next.outcome === "unknown" ? "effect_unknown" : "execution_failed";
    }
    return bounded(owned);
  });
}

export function transitionFleetJournal(record: unknown, status: unknown, errorCode: unknown): FleetJournalRecord {
  return boundary(() => {
    const owned = journal(record);
    const next = state(status, errorCode);
    if (owned.status === next.status && owned.errorCode === next.errorCode) return owned;
    const empty = owned.checkpoints.length === 0;
    const resolved = !history(owned.checkpoints).unresolved;
    const allowed = owned.status === "queued" && ["running", "cancelled", "failed"].includes(next.status)
      || owned.status === "running" && (next.status === "recovering" || next.status === "cancelled" && empty
        || ["succeeded", "failed"].includes(next.status) && resolved);
    if (!allowed) conflict();
    return bounded({ ...owned, status: next.status, errorCode: next.errorCode });
  });
}

export function serializeFleetJournalRecord(record: unknown): string {
  return boundary(() => JSON.stringify(journal(record)));
}

export function classifyFleetJournalRecovery(record: unknown): FleetJournalRecovery {
  return boundary(() => {
    const owned = journal(record);
    const observed = history(owned.checkpoints);
    const kind = owned.status === "queued" ? "unstarted"
      : owned.status === "succeeded" || owned.status === "cancelled" ? "recorded_terminal"
      : owned.status === "failed" || owned.status === "recovering" && operatorErrors.includes(owned.errorCode) ? "operator_required"
      : "needs_observation";
    return { kind, operationId: owned.command.operationId, lastConfirmed: observed.lastConfirmed ? { ...observed.lastConfirmed } : null,
      unresolved: observed.unresolved ? { started: { ...observed.unresolved.started }, outcome: observed.unresolved.outcome ? { ...observed.unresolved.outcome } : null } : null,
      errorCode: owned.errorCode };
  });
}
