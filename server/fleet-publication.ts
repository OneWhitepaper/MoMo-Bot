import { validDiagnosticRecoveryPrefix } from "./fleet-diagnostic-prefix.ts";
import { createHash } from "node:crypto";
import { types } from "node:util";
import {
  appendFleetCheckpoint,
  createFleetJournalRecord,
  parseFleetJournalRecord,
  serializeFleetJournalRecord,
  transitionFleetJournal,
  type FleetJournalRecord,
} from "./fleet-journal-record.ts";
import { createFleetRegistryMetadataClaim, createFleetRegistryPendingRecoveryClaim, type FleetRegistryMetadataClaim, type FleetRegistryRevisionDigest } from "./fleet-registry-claim.ts";

export interface FleetPublicationEnvelope {
  storageVersion: 1;
  record: FleetJournalRecord;
  publication: {
    phase: "prepared" | "claimed" | "finalizing" | "committed";
    base: FleetRegistryRevisionDigest;
    claim: FleetRegistryRevisionDigest;
    final: FleetRegistryRevisionDigest | null;
    outcome: "succeeded" | "blocked" | null;
    source: { operationId: string; storageSha256: string } | null;
  };
}

export interface FleetPreparedPublication {
  envelope: FleetPublicationEnvelope;
  claim: FleetRegistryMetadataClaim;
}

const maximumRecordBytes = 8 * 1024 * 1024;
const maximumPublicationBytes = 4 * 1024;
const maximumEnvelopeBytes = maximumRecordBytes + 8 * 1024;
const conflictSentinel = Symbol();
const unsupportedSentinel = Symbol();
const digestPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const acceptedErrors = new Set(["Invalid fleet journal input", "Fleet journal conflict", "Invalid fleet command input", "Fleet command identity conflict",
  "Invalid fleet registry input", "Invalid fleet registry claim input", "Fleet registry claim conflict", "Unsupported fleet registry claim action"]);
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const bufferGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")!.get!;
const offsetGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteOffset")!.get!;
const lengthGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
const resizableGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")!.get!;

function invalid(): never { throw new Error("Invalid fleet publication input"); }

function boundary<T>(work: () => T): T {
  try { return work(); }
  catch (error) {
    if (error === conflictSentinel) throw new Error("Fleet publication conflict");
    if (error === unsupportedSentinel) throw new Error("Unsupported fleet publication action");
    if (!types.isProxy(error) && types.isNativeError(error)) {
      const descriptor = Object.getOwnPropertyDescriptor(error, "message");
      if (descriptor && "value" in descriptor && typeof descriptor.value === "string" && acceptedErrors.has(descriptor.value)) throw new Error(descriptor.value);
    }
    invalid();
  }
}

function ownedData(input: unknown): unknown {
  const ancestors = new Set<object>();
  let nodes = 0;
  const copy = (value: unknown, depth: number): unknown => {
    if (++nodes > 100000) invalid();
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
    if (!value || typeof value !== "object" || types.isProxy(value) || depth > 33 || ancestors.has(value)) invalid();
    ancestors.add(value);
    let result: unknown;
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) invalid();
      const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > 10000 || Reflect.ownKeys(value).length !== length + 1) invalid();
      const array: unknown[] = [];
      for (let index = 0; index < length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
        array.push(copy(descriptor.value, depth + 1));
      }
      result = array;
    } else {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) invalid();
      const record: Record<string, unknown> = Object.create(null);
      for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== "string" || !descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
        record[key] = copy(descriptor.value, depth + 1);
      }
      result = record;
    }
    ancestors.delete(value);
    return result;
  };
  return copy(input, 1);
}

function shape(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).length !== fields.length || fields.some((key) => !Object.hasOwn(record, key))) invalid();
  return record;
}

function digest(value: unknown): string {
  if (typeof value !== "string" || !digestPattern.test(value)) invalid();
  return value;
}

function revisionDigest(value: unknown): FleetRegistryRevisionDigest {
  const record = shape(value, ["revision", "sha256"]);
  if (typeof record.revision !== "number" || !Number.isSafeInteger(record.revision) || record.revision < 0) invalid();
  return { revision: record.revision, sha256: digest(record.sha256) };
}

