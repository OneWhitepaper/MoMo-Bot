import { describe, expect, it } from "vitest";
import { appendFleetCheckpoint, createFleetJournalRecord, serializeFleetJournalRecord, transitionFleetJournal, type FleetJournalRecord } from "./fleet-journal-record.ts";
import type { FleetRegistryRelease, FleetRegistryV2, FleetRegistryWorkspace } from "./fleet-registry.ts";
import { planFleetUpgrade } from "./fleet-upgrade.ts";

const alphaId = "11111111-1111-4111-8111-111111111111";
const betaId = "22222222-2222-4222-8222-222222222222";
const gammaId = "33333333-3333-4333-8333-333333333333";
const suspendedId = "44444444-4444-4444-8444-444444444444";
const hostId = "55555555-5555-4555-8555-555555555555";
const generation = "66666666-6666-4666-8666-666666666666";
const operationId = "77777777-7777-4777-8777-777777777777";
const otherJobId = "88888888-8888-4888-8888-888888888888";
const at = "2026-11-22T02:00:00.000Z";

function release(version = "1.2.3", dataSchema = 2): FleetRegistryRelease {
  return { version, sourceCommit: "e".repeat(40), buildId: `momo-${version}`, architecture: "arm64",
    url: `https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v${version}/momobot-${version}-linux-arm64.tar.gz`,
    sha256: (dataSchema === 1 ? "a" : "b").repeat(64), bytes: 32, dataSchema, readableSchemas: dataSchema === 1 ? [1] : [1, 2] };
}

function row(slug: string, workspaceId: string, offset: number, status: FleetRegistryWorkspace["status"] = "running"): FleetRegistryWorkspace {
  const home = `/var/lib/openmausbot/${slug}`;
  const port = 8810 + offset * 10;
  return { slug, host: `${slug}.example.test`, status, port, webhookPort: port + 1, createdAt: at,
    reservation: { slug, workspaceId, unixUser: `omb-${slug}`, uid: 50001 + offset, gid: 50001 + offset,
      home, dataDir: `${home}/.openmausbot`, port, webhookPort: port + 1 },
    currentRelease: release("1.2.2", 1), previousRelease: null, activeJobId: null };
}

function registry(): FleetRegistryV2 {
  return { version: 2, hostId, generation, revision: 7, recoveryRequiredJobId: null, domain: "example.test", nextUid: 50005,
    nextPort: 8850, workspaces: { gamma: row("gamma", gammaId, 2), alpha: row("alpha", alphaId, 0), beta: row("beta", betaId, 1),
      delta: row("delta", suspendedId, 3, "suspended") }, tombstones: [] };
}

function command(workspaceIds = [alphaId, betaId, gammaId]) {
  return { version: 1, operationId, kind: "remote", hostId, generation, expectedRevision: 7, action: "upgrade", workspaceIds, release: release() };
}

function running(input = command()) {
  return transitionFleetJournal(createFleetJournalRecord(input), "running", null);
}

function checkpoint(record: FleetJournalRecord, phase: string, workspaceId: string | null, outcome: "started" | "confirmed" | "failed" | "unknown") {
  return appendFleetCheckpoint(record, { sequence: record.checkpoints.length + 1, phase, workspaceId, outcome, at });
}

function confirmed(record: FleetJournalRecord, phase: string, workspaceId: string | null) {
  return checkpoint(checkpoint(record, phase, workspaceId, "started"), phase, workspaceId, "confirmed");
}

function throughAlpha() {
  return ["select_release", "restart", "health", "confirm_release"].reduce(
    (record, phase) => confirmed(record, phase, alphaId), confirmed(running(), "verify_release", null),
  );
}

const next = (workspaceId: string | null, phase: string) => ({ kind: "next", step: { workspaceId, phase } });
const decision = (plan: ReturnType<typeof planFleetUpgrade>, raw: string) => plan.observe(raw, null).decision;

