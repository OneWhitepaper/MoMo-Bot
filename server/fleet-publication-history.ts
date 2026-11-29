import { createHash } from "node:crypto";
import { types } from "node:util";
import { parseFleetPublication, type FleetPublicationEnvelope } from "./fleet-publication.ts";
import { inspectFleetRegistryImport, parseFleetRegistryV2, type FleetRegistryWorkspace } from "./fleet-registry.ts";
import { createFleetRegistryMetadataClaim, type FleetRegistryRevisionDigest as Vertex } from "./fleet-registry-claim.ts";

export interface FleetPublicationHistoryInput {
  current?: Uint8Array | null;
  genesis?: Uint8Array | null;
  jobs: readonly { operationId: string; bytes: Uint8Array }[];
}

type Publication = FleetPublicationEnvelope["publication"];
type Position = "base" | "claim" | "final";
type Conflict = "input_limit" | "invalid_registry" | "invalid_publication" | "identity_mismatch" | "unsupported_action"
  | "missing_target" | "ordinary_lifecycle" | "duplicate_id" | "unknown_source" | "source_digest" | "scope_mismatch"
  | "sibling" | "cycle" | "source_vertex" | "fork" | "gap" | "unresolved_predecessor" | "leaf_vertex" | "pointer_profile";
interface Job {
  operationId: string;
  storageSha256: string;
  scope: string[];
  recordStatus: FleetPublicationEnvelope["record"]["status"];
  publication: Publication;
}
interface Cut {
  sourceId: string;
  childId: string;
  storageSha256: string;
  through: Position;
  vertex: Vertex;
  baseOwnerAtChild: string | null;
  discarded: Vertex[];
}
interface Episode {
  chain: string[];
  cuts: Cut[];
  coveredSourceIds: string[];
}
interface Tail {
  episodes: Episode[];
  frozenSourceIds: string[];
  leaf: Job;
}
type Observation = { position: Position | "genesis"; vertex: Vertex; pointerOwner: string | null; activeWorkspaceIds: string[] };
export type FleetPublicationHistory =
  | { classification: "blocked"; reason: Conflict; tail?: Tail }
  | { classification: "uninitialized"; reason: "missing_registry" | "missing_genesis" | "legacy_registry" | "invalid_genesis" | "disconnected_origin" }
  | { classification: "closed"; reason: "genesis_only"; observed: Observation }
  | (Tail & { classification: "unresolved"; reason: "pending_leaf"; observed: Observation })
  | (Tail & { classification: "closed"; reason: "successful_leaf"; observed: Observation });

