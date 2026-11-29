import { types } from "node:util";
import { finalizeFleetStoreRetention } from "./fleet-store-retention.ts";
import { parseFleetBootstrap } from "./fleet-bootstrap.ts";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { parseFleetRegistryV2 } from "./fleet-registry.ts";
import { analyzeFleetPublicationHistory } from "./fleet-publication-history.ts";
import { appendFleetPublicationCheckpoint, claimPreparedFleetPublication, createPreparedFleetPublication, parseFleetPublication,
  serializeFleetPublication, type FleetPublicationEnvelope } from "./fleet-publication.ts";

export interface FleetStoreOwnerNative {
  snapshot(): unknown;
  synchronize(): void;
  replaceRegistry(expected: Buffer, next: Buffer): void;
  replaceJob(operationId: string, expected: Buffer | null, next: Buffer): void;
  close(): void;
}

/** A failed metadata session revokes its own access; the executor releases the native lock after transport shutdown. */
export function retainFleetStoreOwner(owner: FleetStoreOwnerNative) {
  let revoked = false, released = false;
  const current = () => { if (revoked) throw unavailable("session_closed"); return owner; };
  const borrowed: FleetStoreOwnerNative = {
    snapshot: () => current().snapshot(), synchronize: () => current().synchronize(),
    replaceRegistry: (expected, next) => current().replaceRegistry(expected, next),
    replaceJob: (id, expected, next) => current().replaceJob(id, expected, next),
    close() { revoked = true; },
  };
  return { borrowed, close() { if (!released) { revoked = true; released = true; owner.close(); } } };
}

export interface FleetStoreSnapshot { current: Buffer; bootstrap: Buffer; jobs: Map<string, Buffer> }
const mib = 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const bytePrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (base: object, key: string) => Object.getOwnPropertyDescriptor(base, key)!.get!;
const backing = getter(bytePrototype, "buffer"), offset = getter(bytePrototype, "byteOffset"), size = getter(bytePrototype, "byteLength");
const resizable = getter(ArrayBuffer.prototype, "resizable"), detached = getter(ArrayBuffer.prototype, "detached");
const unavailable = (code: string) => Object.assign(new Error("Fleet store session unavailable"), { code });

function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value)) throw unavailable("invalid_snapshot");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw unavailable("invalid_snapshot");
  const result: Record<string, unknown> = Object.create(null);
  const keys = Reflect.ownKeys(value);
  if (keys.length !== names.length) throw unavailable("invalid_snapshot");
  for (const name of keys) {
    if (typeof name !== "string" || !names.includes(name)) throw unavailable("invalid_snapshot");
    const field = Object.getOwnPropertyDescriptor(value, name);
    if (!field?.enumerable || !("value" in field)) throw unavailable("invalid_snapshot");
    result[name] = field.value;
  }
  return result;
}

function bytes(value: unknown, maximum: number): Buffer {
  if (types.isProxy(value) || !types.isUint8Array(value)) throw unavailable("invalid_snapshot");
  const array = backing.call(value) as ArrayBuffer;
  const length = size.call(value) as number;
  if (!types.isArrayBuffer(array) || resizable.call(array) || detached.call(array) || length === 0 || length > maximum) throw unavailable("invalid_snapshot");
  return Buffer.from(new Uint8Array(array, offset.call(value) as number, length));
}

export function copyFleetStoreSnapshot(input: unknown): FleetStoreSnapshot {
  const raw = fields(input, ["current", "bootstrap", "jobs"]);
  if (!Array.isArray(raw.jobs) || types.isProxy(raw.jobs) || Object.getPrototypeOf(raw.jobs) !== Array.prototype) throw unavailable("invalid_snapshot");
  const length: unknown = Object.getOwnPropertyDescriptor(raw.jobs, "length")?.value;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length > 10000 || Reflect.ownKeys(raw.jobs).length !== length + 1) throw unavailable("invalid_snapshot");
  const jobs = new Map<string, Buffer>();
  let remaining = 64 * mib;
  for (let index = 0; index < length; index++) {
    const field = Object.getOwnPropertyDescriptor(raw.jobs, String(index));
    if (!field?.enumerable || !("value" in field)) throw unavailable("invalid_snapshot");
    const item = fields(field.value, ["operationId", "bytes"]);
    if (typeof item.operationId !== "string" || !uuid.test(item.operationId) || jobs.has(item.operationId)) throw unavailable("invalid_snapshot");
    const content = bytes(item.bytes, Math.min(remaining, 8 * mib + 8192));
    remaining -= content.byteLength;
    if (parseFleetPublication(content).record.command.operationId !== item.operationId) throw unavailable("identity_conflict");
    jobs.set(item.operationId, content);
  }
  return { current: bytes(raw.current, 8 * mib), bootstrap: bytes(raw.bootstrap, 24 * mib), jobs };
}

export function sameFleetStoreSnapshot(left: FleetStoreSnapshot, right: FleetStoreSnapshot): boolean {
  return left.current.equals(right.current) && left.bootstrap.equals(right.bootstrap) && left.jobs.size === right.jobs.size
    && [...left.jobs].every(([id, content]) => right.jobs.get(id)?.equals(content));
}

function closed(image: FleetStoreSnapshot): void {
  const bootstrap = parseFleetBootstrap(image.bootstrap);
  if (bootstrap.phase !== "committed") throw unavailable("bootstrap_uncommitted");
  const history = analyzeFleetPublicationHistory({ current: image.current, genesis: bootstrap.genesis,
    jobs: [...image.jobs].map(([operationId, bytes]) => ({ operationId, bytes })) });
  if (history.classification !== "closed") throw unavailable("recovery_required");
}

