import { describe, expect, it } from "vitest";
import { appendFleetCheckpoint, createFleetJournalRecord, serializeFleetJournalRecord, transitionFleetJournal, type FleetJournalRecord } from "./fleet-journal-record.ts";
import { planFleetRetention } from "./fleet-lifecycle.ts";
import type { FleetRegistryRelease, FleetRegistryV2, FleetRegistryWorkspace } from "./fleet-registry.ts";

const targetId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const hostId = "33333333-3333-4333-8333-333333333333";
const generation = "44444444-4444-4444-8444-444444444444";
const operationId = "55555555-5555-4555-8555-555555555555";
const oldId = "66666666-6666-4666-8666-666666666666";
const at = "2026-11-23T01:02:03.004Z";
const phases = ["revoke_access", "stop_service", "disable_service", "confirm_stopped", "remove_site", "remove_environment", "confirm_retention"];

function release(): FleetRegistryRelease {
  return { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "momo-123", architecture: "arm64",
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz",
    sha256: "b".repeat(64), bytes: 12345, dataSchema: 2, readableSchemas: [2, 1] };
}

function workspace(slug: string, workspaceId: string, uid: number, port: number): FleetRegistryWorkspace {
  const home = `/var/lib/openmausbot/${slug}`;
  return { slug, host: `${slug}.example.test`, port, webhookPort: port + 1, status: "running", createdAt: at, accountCreated: true,
    reservation: { workspaceId, slug, unixUser: `omb-${slug}`, uid, gid: uid, home, dataDir: `${home}/.openmausbot`, port, webhookPort: port + 1 },
    currentRelease: release(), previousRelease: { ...release(), version: "1.2.2" }, activeJobId: null };
}

function registry(): FleetRegistryV2 {
  return { version: 2, hostId, generation, revision: 7, recoveryRequiredJobId: null, domain: "example.test", nextUid: 50004,
    nextPort: 8840, operator: "momo_operator", workspaces: { alpha: workspace("alpha", targetId, 50001, 8810),
      beta: workspace("beta", otherId, 50002, 8820) },
    tombstones: [{ reservation: workspace("old", oldId, 50003, 8830).reservation, jobId: otherId, purgedAt: at }] };
}

function command() {
  return { version: 1, operationId, kind: "remote", action: "retain", hostId, generation, expectedRevision: 7, workspaceIds: [targetId] };
}

function running() { return transitionFleetJournal(createFleetJournalRecord(command()), "running", null); }

function checkpoint(record: FleetJournalRecord, phase: string, outcome: "started" | "confirmed" | "failed" | "unknown", workspaceId: string | null = targetId) {
  return appendFleetCheckpoint(record, { sequence: record.checkpoints.length + 1, phase, workspaceId, outcome, at });
}

function confirmed(record: FleetJournalRecord, phase: string) {
  return checkpoint(checkpoint(record, phase, "started"), phase, "confirmed");
}

function allConfirmed() { return phases.reduce((record, phase) => confirmed(record, phase), running()); }
function succeeded() { return transitionFleetJournal(allConfirmed(), "succeeded", null); }
function retainedRegistry() {
  const result = registry();
  result.revision = 9;
  result.workspaces.alpha!.status = "retained";
  return result;
}

function plan() { return planFleetRetention(JSON.stringify(registry()), command()); }
const observe = (planner: ReturnType<typeof plan>, record: FleetJournalRecord) => planner.observe(serializeFleetJournalRecord(record), null);
const next = (phase: string) => ({ kind: "next", step: { phase, workspaceId: targetId } });

