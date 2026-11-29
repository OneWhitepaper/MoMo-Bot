import { types } from "node:util";
import { canonicalFleetJSON } from "../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { encodeFleetPendingObservation, fleetPendingObservationResultSchema } from "../packages/platform-contracts/src/fleet-pending-observation.ts";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import { parseFleetBootstrap } from "./fleet-bootstrap.ts";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { appendFleetPendingRecoveryCheckpoint, claimPreparedFleetPendingRecoveryPublication, createPreparedFleetPendingRecoveryPublication,
  parseFleetPublication, serializeFleetPublication, validateFleetPendingProvisionSource, type FleetPreparedPublication } from "./fleet-publication.ts";
import { parseFleetRegistryV2 } from "./fleet-registry.ts";
import { createFleetRegistryMetadataClaim } from "./fleet-registry-claim.ts";
import { copyFleetStoreSnapshot, sameFleetStoreSnapshot, type FleetStoreOwnerNative, type FleetStoreSnapshot } from "./fleet-store-session.ts";
import { measureFleetExistingSnapshot } from "./fleet-systemd/existing-measurement.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const unavailable = (code: string) => Object.assign(new Error("Fleet pending provision session unavailable"), { code });

function owned(input: unknown): unknown {
  const ancestors = new Set<object>();
  let nodes = 0;
  const copy = (value: unknown, depth: number): unknown => {
    if (++nodes > 10000 || depth > 10) throw unavailable("invalid_context");
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
    if (!value || typeof value !== "object" || types.isProxy(value) || ancestors.has(value)) throw unavailable("invalid_context");
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (prototype !== (array ? Array.prototype : Object.prototype) && (array || prototype !== null)) throw unavailable("invalid_context");
    ancestors.add(value);
    const result: unknown[] | Record<string, unknown> = array ? [] : Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !descriptor?.enumerable || !("value" in descriptor)) throw unavailable("invalid_context");
      if (array && (!/^(0|[1-9]\d*)$/u.test(key) || Number(key) >= (value as unknown[]).length)) throw unavailable("invalid_context");
      (result as Record<string, unknown>)[key] = copy(descriptor.value, depth + 1);
    }
    if (array && ((result as unknown[]).length !== (value as unknown[]).length || Object.keys(result).length !== (value as unknown[]).length)) throw unavailable("invalid_context");
    ancestors.delete(value);
    return result;
  };
  return copy(input, 0);
}

function context(input: unknown): Record<string, unknown> {
  const value = owned(input);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw unavailable("invalid_context");
  const result = value as Record<string, unknown>, names = ["claimId", "inputDigest", "registration", "credentialRevision"];
  if (Object.keys(result).length !== names.length || names.some(name => !Object.hasOwn(result, name))) throw unavailable("invalid_context");
  return result;
}

function rawSnapshot(image: FleetStoreSnapshot) {
  return { current: image.current, bootstrap: image.bootstrap, jobs: [...image.jobs].map(([operationId, bytes]) => ({ operationId, bytes })) };
}