function text(value: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
}

export function adoptFleetStoreSession(native: FleetStoreOwnerNative) {
  let image: FleetStoreSnapshot;
  let ended = false;
  const bases = new Map<string, Buffer>();
  const close = () => {
    if (ended) return;
    ended = true;
    native.close();
  };
  const active = () => { if (ended) throw unavailable("session_closed"); };
  const measured = () => {
    try {
      const actual = copyFleetStoreSnapshot(native.snapshot());
      if (!sameFleetStoreSnapshot(image, actual)) throw unavailable("store_changed");
    } catch (error) {
      try { close(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Fleet store session cleanup failed"); }
      throw error;
    }
  };
  const effect = (work: () => void) => {
    active();
    try { measured(); work(); measured(); }
    catch (error) {
      try { close(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Fleet store session cleanup failed"); }
      throw unavailable("write_uncertain");
    }
  };
  try {
    image = copyFleetStoreSnapshot(native.snapshot());
    closed(image);
    native.synchronize();
    measured();
  } catch (error) {
    try { close(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Fleet store session cleanup failed"); }
    throw error;
  }
  const writeJob = (operationId: string, content: Buffer) => effect(() => {
    native.replaceJob(operationId, image.jobs.get(operationId) ?? null, content);
    image.jobs.set(operationId, Buffer.from(content));
  });
  const publication = (operationId: string): FleetPublicationEnvelope | null => {
    active();
    if (!uuid.test(operationId)) throw unavailable("invalid_operation");
    const content = image.jobs.get(operationId);
    return content ? parseFleetPublication(content) : null;
  };
  return Object.freeze({
    close,
    read(operationId: string): FleetPublicationEnvelope | null { active(); measured(); return publication(operationId); },
    identity() {
      active(); measured();
      const registry = parseFleetRegistryV2(text(image.current));
      return { hostId: registry.hostId, generation: registry.generation, domain: registry.domain };
    },
    reservationFor(operationId: string) {
      active(); measured();
      const entry = publication(operationId), command = entry?.record.command;
      if (!entry || entry.publication.phase !== "claimed" || !command || command.kind !== "remote" || command.action !== "provision") throw unavailable("reservation_unavailable");
      const registry = parseFleetRegistryV2(text(image.current)), row = registry.workspaces[command.workspaceSlug];
      if (registry.recoveryRequiredJobId !== operationId || registry.hostId !== command.hostId || registry.generation !== command.generation
        || registry.revision !== entry.publication.claim.revision || !row || row.activeJobId !== operationId || row.status !== "provisioning"
        || row.accountCreated !== false || row.createdAt !== command.createdAt || row.reservation.workspaceId !== command.workspaceIds[0]) throw unavailable("reservation_unavailable");
      return { reservation: { ...row.reservation }, base: { ...entry.publication.base }, claim: { ...entry.publication.claim }, commandSha256: entry.record.inputSha256 };
    },
    claim(input: unknown): FleetPublicationEnvelope {
      active();
      const identity = createFleetCommandIdentity(input), id = identity.command.operationId;
      const previous = publication(id);
      if (previous) {
        if (previous.record.inputSha256 !== identity.inputSha256) throw unavailable("operation_conflict");
        measured();
        return previous;
      }
      closed(image);
      const prepared = createPreparedFleetPublication(text(image.current), identity.command);
      bases.set(id, Buffer.from(image.current));
      writeJob(id, Buffer.from(serializeFleetPublication(prepared.envelope)));
      effect(() => {
        const next = Buffer.from(prepared.claim.bytes);
        native.replaceRegistry(image.current, next);
        image.current = next;
      });
      const claimed = claimPreparedFleetPublication(prepared.envelope);
      writeJob(id, Buffer.from(serializeFleetPublication(claimed)));
      return claimed;
    },
    finishRetention(operationId: string): FleetPublicationEnvelope {
      const current = publication(operationId);
      if (!current) throw unavailable("operation_missing");
      if (current.publication.phase === "committed" && current.publication.outcome === "succeeded"
        && current.record.command.kind === "remote" && current.record.command.action === "retain") {
        measured();
        return current;
      }
      const base = bases.get(operationId);
      if (!base) throw unavailable("recovery_required");
      const final = finalizeFleetStoreRetention(base, image.jobs.get(operationId)!);
      writeJob(operationId, final.finalizing);
      effect(() => {
        native.replaceRegistry(image.current, final.finalRegistry);
        image.current = final.finalRegistry;
      });
      writeJob(operationId, final.committed);
      closed(image);
      return parseFleetPublication(final.committed);
    },
    checkpoint(operationId: string, input: unknown): FleetPublicationEnvelope {
      const previous = publication(operationId);
      if (!previous) throw unavailable("operation_missing");
      const next = appendFleetPublicationCheckpoint(previous, input);
      const content = Buffer.from(serializeFleetPublication(next));
      if (!content.equals(image.jobs.get(operationId)!)) writeJob(operationId, content);
      else { active(); measured(); }
      return next;
    },
  });
}

export function openFleetStoreSession(): { status: "unavailable"; reason: "retirement_required" | "arguments_not_supported" } {
  return { status: "unavailable", reason: arguments.length === 0 ? "retirement_required" : "arguments_not_supported" };
}