describe("fleet upgrade sequencing", () => {
  it("stages one release before advancing each target in its snapshotted order", () => {
    const input = command([betaId, alphaId, gammaId]);
    const plan = planFleetUpgrade(JSON.stringify(registry()), input, "arm64");
    expect(plan.targets.map((target) => target.workspaceId)).toEqual([betaId, alphaId, gammaId]);
    expect(plan.targets[0]).toMatchObject({ slug: "beta", port: 8820, previousRelease: { version: "1.2.2", dataSchema: 1, readableSchemas: [1] } });
    const [beta, alpha] = plan.targets.map(({ selection }) => selection);
    expect(beta.path).toBe("/etc/systemd/system/openmausbot@beta.service.d/90-momo-release.conf");
    expect(alpha.path).toBe("/etc/systemd/system/openmausbot@alpha.service.d/90-momo-release.conf");
    expect(beta.observe(Buffer.from(beta.previousContent))).toBe("previous");
    expect(beta.observe(Buffer.from(beta.selectedContent))).toBe("selected");
    expect(beta.observe(Buffer.from(alpha.selectedContent))).toBe("conflict");
    input.workspaceIds.reverse();
    input.release.sha256 = "d".repeat(64);
    const original = command([betaId, alphaId, gammaId]);
    expect(plan.release).toMatchObject({ version: "1.2.3", sha256: "b".repeat(64) });
    let observed = plan.observe(serializeFleetJournalRecord(createFleetJournalRecord(original)), null);
    expect(observed.decision).toEqual({ kind: "queued" });
    let record = running(original);
    for (const [workspaceId, phase] of [
      [null, "verify_release"],
      [betaId, "select_release"], [betaId, "restart"], [betaId, "health"], [betaId, "confirm_release"],
      [alphaId, "select_release"], [alphaId, "restart"], [alphaId, "health"], [alphaId, "confirm_release"],
      [gammaId, "select_release"], [gammaId, "restart"], [gammaId, "health"], [gammaId, "confirm_release"],
    ] as const) {
      observed = plan.observe(serializeFleetJournalRecord(record), observed.progress);
      expect(observed.decision).toEqual(next(workspaceId, phase));
      record = confirmed(record, phase, workspaceId);
    }
    observed = plan.observe(serializeFleetJournalRecord(record), observed.progress);
    expect(observed.decision).toEqual({ kind: "ready_to_finalize" });
    const terminal = plan.observe(serializeFleetJournalRecord(transitionFleetJournal(record, "succeeded", null)), observed.progress);
    expect(terminal.decision).toEqual({ kind: "complete" });
  });

  it("stops after the second workspace fails health and retains the failed phase", () => {
    const plan = planFleetUpgrade(JSON.stringify(registry()), command(), "arm64");
    const restarted = confirmed(confirmed(throughAlpha(), "select_release", betaId), "restart", betaId);
    const failedHealth = checkpoint(checkpoint(restarted, "health", betaId, "started"), "health", betaId, "failed");
    expect(decision(plan, serializeFleetJournalRecord(failedHealth))).toEqual({ kind: "blocked", errorCode: "execution_failed",
      step: { workspaceId: betaId, phase: "health" } });
  });

  it("requires observation after restart acknowledgement loss without replaying the first workspace", () => {
    const plan = planFleetUpgrade(JSON.stringify(registry()), command(), "arm64");
    const selected = confirmed(throughAlpha(), "select_release", betaId);
    const started = checkpoint(selected, "restart", betaId, "started");
    expect(decision(plan, serializeFleetJournalRecord(started))).toEqual({ kind: "observe", step: { workspaceId: betaId, phase: "restart" } });
    const unknown = checkpoint(started, "restart", betaId, "unknown");
    expect(decision(plan, serializeFleetJournalRecord(unknown))).toEqual({ kind: "observe", step: { workspaceId: betaId, phase: "restart" } });
    const reconciled = checkpoint(started, "restart", betaId, "confirmed");
    expect(decision(plan, serializeFleetJournalRecord(reconciled))).toEqual(next(betaId, "health"));
  });

  it("rejects a journal that has lost or rewritten a durably observed checkpoint", () => {
    const plan = planFleetUpgrade(JSON.stringify(registry()), command(), "arm64");
    const beforeRestart = confirmed(throughAlpha(), "select_release", betaId);
    const started = checkpoint(beforeRestart, "restart", betaId, "started");
    const observed = plan.observe(serializeFleetJournalRecord(started), null);
    expect(observed.decision).toEqual({ kind: "observe", step: { workspaceId: betaId, phase: "restart" } });
    const rewritten = appendFleetCheckpoint(beforeRestart, { sequence: started.checkpoints.length, phase: "restart", workspaceId: betaId, outcome: "started", at: "2026-11-22T02:00:01.000Z" });
    for (const record of [beforeRestart, rewritten, running()]) {
      expect(() => plan.observe(serializeFleetJournalRecord(record), observed.progress)).toThrow("Fleet upgrade journal lost or rewrote observed progress");
    }
    const recovered = checkpoint(started, "restart", betaId, "confirmed");
    expect(plan.observe(serializeFleetJournalRecord(recovered), observed.progress).decision).toEqual(next(betaId, "health"));
  });

  it("only accepts an observation issued for this job and its original registry snapshot", () => {
    const originalPlan = planFleetUpgrade(JSON.stringify(registry()), command(), "arm64");
    const original = serializeFleetJournalRecord(running());
    const observed = originalPlan.observe(original, null);
    const otherWorkspace = registry();
    otherWorkspace.workspaces.alpha!.currentRelease = release("1.1.0", 1);
    const foreignPlan = planFleetUpgrade(JSON.stringify(otherWorkspace), command(), "arm64");
    expect(() => foreignPlan.observe(original, observed.progress)).toThrow("Fleet upgrade progress does not match the plan");
    expect(() => originalPlan.observe(original, { ...observed.progress })).toThrow("Fleet upgrade progress does not match the plan");
    const resumed = planFleetUpgrade(JSON.stringify(registry()), command(), "arm64");
    expect(resumed.observe(original, observed.progress).decision).toEqual(next(null, "verify_release"));
  });

  it("requires callers to state whether there is an earlier observation to preserve", () => {
    const plan = planFleetUpgrade(JSON.stringify(registry()), command(), "arm64");
    const journal = serializeFleetJournalRecord(running());
    expect(() => Reflect.apply(plan.observe, null, [journal])).toThrow("Fleet upgrade progress does not match the plan");
    expect(Reflect.apply(plan.observe, null, [journal, null]).decision).toEqual(next(null, "verify_release"));
  });

  it("does not release upgrade after an unconfirmed or failed artifact verification", () => {
    const plan = planFleetUpgrade(JSON.stringify(registry()), command(), "arm64");
    const verifying = checkpoint(running(), "verify_release", null, "started");
    expect(decision(plan, serializeFleetJournalRecord(verifying))).toEqual({ kind: "observe", step: { workspaceId: null, phase: "verify_release" } });
    expect(decision(plan, serializeFleetJournalRecord(checkpoint(verifying, "verify_release", null, "failed")))).toEqual({ kind: "blocked", errorCode: "execution_failed",
      step: { workspaceId: null, phase: "verify_release" } });
  });

  it("rejects a later workspace, skipped phase and incomplete success claims in the journal", () => {
    const plan = planFleetUpgrade(JSON.stringify(registry()), command(), "arm64");
    const staged = confirmed(running(), "verify_release", null);
    for (const record of [confirmed(staged, "select_release", betaId), confirmed(staged, "restart", alphaId),
      transitionFleetJournal(throughAlpha(), "succeeded", null)]) {
      expect(() => decision(plan, serializeFleetJournalRecord(record))).toThrow("Fleet upgrade history is inconsistent with the plan");
    }
  });

  it("binds a resumed plan to the exact job and artifact commitment", () => {
    const plan = planFleetUpgrade(JSON.stringify(registry()), command(), "arm64");
    for (const input of [{ ...command(), operationId: otherJobId }, { ...command(), release: { ...release(), sha256: "c".repeat(64) } }, command([betaId, alphaId, gammaId])]) {
      expect(() => decision(plan, serializeFleetJournalRecord(running(input)))).toThrow("Fleet upgrade journal does not match the plan");
    }
  });

  it("rejects stale and foreign registries and host recovery fences before choosing any steps", () => {
    for (const state of [{ ...registry(), revision: 8 }, { ...registry(), hostId: otherJobId }, { ...registry(), generation: otherJobId },
      { ...registry(), recoveryRequiredJobId: otherJobId }, { ...registry(), workspaces: { ...registry().workspaces, delta: { ...registry().workspaces.delta!, activeJobId: otherJobId } } }]) {
      expect(() => planFleetUpgrade(JSON.stringify(state), command(), "arm64")).toThrow("Fleet upgrade registry is stale, foreign or busy");
    }
  });

  it("rejects a suspended, missing or release-unbound target rather than silently changing the requested set", () => {
    for (const target of [suspendedId, otherJobId]) {
      expect(() => planFleetUpgrade(JSON.stringify(registry()), command([alphaId, target]), "arm64")).toThrow("Fleet upgrade target is not a running workspace with a known release");
    }
    const state = registry();
    state.workspaces.beta!.currentRelease = null;
    expect(() => planFleetUpgrade(JSON.stringify(state), command(), "arm64")).toThrow("Fleet upgrade target is not a running workspace with a known release");
  });

  it("rejects a release that cannot open a target's declared data schema", () => {
    const incompatible = { ...release(), readableSchemas: [2] };
    expect(() => planFleetUpgrade(JSON.stringify(registry()), { ...command(), release: incompatible }, "arm64")).toThrow("Fleet upgrade cannot read a target's declared data schema");
  });
});