describe("fleet retained lifecycle planning", () => {
  it.each(["running", "suspended"] as const)("plans retention of a %s workspace without changing its reservation", (status) => {
    const source = registry(), input = command();
    source.workspaces.alpha!.status = status;
    const before = JSON.stringify(source);
    const planner = planFleetRetention(before, input);
    expect(planner.reservation).toEqual(source.workspaces.alpha!.reservation);
    expect(planner.steps).toEqual(phases.map((phase) => ({ phase, workspaceId: targetId })));
    expect(JSON.stringify(source)).toBe(before);
    source.workspaces.alpha!.reservation.uid = 99;
    input.workspaceIds[0] = otherId;
    expect(planner.reservation.uid).toBe(50001);
    expect(Object.isFrozen(planner.reservation)).toBe(true);
    expect(Object.isFrozen(planner.steps)).toBe(true);
    expect(planner.steps.every(Object.isFrozen)).toBe(true);
  });

  it("requires access revocation and stopped-process confirmation before removing ingress or credentials", () => {
    const planner = plan();
    let record = running();
    let previous = observe(planner, createFleetJournalRecord(command()));
    expect(previous.decision).toEqual({ kind: "queued" });
    for (const phase of phases) {
      previous = planner.observe(serializeFleetJournalRecord(record), previous.progress);
      expect(previous.decision).toEqual(next(phase));
      record = confirmed(record, phase);
    }
    previous = planner.observe(serializeFleetJournalRecord(record), previous.progress);
    expect(previous.decision).toEqual({ kind: "ready_to_finalize" });
    expect(() => planner.assertCompleted(JSON.stringify(retainedRegistry()), previous.progress)).toThrow(/not completed/);
    const done = planner.observe(serializeFleetJournalRecord(transitionFleetJournal(record, "succeeded", null)), previous.progress);
    expect(done.decision).toEqual({ kind: "complete" });
    expect(() => planner.assertCompleted(JSON.stringify(retainedRegistry()), done.progress)).not.toThrow();
  });

  it.each(phases)("requires observation instead of replay after losing the %s acknowledgement", (phase) => {
    const planner = plan();
    const before = phases.slice(0, phases.indexOf(phase)).reduce((record, item) => confirmed(record, item), running());
    const started = checkpoint(before, phase, "started");
    const expected = { kind: "observe", step: { phase, workspaceId: targetId } };
    expect(observe(planner, started).decision).toEqual(expected);
    expect(observe(planner, checkpoint(started, phase, "unknown")).decision).toEqual(expected);
    expect(observe(planner, checkpoint(started, phase, "failed")).decision).toEqual({ kind: "blocked", step: expected.step, errorCode: "execution_failed" });
  });

  it("rejects skipped, repeated, foreign-workspace and falsely completed phases", () => {
    const planner = plan();
    const first = confirmed(running(), phases[0]!);
    for (const record of [confirmed(running(), "remove_site"), confirmed(first, phases[0]!),
      checkpoint(running(), phases[0]!, "started", null), transitionFleetJournal(first, "succeeded", null)]) {
      expect(() => observe(planner, record)).toThrow(/history is inconsistent/);
    }
  });

  it("keeps terminal cancellation and explicit recovery errors closed", () => {
    const planner = plan();
    expect(observe(planner, transitionFleetJournal(createFleetJournalRecord(command()), "cancelled", null)).decision).toEqual({ kind: "cancelled" });
    expect(observe(planner, transitionFleetJournal(running(), "recovering", "identity_conflict")).decision)
      .toEqual({ kind: "blocked", step: { phase: "revoke_access", workspaceId: targetId }, errorCode: "identity_conflict" });
    expect(observe(planner, transitionFleetJournal(createFleetJournalRecord(command()), "failed", "host_offline")).decision)
      .toEqual({ kind: "blocked", step: { phase: "revoke_access", workspaceId: targetId }, errorCode: "host_offline" });
  });

  it("rejects lost checkpoints, rewritten observations and reversal after unknown effects", () => {
    const planner = plan();
    const started = checkpoint(confirmed(running(), "revoke_access"), "stop_service", "started");
    const observed = observe(planner, started);
    const rewritten = structuredClone(started);
    rewritten.checkpoints[0]!.at = "2026-11-23T01:02:03.003Z";
    for (const record of [running(), rewritten]) {
      expect(() => planner.observe(serializeFleetJournalRecord(record), observed.progress)).toThrow(/lost or rewrote/);
    }
    const unknown = planner.observe(serializeFleetJournalRecord(checkpoint(started, "stop_service", "unknown")), observed.progress);
    expect(() => planner.observe(serializeFleetJournalRecord(checkpoint(started, "stop_service", "confirmed")), unknown.progress)).toThrow(/lost or rewrote/);
  });

  it("binds progress to the exact base snapshot and requires an explicit prior observation", () => {
    const planner = plan(), record = serializeFleetJournalRecord(running());
    const progress = planner.observe(record, null).progress;
    const other = registry();
    other.workspaces.beta!.createdAt = "2026-11-23T01:02:04.004Z";
    expect(() => planFleetRetention(JSON.stringify(other), command()).observe(record, progress)).toThrow(/progress does not match/);
    expect(() => planner.observe(record, { ...progress })).toThrow(/progress does not match/);
    expect(() => Reflect.apply(planner.observe, null, [record])).toThrow(/progress does not match/);
    expect(plan().observe(record, progress).decision).toEqual(next("revoke_access"));
  });

  it("refuses a journal belonging to another command or operation", () => {
    const planner = plan();
    for (const input of [{ ...command(), operationId: oldId }, { ...command(), action: "suspend" }]) {
      const record = transitionFleetJournal(createFleetJournalRecord(input), "running", null);
      expect(() => observe(planner, record)).toThrow(/journal does not match/);
    }
  });

  it.each<[string, (result: FleetRegistryV2) => void]>([
    ["UID", (result) => { result.workspaces.alpha!.reservation.uid = 50009; }],
    ["GID", (result) => { result.workspaces.alpha!.reservation.gid = 50009; }],
    ["workspace identity", (result) => { result.workspaces.alpha!.reservation.workspaceId = operationId; }],
    ["account ownership", (result) => { result.workspaces.alpha!.accountCreated = false; }],
    ["release", (result) => { result.workspaces.alpha!.currentRelease = null; }],
    ["port reservation", (result) => { result.workspaces.alpha!.reservation.port = result.workspaces.alpha!.port = 8850; }],
    ["recovery fence", (result) => { result.recoveryRequiredJobId = operationId; }],
    ["active job", (result) => { result.workspaces.alpha!.activeJobId = operationId; }],
    ["running state", (result) => { result.workspaces.alpha!.status = "running"; }],
    ["unrelated workspace", (result) => { result.workspaces.beta!.status = "suspended"; }],
    ["prior tombstones", (result) => { result.tombstones = []; }],
    ["allocator", (result) => { result.nextUid--; }],
    ["revision", (result) => { result.revision--; }],
    ["removed reservation", (result) => { delete result.workspaces.alpha; }],
  ])("rejects a completed registry that changes the %s postcondition", (_label, change) => {
    const planner = plan();
    const { progress } = observe(planner, succeeded());
    const result = retainedRegistry();
    change(result);
    expect(() => planner.assertCompleted(JSON.stringify(result), progress)).toThrow(/registry does not match/);
  });

  it("requires issued completion evidence before checking any retained registry", () => {
    const planner = plan();
    const { progress } = observe(planner, succeeded());
    expect(() => planner.assertCompleted(JSON.stringify(retainedRegistry()), { ...progress })).toThrow(/not completed/);
    expect(() => planner.assertCompleted(JSON.stringify(retainedRegistry()), observe(planner, allConfirmed()).progress)).toThrow(/not completed/);
    expect(() => plan().assertCompleted(JSON.stringify(retainedRegistry()), progress)).not.toThrow();
  });

  it.each<[string, (source: FleetRegistryV2, input: ReturnType<typeof command>) => void]>([
    ["stale revision", (_source, input) => { input.expectedRevision--; }],
    ["foreign host", (_source, input) => { input.hostId = otherId; }],
    ["foreign generation", (_source, input) => { input.generation = otherId; }],
    ["busy unrelated workspace", (source) => { source.workspaces.beta!.activeJobId = otherId; }],
    ["host recovery", (source) => { source.recoveryRequiredJobId = otherId; }],
    ["retained target", (source) => { source.workspaces.alpha!.status = "retained"; }],
    ["partial provisioning", (source) => { source.workspaces.alpha!.status = "provisioning"; }],
    ["error target", (source) => { source.workspaces.alpha!.status = "error"; }],
    ["missing target", (_source, input) => { input.workspaceIds = [operationId]; }],
  ])("rejects %s before producing a lifecycle plan", (_label, change) => {
    const source = registry(), input = command();
    change(source, input);
    expect(() => planFleetRetention(JSON.stringify(source), input)).toThrow(/claim conflict/);
  });

  it("rejects another action, caller-supplied deletion paths and extra fields", () => {
    expect(() => planFleetRetention(JSON.stringify(registry()), { ...command(), action: "suspend" })).toThrow(/requires a retain command/);
    for (const input of [{ ...command(), home: "/tmp/elsewhere" }, { ...command(), seedRef: "../secrets" }, { ...command(), workspaceIds: [targetId, otherId] }]) {
      expect(() => planFleetRetention(JSON.stringify(registry()), input)).toThrow(/Invalid fleet/);
    }
    const unsafe = registry();
    unsafe.workspaces.alpha!.reservation.home = "/Users/zizimutou";
    expect(() => planFleetRetention(JSON.stringify(unsafe), command())).toThrow(/Invalid fleet registry/);
  });
});