/** This held-owner contract grants metadata capability; systemd admission and authenticated lease authorization remain separate requirements. */
export function adoptFleetPendingProvisionSession(native: FleetStoreOwnerNative, installation: unknown, sourceContext: unknown, authorizeReplace?: () => void) {
  let image!: FleetStoreSnapshot;
  let ended = false;
  let childOperationId: string | null = null;
  let resume: { prepared: FleetPreparedPublication; registryPending: boolean; childPending: boolean } | null = null;
  const close = () => { if (!ended) { ended = true; native.close(); } };
  const active = () => { if (ended) throw unavailable("session_closed"); };
  const failClosed = (error: unknown): never => {
    try { close(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Fleet pending store cleanup failed"); }
    throw error;
  };
  const measured = () => {
    active();
    try {
      const actual = copyFleetStoreSnapshot(native.snapshot());
      if (!sameFleetStoreSnapshot(image, actual)) throw unavailable("store_changed");
    } catch (error) { failClosed(error); }
  };
  const effect = (work: () => void) => {
    measured();
    try { authorizeReplace?.(); } catch (error) { return failClosed(error); }
    try { work(); measured(); }
    catch { failClosed(unavailable("write_uncertain")); }
  };
  const observation = (() => {
    try {
      image = copyFleetStoreSnapshot(native.snapshot());
      let sourceImage = rawSnapshot(image);
      let storedChild: { operationId: string; bytes: Buffer } | null = null;
      if (image.jobs.size === 2) {
        const entries = [...image.jobs].map(([operationId, bytes]) => ({ operationId, bytes, envelope: parseFleetPublication(bytes) }));
        const sources = entries.filter(entry => entry.envelope.record.command.action === "provision");
        if (sources.length !== 1) throw unavailable("pending_required");
        const source = sources[0]!, child = entries.find(entry => entry.operationId !== source.operationId)!;
        const bootstrap = parseFleetBootstrap(image.bootstrap);
        const sourceClaim = createFleetRegistryMetadataClaim(Buffer.from(bootstrap.genesis).toString("utf8"), source.envelope.record.command);
        sourceImage = { current: Buffer.from(sourceClaim.bytes), bootstrap: image.bootstrap, jobs: [{ operationId: source.operationId, bytes: source.bytes }] };
        storedChild = child;
      }
      const measurement = measureFleetExistingSnapshot(sourceImage, installation);
      if (measurement.classification !== "pending-provision" || !measurement.sourceOperationId) throw unavailable("pending_required");
      const source = validateFleetPendingProvisionSource(parseFleetPublication(image.jobs.get(measurement.sourceOperationId)!)), command = source.record.command;
      if (command.kind !== "remote" || command.action !== "provision") throw unavailable("pending_required");
      const original = context(sourceContext), registration = encodeFleetRegistration(original.registration);
      if (!registration || registration.digest !== original.inputDigest || registration.input.action !== "provision"
        || registration.input.hostId !== command.hostId || registration.input.expectedRevision !== 1
        || registration.input.workspaceIds.length !== 1 || registration.input.workspaceIds[0] !== command.workspaceIds[0]
        || canonicalFleetJSON(registration.input.release) !== canonicalFleetJSON(command.release)) throw unavailable("invalid_context");
      const encoded = encodeFleetPendingObservation({ schemaVersion: 1, hostId: command.hostId, generation: command.generation,
        sourceOperationId: command.operationId, claimId: original.claimId, inputDigest: original.inputDigest, commandDigest: source.record.inputSha256,
        workspaceId: command.workspaceIds[0], base: source.publication.base, claim: source.publication.claim,
        sourcePublicationSha256: measurement.jobs[0]!.sha256 }, original.credentialRevision);
      if (!encoded) throw unavailable("invalid_context");
      if (storedChild !== null) {
        const child = parseFleetPublication(storedChild.bytes);
        const prepared = createPreparedFleetPendingRecoveryPublication(sourceImage.current.toString("utf8"), image.jobs.get(command.operationId)!, child.record.command, encoded.digest);
        let claimed = claimPreparedFleetPendingRecoveryPublication(prepared.envelope);
        for (const checkpoint of child.record.checkpoints) claimed = appendFleetPendingRecoveryCheckpoint(claimed, checkpoint);
        const preparedBytes = Buffer.from(serializeFleetPublication(prepared.envelope)), claimedBytes = Buffer.from(serializeFleetPublication(claimed));
        const childPending = child.publication.phase === "prepared";
        if (!(childPending ? preparedBytes : claimedBytes).equals(storedChild.bytes)) throw unavailable("binding_conflict");
        const registryPending = image.current.equals(sourceImage.current);
        if (registryPending ? !childPending : !image.current.equals(Buffer.from(prepared.claim.bytes))) throw unavailable("binding_conflict");
        resume = { prepared, registryPending, childPending };
      }
      native.synchronize();
      measured();
      return encoded;
    } catch (error) { return failClosed(error); }
  })();
  const writeJob = (operationId: string, content: Buffer, admission?:()=>void) => effect(() => {
    admission?.();
    native.replaceJob(operationId, image.jobs.get(operationId) ?? null, content);
    image.jobs.set(operationId, Buffer.from(content));
  });
  const read = (operationId: string) => {
    measured();
    if (typeof operationId !== "string" || !uuid.test(operationId)) throw unavailable("invalid_operation");
    const content = image.jobs.get(operationId);
    return content ? parseFleetPublication(content) : null;
  };
  return Object.freeze({
    close,
    read,
    readRecoveryRegistry(operationId: string) {
      measured();
      if (!childOperationId || operationId !== childOperationId) throw unavailable("child_unavailable");
      return image.current.toString("utf8");
    },
    sourceReservation() {
      measured();
      const workspace = Object.values(parseFleetRegistryV2(image.current.toString()).workspaces).find(row => row.reservation.workspaceId === observation.input.workspaceId);
      if (!workspace) throw unavailable("binding_conflict");
      return workspace.reservation;
    },
    measure() {
      measured();
      if (childOperationId !== null) throw unavailable("child_already_claimed");
      return { input: structuredClone(observation.input), observationSha256: observation.digest };
    },
    claimRecover(commandInput: unknown, observedInput: unknown) {
      measured();
      const identity = createFleetCommandIdentity(owned(commandInput)), command = identity.command;
      const accepted = fleetPendingObservationResultSchema.parse(owned(observedInput));
      if (accepted.status !== "observed" || accepted.observationSha256 !== observation.digest || accepted.claim.revision !== observation.input.claim.revision
        || accepted.claim.sha256 !== observation.input.claim.sha256 || command.kind !== "remote" || command.action !== "recover"
        || command.sourceObservationSha256 !== observation.digest || command.sourceOperationId !== observation.input.sourceOperationId
        || command.hostId !== observation.input.hostId || command.generation !== observation.input.generation || command.expectedRevision !== observation.input.claim.revision
        || command.workspaceIds.length !== 1 || command.workspaceIds[0] !== observation.input.workspaceId) throw unavailable("binding_conflict");
      if (childOperationId !== null) {
        const previous = image.jobs.get(childOperationId)!;
        if (command.operationId !== childOperationId || parseFleetPublication(previous).record.inputSha256 !== identity.inputSha256) throw unavailable("operation_conflict");
        return parseFleetPublication(previous);
      }
      if (resume && (resume.prepared.envelope.record.command.operationId !== command.operationId
        || resume.prepared.envelope.record.inputSha256 !== identity.inputSha256)) throw unavailable("operation_conflict");
      const prepared = resume?.prepared ?? createPreparedFleetPendingRecoveryPublication(image.current.toString("utf8"), image.jobs.get(observation.input.sourceOperationId)!, command, observation.digest);
      if (!resume) writeJob(command.operationId, Buffer.from(serializeFleetPublication(prepared.envelope)));
      if (!resume || resume.registryPending) {
        const next = Buffer.from(prepared.claim.bytes);
        effect(() => {
          native.replaceRegistry(image.current, next);
          image.current = next;
        });
      }
      const claimed = !resume || resume.childPending ? claimPreparedFleetPendingRecoveryPublication(prepared.envelope) : parseFleetPublication(image.jobs.get(command.operationId)!);
      if (!resume || resume.childPending) writeJob(command.operationId, Buffer.from(serializeFleetPublication(claimed)));
      childOperationId = command.operationId;
      resume = null;
      return claimed;
    },
    checkpointRecover(operationId: string, checkpoint: unknown, admission?:()=>void) {
      measured();
      if (childOperationId === null || operationId !== childOperationId) throw unavailable("child_unavailable");
      const previous = image.jobs.get(childOperationId)!;
      const next = appendFleetPendingRecoveryCheckpoint(parseFleetPublication(previous), owned(checkpoint));
      const bytes = Buffer.from(serializeFleetPublication(next));
      if (!bytes.equals(previous)) writeJob(childOperationId, bytes, admission);
      return next;
    },
  });
}