function envelopeData(input: unknown, recordRaw?: string): FleetPublicationEnvelope {
  const outer = shape(ownedData(input), ["storageVersion", "record", "publication"]);
  if (outer.storageVersion !== 1) invalid();
  const record = parseFleetJournalRecord(recordRaw ?? serializeFleetJournalRecord(outer.record));
  const data = shape(outer.publication, ["phase", "base", "claim", "final", "outcome", "source"]);
  const base = revisionDigest(data.base), claim = revisionDigest(data.claim);
  const final = data.final === null ? null : revisionDigest(data.final);
  if (base.revision !== record.command.expectedRevision || base.revision > Number.MAX_SAFE_INTEGER - 2 || claim.revision !== base.revision + 1
    || (final !== null && final.revision !== claim.revision + 1)) invalid();
  const recovery = record.command.kind === "remote" && (record.command.action === "recover" || record.command.action === "rollback");
  let source: FleetPublicationEnvelope["publication"]["source"] = null;
  if (data.source !== null) {
    const item = shape(data.source, ["operationId", "storageSha256"]);
    if (typeof item.operationId !== "string" || !uuidPattern.test(item.operationId)) invalid();
    source = { operationId: item.operationId, storageSha256: digest(item.storageSha256) };
  }
  if (recovery) {
    if (!source || !("sourceOperationId" in record.command) || source.operationId !== record.command.sourceOperationId) invalid();
  } else if (source !== null) invalid();
  const phase = data.phase;
  const outcome = data.outcome;
  if (phase === "prepared") {
    if (record.status !== "queued" || record.checkpoints.length !== 0 || record.errorCode !== null || final !== null || outcome !== null) invalid();
  } else if (phase === "claimed") {
    if ((record.status !== "running" && record.status !== "recovering") || final !== null || outcome !== null) invalid();
  } else if (phase === "finalizing" || phase === "committed") {
    if (final === null || (outcome !== "succeeded" && outcome !== "blocked")) invalid();
    if (outcome === "succeeded" ? record.status !== "succeeded" : record.status !== "failed" && record.status !== "recovering") invalid();
  } else invalid();
  if (outcome !== null && outcome !== "succeeded" && outcome !== "blocked") invalid();
  const result: FleetPublicationEnvelope = { storageVersion: 1, record, publication: { phase, base, claim, final, outcome, source } };
  compactText(result);
  return result;
}

function compactText(value: FleetPublicationEnvelope): string {
  const record = serializeFleetJournalRecord(value.record);
  const publication = JSON.stringify(value.publication);
  const raw = `{"storageVersion":1,"record":${record},"publication":${publication}}`;
  if (Buffer.byteLength(record, "utf8") > maximumRecordBytes || Buffer.byteLength(publication, "utf8") > maximumPublicationBytes
    || Buffer.byteLength(raw, "utf8") > maximumEnvelopeBytes) invalid();
  return raw;
}

function inputText(input: Uint8Array): string {
  if (types.isProxy(input) || !types.isUint8Array(input)) invalid();
  const buffer = bufferGetter.call(input) as ArrayBuffer;
  if (types.isSharedArrayBuffer(buffer) || resizableGetter.call(buffer)) invalid();
  const offset = offsetGetter.call(input) as number, length = lengthGetter.call(input) as number;
  if (length > maximumEnvelopeBytes) invalid();
  const view = new Uint8Array(buffer, offset, length);
  const snapshot = new Uint8Array(length);
  Uint8Array.prototype.set.call(snapshot, view);
  if (snapshot[0] === 0xef && snapshot[1] === 0xbb && snapshot[2] === 0xbf) invalid();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(snapshot);
}

