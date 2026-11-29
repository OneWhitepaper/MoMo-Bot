import { createHash, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { canonicalFleetJSON } from "../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { encodeFleetPendingObservation } from "../packages/platform-contracts/src/fleet-pending-observation.ts";
import { parseFleetBootstrap } from "./fleet-bootstrap.ts";
import { createFleetCommandIdentity, parseFleetHostCommand } from "./fleet-journal.ts";
import { appendFleetCheckpoint, classifyFleetJournalRecovery, transitionFleetJournal } from "./fleet-journal-record.ts";
import { adoptFleetPendingProvisionSession } from "./fleet-pending-session.ts";
import { analyzeFleetPublicationHistory } from "./fleet-publication-history.ts";
import { appendFleetPublicationCheckpoint, createPreparedFleetPendingRecoveryPublication, parseFleetPublication, serializeFleetPublication } from "./fleet-publication.ts";
import { adoptFleetStoreSession, type FleetStoreOwnerNative } from "./fleet-store-session.ts";
import { fleetPendingStoreFixture } from "./testing/fleet-pending-store-fixture.ts";
import { measureFleetExistingSnapshot } from "./fleet-systemd/existing-measurement.ts";

const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
const copied = <T>(value: T): T => structuredClone(value);

function recorded(outcome: Parameters<typeof fleetPendingStoreFixture>[0] = "unknown") {
  const f = fleetPendingStoreFixture(outcome), operations: string[] = [];
  let failAt = "", afterWrite = false, ended = false;
  const native: FleetStoreOwnerNative = {
    snapshot() { return f.image; },
    synchronize() { operations.push("synchronize"); },
    replaceRegistry(expected, next) {
      expect(ended).toBe(false); expect(expected).toEqual(f.image.current);
      operations.push("registry");
      if (failAt === "registry" && !afterWrite) throw new Error("synthetic CAS refusal");
      f.image.current = Buffer.from(next);
      if (failAt === "registry") throw new Error("synthetic lost durable response");
    },
    replaceJob(operationId, expected, next) {
      expect(ended).toBe(false);
      const previous = f.image.jobs.find(row => row.operationId === operationId);
      expect(expected).toEqual(previous?.bytes ?? null);
      const phase = parseFleetPublication(next).publication.phase;
      operations.push("job:" + phase);
      if (failAt === "job:" + phase && !afterWrite) throw new Error("synthetic CAS refusal");
      if (previous) previous.bytes = Buffer.from(next);
      else f.image.jobs.push({ operationId, bytes: Buffer.from(next) });
      if (failAt === "job:" + phase) throw new Error("synthetic lost durable response");
    },
    close() { operations.push("close"); ended = true; },
  };
  return { ...f, native, operations, fail(phase: string, committed = false) { failAt = phase; afterWrite = committed; },
    reopenOwner() { ended = false; failAt = ""; afterWrite = false; } };
}

function admitted(outcome: Parameters<typeof fleetPendingStoreFixture>[0] = "unknown") {
  const f = recorded(outcome);
  const session = adoptFleetPendingProvisionSession(f.native, f.installation, f.context);
  const measured = session.measure();
  const observed = { status: "observed" as const, observationSha256: measured.observationSha256, claim: { ...measured.input.claim }, replay: false };
  return { ...f, session, measured, observed, command: f.recover(measured.observationSha256) };
}

it("binds the optional observation digest only to recover command identity and keeps old recovery readable", () => {
  const f = fleetPendingStoreFixture(), command = f.recover("d".repeat(64));
  expect(parseFleetHostCommand(JSON.stringify(command))).toEqual(command);
  const legacy = { ...command }; Reflect.deleteProperty(legacy, "sourceObservationSha256");
  expect(parseFleetHostCommand(JSON.stringify(legacy))).toEqual(legacy);
  expect(createFleetCommandIdentity(command).inputSha256).not.toBe(createFleetCommandIdentity(legacy).inputSha256);
  for (const value of [undefined, null, "D".repeat(64), "d".repeat(63)]) {
    expect(() => createFleetCommandIdentity({ ...command, sourceObservationSha256: value })).toThrow();
  }
  for (const action of ["rollback", "suspend"]) expect(() => createFleetCommandIdentity({ ...command, action })).toThrow();
});

it.each(["none", "started", "confirmed", "unknown"] as const)("measures the exact held first provision with %s private preparation", outcome => {
  const f = admitted(outcome), input = f.measured.input;
  expect(f.operations).toEqual(["synchronize"]);
  expect(input).toEqual({ schemaVersion: 1, hostId: f.installation.hostId, generation: f.installation.generation,
    sourceOperationId: f.source.record.command.operationId, claimId: f.context.claimId, inputDigest: f.context.inputDigest,
    commandDigest: f.source.record.inputSha256, workspaceId: f.command.workspaceIds[0], base: f.source.publication.base,
    claim: f.source.publication.claim, sourcePublicationSha256: digest(f.image.jobs[0]!.bytes) });
  expect(input.commandDigest).not.toBe(input.inputDigest);
  expect(f.measured.observationSha256).toBe(digest("momo.fleet.pending-observation.v1\n" + canonicalFleetJSON({ credentialRevision: 1, input })));
  const ordinary = { ...f.native, close() {} };
  expect(() => adoptFleetStoreSession(ordinary)).toThrow();
  input.base.sha256 = "0".repeat(64); f.context.claimId = randomUUID(); f.context.registration.release.sha256 = "0".repeat(64);
  expect(f.session.measure()).not.toEqual(f.measured);
  expect(f.session.measure().input.base).toEqual(f.source.publication.base);
  f.session.close(); f.session.close();
  expect(f.operations).toEqual(["synchronize", "close"]);
});

it("publishes only the bound recovery child and preserves the original source and every reserved field", () => {
  const f = admitted(), sourceBytes = Buffer.from(f.image.jobs[0]!.bytes), before = JSON.parse(f.image.current.toString());
  const child = f.session.claimRecover(f.command, f.observed);
  expect(f.operations).toEqual(["synchronize", "job:prepared", "registry", "job:claimed"]);
  expect(child.publication).toEqual({ phase: "claimed", base: f.source.publication.claim,
    claim: { revision: 3, sha256: digest(f.image.current) }, final: null, outcome: null,
    source: { operationId: f.source.record.command.operationId, storageSha256: digest(sourceBytes) } });
  const after = JSON.parse(f.image.current.toString());
  expect(after).toEqual({ ...before, revision: 3, recoveryRequiredJobId: f.command.operationId,
    workspaces: { alpha: { ...before.workspaces.alpha, activeJobId: f.command.operationId } } });
  expect(f.image.jobs[0]!.bytes).toEqual(sourceBytes);
  const history = analyzeFleetPublicationHistory({ current: f.image.current, genesis: parseFleetBootstrap(f.image.bootstrap).genesis, jobs: f.image.jobs });
  expect(history.classification).toBe("unresolved");
  if (history.classification !== "unresolved") throw new Error("pending child must retain unresolved history");
  expect(history.frozenSourceIds).toEqual([f.source.record.command.operationId]);
  const count = f.operations.length;
  expect(f.session.claimRecover(f.command, { ...f.observed, replay: true })).toEqual(child);
  expect(f.operations).toHaveLength(count);
  child.record.command.operationId = randomUUID();
  expect(f.session.read(f.command.operationId)!.record.command.operationId).toBe(f.command.operationId);
  for (const command of [{ ...f.command, operationId: randomUUID() }, { ...f.command, sourceObservationSha256: "f".repeat(64) }]) {
    expect(() => f.session.claimRecover(command, f.observed)).toThrow();
  }
  expect(f.operations).toHaveLength(count);
  f.session.close();
});

it("rejects changed observation, source, scope and measured claim revision before any publication", () => {
  const f = admitted();
  const commands = [{ ...f.command, expectedRevision: 1 }, { ...f.command, expectedRevision: 3 }, { ...f.command, sourceOperationId: randomUUID() },
    { ...f.command, generation: randomUUID() }, { ...f.command, hostId: randomUUID() }, { ...f.command, workspaceIds: [randomUUID()] },
    { ...f.command, sourceObservationSha256: "f".repeat(64) }, { ...f.command, action: "rollback" }];
  const missing = { ...f.command }; Reflect.deleteProperty(missing, "sourceObservationSha256"); commands.push(missing);
  for (const command of commands) expect(() => f.session.claimRecover(command, f.observed)).toThrow();
  for (const observed of [{ ...f.observed, observationSha256: "f".repeat(64) }, { ...f.observed, claim: { revision: 2, sha256: "f".repeat(64) } },
    { ...f.observed, claim: { ...f.observed.claim, revision: 1 } }, { status: "blocked", reason: "operator_required" }]) {
    expect(() => f.session.claimRecover(f.command, observed)).toThrow();
  }
  expect(f.operations).toEqual(["synchronize"]);
  f.session.close();
});

it.each(["confirmed", "unknown"] as const)("freezes original source and records only the recover child's supported %s checkpoint", outcome => {
  const f = admitted(), sourceBytes = Buffer.from(f.image.jobs[0]!.bytes);
  f.session.claimRecover(f.command, f.observed);
  const started = { sequence: 1, phase: "provision_private_assets", workspaceId: f.command.workspaceIds[0], outcome: "started", at: "2026-11-23T02:02:03.004Z" };
  expect(() => f.session.checkpointRecover(f.source.record.command.operationId, started)).toThrow();
  for (const checkpoint of [{ ...started, phase: "start_runtime" }, { ...started, outcome: "confirmed" }, { ...started, workspaceId: randomUUID() }]) {
    expect(() => f.session.checkpointRecover(f.command.operationId, checkpoint)).toThrow();
  }
  f.session.checkpointRecover(f.command.operationId, started);
  const confirmed = { ...started, sequence: 2, outcome };
  const child = f.session.checkpointRecover(f.command.operationId, confirmed), count = f.operations.length;
  expect(child.record.status).toBe(outcome === "unknown" ? "recovering" : "running");
  expect(child.publication.final).toBeNull(); expect(child.publication.outcome).toBeNull();
  expect(f.session.checkpointRecover(f.command.operationId, confirmed)).toEqual(child);
  expect(f.operations).toHaveLength(count);
  expect(() => f.session.checkpointRecover(f.command.operationId, { ...started, sequence: 3 })).toThrow();
  expect(f.image.jobs[0]!.bytes).toEqual(sourceBytes);
  expect(JSON.parse(f.image.current.toString()).workspaces.alpha.accountCreated).toBe(false);
  expect(Object.keys(f.session).sort()).toEqual(["checkpointRecover", "claimRecover", "close", "measure", "read", "readRecoveryRegistry", "sourceReservation"]);
  f.session.close();
});

it.each(["job:prepared", "registry", "job:claimed"].flatMap(phase => [[phase, false], [phase, true]] as const))
("closes on %s publication uncertainty after durable write=%s and retains source bytes", (phase, committed) => {
  const f = admitted(), original = Buffer.from(f.image.jobs[0]!.bytes);
  f.fail(phase, committed);
  expect(() => f.session.claimRecover(f.command, f.observed)).toThrow(expect.objectContaining({ code: "write_uncertain" }));
  expect(f.operations.at(-1)).toBe("close");
  expect(f.image.jobs[0]!.bytes).toEqual(original);
  expect(() => f.session.measure()).toThrow(expect.objectContaining({ code: "session_closed" }));
  expect(() => adoptFleetStoreSession({ ...f.native, close() {} })).toThrow();
});

it("refuses changed registration context, source cut, hostile data and synchronization drift", () => {
  for (const mutate of [
    (f: ReturnType<typeof recorded>) => { f.context.inputDigest = "f".repeat(64); },
    (f: ReturnType<typeof recorded>) => { f.context.registration.expectedRevision = 2; },
    (f: ReturnType<typeof recorded>) => { f.installation.registrySha256 = "f".repeat(64); },
    (f: ReturnType<typeof recorded>) => { f.image.jobs.push(copied(f.image.jobs[0]!)); },
    (f: ReturnType<typeof recorded>) => { f.image.current = Buffer.from(f.image.current.toString().replace('"accountCreated":false', '"accountCreated":true')); },
  ]) {
    const f = recorded(); mutate(f);
    expect(() => adoptFleetPendingProvisionSession(f.native, f.installation, f.context)).toThrow();
    expect(f.operations).toEqual(["close"]);
  }
  const f = recorded(); let evaluated = false;
  const context = { ...f.context, get claimId() { evaluated = true; throw new Error("inert getter"); } };
  expect(() => adoptFleetPendingProvisionSession(f.native, f.installation, context)).toThrow();
  expect(evaluated).toBe(false);
  const g = recorded();
  g.native.synchronize = () => { g.operations.push("synchronize"); g.image.jobs[0]!.bytes = Buffer.concat([g.image.jobs[0]!.bytes, Buffer.from("\n")]); };
  expect(() => adoptFleetPendingProvisionSession(g.native, g.installation, g.context)).toThrow();
  expect(g.operations).toEqual(["synchronize", "close"]);
});

it("closes before using a changed source or registry and refuses all later access", () => {
  for (const file of ["source", "registry"] as const) {
    const f = admitted();
    if (file === "source") f.image.jobs[0]!.bytes = Buffer.concat([f.image.jobs[0]!.bytes, Buffer.from("\n")]);
    else f.image.current = Buffer.concat([f.image.current, Buffer.from("\n")]);
    expect(() => f.session.claimRecover(f.command, f.observed)).toThrow();
    expect(f.operations).toEqual(["synchronize", "close"]);
    expect(() => f.session.read(f.command.operationId)).toThrow(expect.objectContaining({ code: "session_closed" }));
  }
});

it.each([
  ["job:prepared", ["registry", "job:claimed"]],
  ["registry", ["job:claimed"]],
  ["job:claimed", []],
] as const)("reopens only the identical child after committed %s response loss", (phase, remaining) => {
  const f = admitted(), source = Buffer.from(f.image.jobs[0]!.bytes);
  f.fail(phase, true);
  expect(() => f.session.claimRecover(f.command, f.observed)).toThrow();
  f.reopenOwner();
  const session = adoptFleetPendingProvisionSession(f.native, f.installation, f.context);
  expect(session.measure()).toEqual(f.measured);
  const count = f.operations.length;
  expect(() => session.claimRecover({ ...f.command, operationId: randomUUID() }, f.observed)).toThrow();
  expect(f.operations).toHaveLength(count);
  const child = session.claimRecover(f.command, f.observed);
  expect(child.publication.phase).toBe("claimed");
  expect(f.operations.slice(count)).toEqual(remaining);
  expect(f.image.jobs[0]!.bytes).toEqual(source);
  expect(f.image.jobs).toHaveLength(2);
  expect(JSON.parse(f.image.current.toString()).revision).toBe(3);
  const after = f.operations.length;
  expect(session.claimRecover(f.command, { ...f.observed, replay: true })).toEqual(child);
  expect(f.operations).toHaveLength(after);
  session.close();
});

it("rejects changed child source bytes, observation binding, claim vertex and extra descendants on reopen", () => {
  for (const change of ["source", "observation", "vertex", "extra-job"] as const) {
    const f = admitted();
    f.session.claimRecover(f.command, f.observed); f.session.close();
    if (change === "source") f.image.jobs[0]!.bytes = Buffer.concat([f.image.jobs[0]!.bytes, Buffer.from("\n")]);
    if (change === "vertex") f.image.current = Buffer.concat([f.image.current, Buffer.from("\n")]);
    if (change === "extra-job") f.image.jobs.push({ operationId: randomUUID(), bytes: Buffer.from(f.image.jobs[1]!.bytes) });
    if (change === "observation") {
      const child = parseFleetPublication(f.image.jobs[1]!.bytes);
      if (child.record.command.action !== "recover") throw new Error("expected recover child");
      child.record.command.sourceObservationSha256 = "f".repeat(64);
      child.record.inputSha256 = createFleetCommandIdentity(child.record.command).inputSha256;
      f.image.jobs[1]!.bytes = Buffer.from(JSON.stringify(child));
    }
    f.reopenOwner();
    expect(() => adoptFleetPendingProvisionSession(f.native, f.installation, f.context)).toThrow();
    expect(f.operations.at(-1)).toBe("close");
  }
});

it("does not let the provision-child history exception adopt a fabricated terminal recovery", () => {
  const f = admitted(), child = f.session.claimRecover(f.command, f.observed), registry = JSON.parse(f.image.current.toString());
  registry.revision = 4; registry.recoveryRequiredJobId = null; registry.workspaces.alpha.activeJobId = null;
  const final = Buffer.from(JSON.stringify(registry));
  const terminal = { ...child, record: transitionFleetJournal(child.record, "succeeded", null),
    publication: { ...child.publication, phase: "committed", final: { revision: 4, sha256: digest(final) }, outcome: "succeeded" } };
  const jobs = [f.image.jobs[0]!, { operationId: f.command.operationId, bytes: Buffer.from(serializeFleetPublication(terminal)) }];
  const history = analyzeFleetPublicationHistory({ current: final, genesis: parseFleetBootstrap(f.image.bootstrap).genesis, jobs });
  expect(history).toEqual({ classification: "blocked", reason: "missing_target" });
  f.session.close();
});

const inconsistentSources = (["none", "started", "confirmed"] as const).flatMap(outcome =>
  (["operator_required", "identity_conflict", "effect_unknown", "execution_failed"] as const).map(errorCode => ({ outcome, errorCode })));

it.each(inconsistentSources)("closes without changing a $outcome source reserved as recovering/$errorCode", ({ outcome, errorCode }) => {
  const f = recorded(outcome), source = parseFleetPublication(f.image.jobs[0]!.bytes);
  source.record = transitionFleetJournal(source.record, "recovering", errorCode);
  f.image.jobs[0]!.bytes = Buffer.from(serializeFleetPublication(source));
  const before = JSON.stringify(f.image);
  if (errorCode === "operator_required" || errorCode === "identity_conflict") expect(classifyFleetJournalRecovery(source.record).kind).toBe("operator_required");
  expect(() => adoptFleetPendingProvisionSession(f.native, f.installation, f.context)).toThrow();
  expect(JSON.stringify(f.image)).toBe(before);
  expect(f.operations).toEqual(["close"]);
});

it.each(inconsistentSources)("refuses standalone publication from a $outcome source reserved as recovering/$errorCode", ({ outcome, errorCode }) => {
  const f = fleetPendingStoreFixture(outcome), source = parseFleetPublication(f.image.jobs[0]!.bytes);
  source.record = transitionFleetJournal(source.record, "recovering", errorCode);
  const bytes = Buffer.from(serializeFleetPublication(source)), before = Buffer.from(bytes);
  expect(parseFleetPublication(bytes).record.errorCode).toBe(errorCode);
  expect(() => createPreparedFleetPendingRecoveryPublication(f.image.current.toString(), bytes, f.recover("d".repeat(64)), "d".repeat(64))).toThrow();
  expect(bytes).toEqual(before);
});

it.each(["none", "started", "confirmed", "unknown"] as const)("keeps standalone publication available for the exact %s source journal state", outcome => {
  const f = fleetPendingStoreFixture(outcome), before = JSON.stringify(f.image);
  expect(f.source.record.status).toBe(outcome === "unknown" ? "recovering" : "running");
  expect(f.source.record.errorCode).toBe(outcome === "unknown" ? "effect_unknown" : null);
  const prepared = createPreparedFleetPendingRecoveryPublication(f.image.current.toString(), f.image.jobs[0]!.bytes, f.recover("d".repeat(64)), "d".repeat(64));
  expect(prepared.envelope.publication.phase).toBe("prepared");
  expect(JSON.stringify(f.image)).toBe(before);
});

it.each(["job:prepared", "registry", "job:claimed"] as const)("refuses operator-required source with matching observation after the %s child cut", phase => {
  const f = admitted("confirmed"); f.fail(phase, true);
  expect(() => f.session.claimRecover(f.command, f.observed)).toThrow();
  const source = parseFleetPublication(f.image.jobs[0]!.bytes);
  source.record = transitionFleetJournal(source.record, "recovering", "operator_required");
  const sourceBytes = Buffer.from(serializeFleetPublication(source));
  f.image.jobs[0]!.bytes = sourceBytes;
  const observed = encodeFleetPendingObservation({ ...f.measured.input, sourcePublicationSha256: digest(sourceBytes) }, f.context.credentialRevision)!;
  const child = parseFleetPublication(f.image.jobs[1]!.bytes);
  if (child.record.command.action !== "recover" || !child.publication.source) throw new Error("expected recover child");
  child.record.command.sourceObservationSha256 = observed.digest;
  child.record.inputSha256 = createFleetCommandIdentity(child.record.command).inputSha256;
  child.publication.source.storageSha256 = digest(sourceBytes);
  f.image.jobs[1]!.bytes = Buffer.from(serializeFleetPublication(child));
  const before = JSON.stringify(f.image); f.reopenOwner(); const count = f.operations.length;
  expect(() => adoptFleetPendingProvisionSession(f.native, f.installation, f.context)).toThrow();
  expect(JSON.stringify(f.image)).toBe(before);
  expect(f.operations.slice(count)).toEqual(["close"]);
});

it("reads only the frozen source reservation before and after the exact child claim", () => {
  const f = admitted(), before = f.session.sourceReservation();
  expect(before).toEqual(JSON.parse(f.image.current.toString()).workspaces.alpha.reservation);
  before.uid++;
  f.session.claimRecover(f.command, f.observed);
  expect(f.session.sourceReservation().uid).toBe(before.uid - 1);
  f.image.current[0] = 0;
  expect(() => f.session.sourceReservation()).toThrow();
});

it.each([0, 1, 2, 3, 4])("stops after %i authorized native writes when the pre-write snapshot loses authority", allowed => {
  const f = recorded(), sourceBytes = Buffer.from(f.image.jobs[0]!.bytes);
  const writes = () => f.operations.filter(op => op === "registry" || op.startsWith("job:"));
  let current = true, armed = false, snapshot = 0, authorized = -1;
  const native: FleetStoreOwnerNative = { ...f.native,
    snapshot() { snapshot++; if (armed && writes().length === allowed) current = false; return f.native.snapshot(); },
    replaceJob(...args) { expect(authorized).toBe(snapshot); f.native.replaceJob(...args); },
    replaceRegistry(...args) { expect(authorized).toBe(snapshot); f.native.replaceRegistry(...args); },
  };
  const session = adoptFleetPendingProvisionSession(native, f.installation, f.context, () => {
    if (!current) throw new Error("authority expired"); authorized = snapshot;
  });
  const measured = session.measure(), command = f.recover(measured.observationSha256);
  const accepted = { status: "observed", observationSha256: measured.observationSha256, claim: measured.input.claim, replay: false };
  const started = { sequence: 1, phase: "provision_private_assets", workspaceId: command.workspaceIds[0], outcome: "started", at: "2026-11-23T02:02:03.004Z" };
  armed = true;
  expect(() => {
    session.claimRecover(command, accepted);
    session.checkpointRecover(command.operationId, started);
    session.checkpointRecover(command.operationId, { ...started, sequence: 2, outcome: "confirmed" });
  }).toThrow("authority expired");
  expect(writes()).toEqual(["job:prepared", "registry", "job:claimed", "job:claimed"].slice(0, allowed));
  expect(() => session.measure()).toThrow(); session.close(); expect(f.operations.filter(op => op === "close")).toHaveLength(1);
  expect(f.image.jobs[0]!.bytes).toEqual(sourceBytes); f.reopenOwner();
  const resumed = adoptFleetPendingProvisionSession(f.native, f.installation, f.context);
  const child = resumed.claimRecover(command, accepted);
  expect(child.record.checkpoints.map(checkpoint => checkpoint.outcome)).toEqual(allowed === 4 ? ["started"] : []);
  resumed.close();
});

it.each([3, 4, -4])("reopens the exact held child fence prefix %i without changing publication bytes", cut => {
  const f = admitted(); const command = { ...f.command, recoverySeedRef: randomUUID(), recoverySeedSha256: "f".repeat(64) }; const id = command.operationId, workspaceId = f.command.workspaceIds[0];
  expect(() => f.session.readRecoveryRegistry(id)).toThrow();
  f.session.claimRecover(command, f.observed);
  const prefix = Array.from({length: Math.abs(cut)}, (_, i) => ({sequence: i + 1, phase: i < 2 ? "provision_private_assets" : "startup_fence",
    workspaceId, outcome: i % 2 === 0 ? "started" : cut === -4 && i === 3 ? "unknown" : "confirmed", at: "2026-11-23T10:00:00.000Z"}));
  for (const entry of prefix) f.session.checkpointRecover(id, entry);
  const bytes = Buffer.from(f.image.jobs[1]!.bytes);
  if (cut === -4) expect(() => measureFleetExistingSnapshot(f.image, f.installation)).toThrow();
  else expect(measureFleetExistingSnapshot(f.image, f.installation).classification).toBe("pending-recovery");
  f.session.close(); f.reopenOwner();
  const reopened = adoptFleetPendingProvisionSession(f.native, f.installation, f.context); const start = f.operations.length;
  const child = reopened.claimRecover(command, f.observed); expect(child.record.checkpoints).toEqual(prefix);
  expect(child.record.status).toBe(cut === -4 ? "recovering" : "running");
  expect(reopened.readRecoveryRegistry(id)).toBe(f.image.current.toString());
  expect(() => reopened.readRecoveryRegistry(randomUUID())).toThrow();
  expect(f.operations.slice(start)).toEqual([]); expect(f.image.jobs[1]!.bytes).toEqual(bytes);
  f.image.jobs[1]!.bytes = Buffer.concat([bytes,Buffer.from("\n")]); expect(() => reopened.readRecoveryRegistry(id)).toThrow();
});

it.each(["original source", "wrong phase", "extra phase"])("rejects a canonical but disallowed fence prefix on %s", scenario => {
  const f = admitted("confirmed"), command = { ...f.command, recoverySeedRef: randomUUID(), recoverySeedSha256: "f".repeat(64) };
  const stamp = {workspaceId:command.workspaceIds[0], at:"2026-11-23T10:00:00.000Z"};
  if (scenario === "original source") {
    const source = appendFleetPublicationCheckpoint(f.source, {...stamp, sequence:3, phase:"startup_fence", outcome:"started"});
    f.image.jobs[0]!.bytes = Buffer.from(serializeFleetPublication(source));
  } else {
    f.session.claimRecover(command, f.observed);
    let n = 0;
    for (const phase of scenario === "extra phase" ? ["provision_private_assets","startup_fence"] : ["provision_private_assets"]) {
      for (const outcome of ["started","confirmed"]) f.session.checkpointRecover(command.operationId, {...stamp, sequence:++n, phase, outcome});
    }
    const child = parseFleetPublication(f.image.jobs[1]!.bytes);
    child.record = appendFleetCheckpoint(child.record, {...stamp, sequence:++n, phase:"runtime_start", outcome:"started"});
    f.image.jobs[1]!.bytes = Buffer.from(serializeFleetPublication(child));
  }
  f.session.close(); f.reopenOwner(); expect(() => measureFleetExistingSnapshot(f.image,f.installation)).toThrow();
  expect(() => adoptFleetPendingProvisionSession(f.native,f.installation,f.context)).toThrow();
});