const mib = 1024 * 1024;
const limit = Symbol();
const bytePrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (base: object, key: string) => Object.getOwnPropertyDescriptor(base, key)!.get!;
const bufferOf = getter(bytePrototype, "buffer"), offsetOf = getter(bytePrototype, "byteOffset"), sizeOf = getter(bytePrototype, "byteLength");
const resizable = getter(ArrayBuffer.prototype, "resizable");
function invalid(): never { throw new Error("Invalid fleet history input"); }
function blocked(reason: Conflict): FleetPublicationHistory { return { classification: "blocked", reason }; }
function uninitialized(reason: Extract<FleetPublicationHistory, { classification: "uninitialized" }>["reason"]): FleetPublicationHistory {
  return { classification: "uninitialized", reason };
}
function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !keys.includes(key)) invalid();
    result[key] = field(value, key);
  }
  return result;
}
function field(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable || !("value" in descriptor)) invalid();
  return descriptor.value;
}
function copyBytes(value: unknown, cap: number): Uint8Array {
  if (types.isProxy(value) || !types.isUint8Array(value)) invalid();
  const buffer = bufferOf.call(value) as ArrayBuffer;
  if (types.isSharedArrayBuffer(buffer) || resizable.call(buffer)) invalid();
  const size = sizeOf.call(value) as number;
  if (size > cap) throw limit;
  return new Uint8Array(new Uint8Array(buffer, offsetOf.call(value) as number, size));
}
function snapshot(input: unknown) {
  const data = fields(input, ["current", "genesis", "jobs"]);
  const list = data.jobs;
  if (types.isProxy(list) || !Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype) invalid();
  if (list.length > 10000) throw limit;
  if (Reflect.ownKeys(list).length !== list.length + 1) invalid();
  const registry = (key: string) => data[key] == null ? null : copyBytes(data[key], 8 * mib);
  const current = registry("current"), genesis = registry("genesis");
  const jobs: { operationId: string; bytes: Uint8Array }[] = [];
  let remaining = 64 * mib;
  for (let i = 0; i < list.length; i++) {
    const { operationId, bytes } = fields(field(list, String(i)), ["operationId", "bytes"]);
    if (typeof operationId !== "string" || operationId.length !== 36) invalid();
    const owned = copyBytes(bytes, Math.min(remaining, 8 * mib + 8192));
    remaining -= owned.byteLength;
    jobs.push({ operationId, bytes: owned });
  }
  return { current, genesis, jobs };
}
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const equal = (a: Vertex, b: Vertex) => a.revision === b.revision && a.sha256 === b.sha256;
const keyOf = (v: Vertex) => `${v.revision}:${v.sha256}`;
function registryText(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new Error();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
function registryImage(bytes: Uint8Array, text: string) {
  const registry = parseFleetRegistryV2(text);
  const rows = new Map(Object.values(registry.workspaces).map(row => [row.reservation.workspaceId, row]));
  return { registry, rows, vertex: { revision: registry.revision, sha256: hash(bytes) } };
}
type Image = ReturnType<typeof registryImage>;
function profile(image: Image, owner: string | null, scope: readonly string[]): boolean {
  if (image.registry.recoveryRequiredJobId !== owner) return false;
  const targets = new Set(scope);
  for (const [id, row] of image.rows) if (row.activeJobId !== (targets.has(id) ? owner : null)) return false;
  return true;
}
function scopeOf({ record: { command } }: FleetPublicationEnvelope): string[] | null {
  switch (command.action) {
    case "provision": case "suspend": case "retain": case "recover": case "rollback": return command.workspaceIds;
    case "users": case "providers": return [command.workspaceId];
    default: return null;
  }
}
function positionAt(p: Publication, v: Vertex): Position | null {
  if (p.phase === "prepared" && equal(p.base, v)) return "base";
  if (p.phase !== "committed" && equal(p.claim, v)) return "claim";
  if (p.final && equal(p.final, v)) return "final";
  return null;
}
const successful = (j: Job) => j.publication.phase === "committed" && j.publication.outcome === "succeeded";
function ownerAt(job: Job, pos: Position, baseOwner: string | null) {
  if (pos === "base") return baseOwner;
  return pos === "final" && job.publication.outcome === "succeeded" ? null : job.operationId;
}
function ordinaryLifecycle(row: FleetRegistryWorkspace) { return row.status === "running" || row.status === "suspended"; }
function analyze({ current, genesis, jobs }: ReturnType<typeof snapshot>): FleetPublicationHistory {
  if (!current) return uninitialized("missing_registry");
  if (!genesis) return uninitialized("missing_genesis");
  let origin: Image, now: Image;
  let raw: string;
  try { origin = registryImage(genesis, registryText(genesis)); raw = registryText(current); } catch { return blocked("invalid_registry"); }
  if (origin.vertex.revision !== 1 || !profile(origin, null, [])) return uninitialized("invalid_genesis");
  try { now = registryImage(current, raw); } catch {
    const { hostId, generation, nextUid } = origin.registry;
    try { inspectFleetRegistryImport({ raw, hostId, generation, nextUid, workspaceIds: {}, accounts: [] }); }
    catch { return blocked("invalid_registry"); }
    return uninitialized("legacy_registry");
  }
  if (origin.registry.hostId !== now.registry.hostId || origin.registry.generation !== now.registry.generation) return blocked("identity_mismatch");
  if (!jobs.length) return equal(now.vertex, origin.vertex)
    ? { classification: "closed", reason: "genesis_only", observed: { position: "genesis", vertex: now.vertex, pointerOwner: null, activeWorkspaceIds: [] } }
    : uninitialized("disconnected_origin");

  const byId = new Map<string, Job>(), roots = new Map<string, Job>(), children = new Map<string, Job>();
  const provisionSources = new Set<string>(), pendingProvisionChildren = new Set<string>();
  for (const { operationId, bytes } of jobs) {
    let envelope: FleetPublicationEnvelope;
    try { envelope = parseFleetPublication(bytes); } catch { return blocked("invalid_publication"); }
    const { record: { command }, publication } = envelope;
    if (command.operationId !== operationId || command.hostId !== now.registry.hostId || command.generation !== now.registry.generation) return blocked("identity_mismatch");
    if (byId.has(operationId)) return blocked("duplicate_id");
    const scope = scopeOf(envelope);
    if (!scope?.length) return blocked("unsupported_action");
    if (command.kind === "remote" && command.action === "provision") {
      if (publication.source || publication.final || publication.outcome !== null || !equal(publication.base, origin.vertex)) return blocked("unsupported_action");
      let expected;
      try { expected = createFleetRegistryMetadataClaim(registryText(genesis), command); } catch { return blocked("missing_target"); }
      if (!equal(expected.claim, publication.claim)) return blocked("invalid_publication");
      if (equal(now.vertex, publication.claim) && !Buffer.from(expected.bytes).equals(Buffer.from(current))) return blocked("invalid_registry");
      provisionSources.add(operationId);
    }
    for (const id of scope) {
      for (const image of [origin, now]) {
        const row = image.rows.get(id);
        if (command.kind === "remote" && command.action === "provision") {
          if (equal(publication.base, image.vertex) ? !!row : !row) return blocked("missing_target");
          continue;
        }
        if (!row) {
          if (image === origin && publication.source !== null && command.kind === "remote" && command.action === "recover"
            && command.sourceObservationSha256 && publication.base.revision === 2 && publication.claim.revision === 3) {
            pendingProvisionChildren.add(operationId);
            continue;
          }
          return blocked("missing_target");
        }
        if (!publication.source && equal(publication.base, image.vertex) && !ordinaryLifecycle(row)) return blocked("ordinary_lifecycle");
      }
    }
    const job: Job = { operationId, scope, recordStatus: envelope.record.status, storageSha256: hash(bytes), publication };
    byId.set(operationId, job);
    if (!publication.source) {
      const base = keyOf(publication.base);
      if (roots.has(base)) return blocked("fork");
      roots.set(base, job);
    } else {
      if (children.has(publication.source.operationId)) return blocked("sibling");
      children.set(publication.source.operationId, job);
    }
  }
  for (const id of children.keys()) if (!byId.has(id)) return blocked("unknown_source");
  for (const id of pendingProvisionChildren) {
    const child = byId.get(id)!, sourceId = child.publication.source!.operationId, source = byId.get(sourceId)!;
    if (!provisionSources.has(sourceId) || source.publication.phase !== "claimed" || source.publication.final !== null || source.publication.outcome !== null
      || (child.publication.phase !== "prepared" && child.publication.phase !== "claimed") || child.publication.final !== null || child.publication.outcome !== null
      || !equal(source.publication.claim, child.publication.base)) return blocked("missing_target");
  }
  const episodes: Episode[] = [], frozenSourceIds: string[] = [];
  let visited = 0, baseOwner: string | null = null;
  let root = roots.get(keyOf(origin.vertex));
  if (!root) return roots.size ? uninitialized("disconnected_origin") : blocked("cycle");
  let leaf: Job = root;
  while (root) {
    let job: Job = root;
    baseOwner = null;
    const chain: string[] = [], cuts: Cut[] = [];
    for (;;) {
      chain.push(job.operationId);
      visited++;
      const child = children.get(job.operationId);
      if (!child) break;
      if (job.storageSha256 !== child.publication.source!.storageSha256) return blocked("source_digest");
      if (job.scope.length !== child.scope.length || job.scope.some((id, i) => id !== child.scope[i])) return blocked("scope_mismatch");
      const through = positionAt(job.publication, child.publication.base);
      if (!through || successful(job)) return blocked("source_vertex");
      baseOwner = ownerAt(job, through, baseOwner);
      const discarded: Vertex[] = [];
      if (through === "base") discarded.push(job.publication.claim);
      if (through !== "final" && job.publication.final) discarded.push(job.publication.final);
      cuts.push({ sourceId: job.operationId, childId: child.operationId, storageSha256: job.storageSha256,
        through, vertex: child.publication.base, baseOwnerAtChild: baseOwner, discarded });
      frozenSourceIds.push(job.operationId);
      job = child;
    }
    episodes.push({ chain, cuts, coveredSourceIds: successful(job) ? chain.slice(0, -1) : [] });
    leaf = job;
    root = successful(job) ? roots.get(keyOf(job.publication.final!)) : undefined;
  }
  if (roots.size !== episodes.length) return blocked(successful(leaf) ? "gap" : "unresolved_predecessor");
  if (visited !== byId.size) return blocked("cycle");
  const tail = { leaf, episodes, frozenSourceIds };
  const position = positionAt(tail.leaf.publication, now.vertex);
  if (!position) return { classification: "blocked", reason: "leaf_vertex", tail };
  const pointerOwner = ownerAt(tail.leaf, position, baseOwner);
  if (!profile(now, pointerOwner, tail.leaf.scope)) return { classification: "blocked", reason: "pointer_profile", tail };
  const observed = { position, vertex: now.vertex, pointerOwner, activeWorkspaceIds: pointerOwner ? [...tail.leaf.scope] : [] };
  return successful(tail.leaf) ? { classification: "closed", reason: "successful_leaf", ...tail, observed }
    : { classification: "unresolved", reason: "pending_leaf", ...tail, observed };
}

export function analyzeFleetPublicationHistory(input: FleetPublicationHistoryInput): FleetPublicationHistory {
  let owned: ReturnType<typeof snapshot>;
  try { owned = snapshot(input); } catch (error) { if (error === limit) return blocked("input_limit"); invalid(); }
  return analyze(owned);
}