function scanRaw(raw: string): { value: unknown; recordRaw: string } {
  let cursor = 0;
  let recordRaw: string | undefined;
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
      if (depth > 33) invalid();
      cursor++; whitespace();
      const closing = char === "{" ? "}" : "]";
      if (raw[cursor] === closing) { cursor++; return; }
      const keys = new Set<string>();
      for (;;) {
        let key: string | undefined;
        if (char === "{") {
          if (raw[cursor] !== '"') invalid();
          key = string();
          if (keys.has(key)) invalid();
          keys.add(key); whitespace();
          if (raw[cursor++] !== ":") invalid();
        }
        const start = cursor;
        value(depth + 1); whitespace();
        if (depth === 1 && (key === "record" || key === "publication")) {
          const span = raw.slice(start, cursor);
          if (Buffer.byteLength(span, "utf8") > (key === "record" ? maximumRecordBytes : maximumPublicationBytes)) invalid();
          if (key === "record") recordRaw = span;
        }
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
  value(1); whitespace();
  if (cursor !== raw.length || recordRaw === undefined) invalid();
  return { value: JSON.parse(raw), recordRaw };
}

function supported(value: FleetPublicationEnvelope): void {
  const command = value.record.command;
  if (value.publication.source !== null || !(command.kind === "remote" && (command.action === "suspend" || command.action === "retain" || command.action === "provision")
    || command.kind === "maintenance" && (command.action === "users" || command.action === "providers"))) throw unsupportedSentinel;
}

export function parseFleetPublication(raw: Uint8Array): FleetPublicationEnvelope {
  return boundary(() => {
    const input = scanRaw(inputText(raw));
    return envelopeData(input.value, input.recordRaw);
  });
}

export function serializeFleetPublication(envelope: unknown): string {
  return boundary(() => compactText(envelopeData(envelope)));
}

export function createPreparedFleetPublication(baseRegistryRaw: string, command: unknown): FleetPreparedPublication {
  return boundary(() => {
    const record = createFleetJournalRecord(ownedData(command));
    const claim = createFleetRegistryMetadataClaim(baseRegistryRaw, record.command);
    const envelope = envelopeData({ storageVersion: 1, record, publication: { phase: "prepared", base: claim.base, claim: claim.claim,
      final: null, outcome: null, source: null } });
    return { envelope, claim };
  });
}

export function claimPreparedFleetPublication(envelope: unknown): FleetPublicationEnvelope {
  return boundary(() => {
    const owned = envelopeData(envelope);
    supported(owned);
    if (owned.publication.phase === "claimed") return owned;
    if (owned.publication.phase !== "prepared") throw conflictSentinel;
    owned.record = transitionFleetJournal(owned.record, "running", null);
    owned.publication.phase = "claimed";
    return envelopeData(owned);
  });
}

export function appendFleetPublicationCheckpoint(envelope: unknown, checkpoint: unknown): FleetPublicationEnvelope {
  return boundary(() => {
    const owned = envelopeData(envelope);
    supported(owned);
    if (owned.publication.phase !== "claimed") throw conflictSentinel;
    owned.record = appendFleetCheckpoint(owned.record, ownedData(checkpoint));
    return envelopeData(owned);
  });
}

function pendingRecovery(value: FleetPublicationEnvelope): void {
  const command = value.record.command;
  if (command.kind !== "remote" || command.action !== "recover" || !command.sourceObservationSha256 || command.expectedRevision !== 2
    || command.workspaceIds.length !== 1 || value.publication.source === null || value.publication.base.revision !== 2
    || value.publication.claim.revision !== 3 || value.publication.final !== null || value.publication.outcome !== null) throw unsupportedSentinel;
}

function pendingProvisionSource(source: FleetPublicationEnvelope): void {
  const command = source.record.command;
  if (command.kind !== "remote" || command.action !== "provision" || command.expectedRevision !== 1 || source.publication.phase !== "claimed"
    || source.publication.source !== null || source.publication.final !== null || source.publication.outcome !== null) throw conflictSentinel;
  if (source.record.checkpoints.length > 2 || source.record.checkpoints.some((checkpoint, index) => checkpoint.phase !== "provision_private_assets"
    || checkpoint.workspaceId !== command.workspaceIds[0] || (index === 0 ? checkpoint.outcome !== "started" : checkpoint.outcome !== "confirmed" && checkpoint.outcome !== "unknown"))) throw conflictSentinel;
  let expected = transitionFleetJournal(createFleetJournalRecord(command), "running", null);
  for (const checkpoint of source.record.checkpoints) expected = appendFleetCheckpoint(expected, checkpoint);
  if (serializeFleetJournalRecord(source.record) !== serializeFleetJournalRecord(expected)) throw conflictSentinel;
}

export function validateFleetPendingProvisionSource(envelope: unknown): FleetPublicationEnvelope {
  return boundary(() => {
    const source = envelopeData(envelope);
    pendingProvisionSource(source);
    return source;
  });
}

export function createPreparedFleetPendingRecoveryPublication(baseRegistryRaw: string, sourceRaw: Uint8Array, command: unknown, observationSha256: string): FleetPreparedPublication {
  return boundary(() => {
    const sourceText = inputText(sourceRaw), input = scanRaw(sourceText), source = envelopeData(input.value, input.recordRaw);
    pendingProvisionSource(source);
    const original = source.record.command, record = createFleetJournalRecord(ownedData(command)), recovery = record.command;
    if (recovery.kind !== "remote" || recovery.action !== "recover" || recovery.sourceOperationId !== original.operationId
      || recovery.sourceObservationSha256 !== digest(observationSha256)) throw conflictSentinel;
    const claim = createFleetRegistryPendingRecoveryClaim(baseRegistryRaw, original, recovery);
    if (source.publication.base.revision !== 1 || source.publication.claim.revision !== 2
      || claim.base.sha256 !== source.publication.claim.sha256) throw conflictSentinel;
    const envelope = envelopeData({ storageVersion: 1, record, publication: { phase: "prepared", base: claim.base, claim: claim.claim,
      final: null, outcome: null, source: { operationId: original.operationId, storageSha256: createHash("sha256").update(sourceText, "utf8").digest("hex") } } });
    pendingRecovery(envelope);
    return { envelope, claim };
  });
}

export function claimPreparedFleetPendingRecoveryPublication(envelope: unknown): FleetPublicationEnvelope {
  return boundary(() => {
    const owned = envelopeData(envelope);
    pendingRecovery(owned);
    if (owned.publication.phase === "claimed") return owned;
    if (owned.publication.phase !== "prepared") throw conflictSentinel;
    owned.record = transitionFleetJournal(owned.record, "running", null);
    owned.publication.phase = "claimed";
    return envelopeData(owned);
  });
}

export function appendFleetPendingRecoveryCheckpoint(envelope: unknown, checkpoint: unknown): FleetPublicationEnvelope {
  return boundary(() => {
    const owned = envelopeData(envelope);
    pendingRecovery(owned);
    if (owned.publication.phase !== "claimed") throw conflictSentinel;
    const next = appendFleetCheckpoint(owned.record, ownedData(checkpoint));
    if (next.command.kind !== "remote") throw unsupportedSentinel;
    const workspaceId = next.command.workspaceIds[0];
    if (!workspaceId || !validDiagnosticRecoveryPrefix(next.checkpoints, workspaceId,
      next.command.action === "recover" && Boolean(next.command.recoverySeedSha256))) throw conflictSentinel;
    owned.record = next;
    return envelopeData(owned);
  });
}
