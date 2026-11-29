import { createHash } from "node:crypto";
import { types } from "node:util";
import { parseFleetBootstrap } from "../fleet-bootstrap.ts";
import { appendFleetPendingRecoveryCheckpoint, claimPreparedFleetPendingRecoveryPublication, createPreparedFleetPendingRecoveryPublication, parseFleetPublication, serializeFleetPublication, validateFleetPendingProvisionSource } from "../fleet-publication.ts";
import { analyzeFleetPublicationHistory } from "../fleet-publication-history.ts";
import { createFleetRegistryMetadataClaim } from "../fleet-registry-claim.ts";
import { parseFleetRegistryV2 } from "../fleet-registry.ts";
import type { FleetExistingMeasurement } from "./reopen-records.ts";

const mib = 1024 * 1024;
const bytePrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const getter = (key: string) => Object.getOwnPropertyDescriptor(bytePrototype, key)!.get!;
const backing = getter("buffer"), offset = getter("byteOffset"), length = getter("byteLength");
const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")!.get!;
const detached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")!.get!;
const digest = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const invalid = () => Object.assign(new Error("Fleet existing store measurement unavailable"), { code: "invalid_existing_measurement" });

function fields(value: unknown, names: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw invalid();
  const keys = Reflect.ownKeys(value), result: Record<string, unknown> = Object.create(null);
  if (keys.length !== names.length) throw invalid();
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !names.includes(key) || !descriptor?.enumerable || !("value" in descriptor)) throw invalid();
    result[key] = descriptor.value;
  }
  return result;
}

function bytes(value: unknown, maximum: number): Buffer {
  if (types.isProxy(value) || !types.isUint8Array(value)) throw invalid();
  const buffer = backing.call(value) as ArrayBuffer, size = length.call(value) as number;
  if (!types.isArrayBuffer(buffer) || resizable.call(buffer) || detached.call(buffer) || size === 0 || size > maximum) throw invalid();
  return Buffer.from(new Uint8Array(buffer, offset.call(value) as number, size));
}

export function measureFleetExistingSnapshot(raw: unknown, installation: unknown): FleetExistingMeasurement {
  try {
    const input = fields(raw, ["current", "bootstrap", "jobs"]), install = fields(installation, ["hostId", "generation", "registrySha256", "bootstrapSha256"]);
    const current = bytes(input.current, 8 * mib), bootstrapBytes = bytes(input.bootstrap, 24 * mib);
    const bootstrap = parseFleetBootstrap(bootstrapBytes), registry = parseFleetRegistryV2(current.toString());
    const genesis = parseFleetRegistryV2(Buffer.from(bootstrap.genesis).toString());
    if (bootstrap.phase !== "committed" || bootstrap.origin.kind !== "empty" || digest(bootstrapBytes) !== install.bootstrapSha256
      || digest(bootstrap.genesis) !== install.registrySha256 || genesis.hostId !== install.hostId || genesis.generation !== install.generation
      || registry.hostId !== install.hostId || registry.generation !== install.generation) throw invalid();
    if (types.isProxy(input.jobs) || !Array.isArray(input.jobs) || Object.getPrototypeOf(input.jobs) !== Array.prototype) throw invalid();
    const size: unknown = Object.getOwnPropertyDescriptor(input.jobs, "length")?.value;
    if ((size !== 0 && size !== 1 && size !== 2) || Reflect.ownKeys(input.jobs).length !== size + 1) throw invalid();
    const jobs = Array.from({ length: size }, (_, i) => {
      const descriptor = Object.getOwnPropertyDescriptor(input.jobs, String(i));
      if (!descriptor?.enumerable || !("value" in descriptor)) throw invalid();
      const file = fields(descriptor.value, ["operationId", "bytes"]), content = bytes(file.bytes, 8 * mib + 8192);
      const envelope = parseFleetPublication(content), operationId = envelope.record.command.operationId;
      if (file.operationId !== operationId || !content.equals(Buffer.from(serializeFleetPublication(envelope)))) throw invalid();
      return { operationId, bytes: content, envelope };
    });
    if (jobs.length === 2) {
      const source = jobs.find(job => job.envelope.record.command.action === "provision"), child = jobs.find(job => job.envelope.record.command.action === "recover");
      if (!source || !child || source.operationId === child.operationId) throw invalid();
      const command = child.envelope.record.command;
      if (command.action !== "recover" || !command.recoverySeedRef || !command.recoverySeedSha256 || !command.sourceObservationSha256) throw invalid();
      const base = createFleetRegistryMetadataClaim(Buffer.from(bootstrap.genesis).toString(), source.envelope.record.command);
      const sourceMeasurement = measureFleetExistingSnapshot({ current: Buffer.from(base.bytes), bootstrap: bootstrapBytes,
        jobs: [{ operationId: source.operationId, bytes: source.bytes }] }, install);
      const prepared = createPreparedFleetPendingRecoveryPublication(Buffer.from(base.bytes).toString(), source.bytes, command, command.sourceObservationSha256);
      let rebuilt = prepared.envelope;
      if (child.envelope.publication.phase === "claimed") {
        rebuilt = claimPreparedFleetPendingRecoveryPublication(rebuilt);
        for (const checkpoint of child.envelope.record.checkpoints) rebuilt = appendFleetPendingRecoveryCheckpoint(rebuilt, checkpoint);
      }
      if (rebuilt.record.status === "recovering" || !child.bytes.equals(Buffer.from(serializeFleetPublication(rebuilt)))
        || !(current.equals(Buffer.from(prepared.claim.bytes)) || (rebuilt.publication.phase === "prepared" && current.equals(Buffer.from(base.bytes))))) throw invalid();
      return Object.freeze({ ...sourceMeasurement, classification: "pending-recovery", revision: registry.revision === 2 ? 2 : 3, registrySha256: digest(current),
        jobs: Object.freeze([sourceMeasurement.jobs[0]!, Object.freeze({ operationId: child.operationId, sha256: digest(child.bytes) })]) as FleetExistingMeasurement["jobs"] });
    }
    if (jobs.length) {
      const envelope = validateFleetPendingProvisionSource(jobs[0]!.envelope), command = envelope.record.command, publication = envelope.publication;
      if (command.kind !== "remote" || command.action !== "provision" || command.expectedRevision !== 1
        || publication.phase !== "claimed" || publication.source !== null || publication.final !== null || publication.outcome !== null
        || publication.base.sha256 !== digest(bootstrap.genesis) || publication.claim.sha256 !== digest(current)) throw invalid();
    }
    const history = analyzeFleetPublicationHistory({ current, genesis: bootstrap.genesis, jobs: jobs.map(({ operationId, bytes }) => ({ operationId, bytes })) });
    const empty = jobs.length === 0;
    if (empty ? history.classification !== "closed" || registry.revision !== 1 || !current.equals(Buffer.from(bootstrap.genesis))
      : history.classification !== "unresolved" || registry.revision !== 2 || registry.recoveryRequiredJobId !== jobs[0]!.operationId) throw invalid();
    return Object.freeze({ schemaVersion: 1, hostId: registry.hostId, generation: registry.generation,
      classification: empty ? "empty" : "pending-provision", revision: empty ? 1 : 2, registrySha256: digest(current), bootstrapSha256: digest(bootstrapBytes),
      jobs: Object.freeze(jobs.map(file => Object.freeze({ operationId: file.operationId, sha256: digest(file.bytes) }))) as FleetExistingMeasurement["jobs"],
      sourceOperationId: empty ? null : jobs[0]!.operationId });
  } catch { throw invalid(); }
}
