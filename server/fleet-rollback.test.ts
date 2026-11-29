import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appendFleetCheckpoint, createFleetJournalRecord, transitionFleetJournal, type FleetJournalRecord } from "./fleet-journal-record.ts";
import { serializeFleetPublication } from "./fleet-publication.ts";
import type { FleetRegistryRelease, FleetRegistryV2, FleetRegistryWorkspace } from "./fleet-registry.ts";
import { planFleetReleaseSelection } from "./fleet-release-selection.ts";
import { planFleetRollback } from "./fleet-rollback.ts";

const [alpha, beta, gamma, hostId, generation, job, rollback, other] = Array.from({ length: 8 }, (_, i) => {
  const n = `${i + 1}`;
  return `${n.repeat(8)}-${n.repeat(4)}-4${n.repeat(3)}-8${n.repeat(3)}-${n.repeat(12)}`;
}) as [string, string, string, string, string, string, string, string];
const ids = [alpha, beta, gamma];
const at = "2026-11-23T02:00:00.000Z";
const sha = (raw: string | Uint8Array) => createHash("sha256").update(raw).digest("hex");

function release(version: string, schema: number, key: string): FleetRegistryRelease {
  return { version, sourceCommit: key.repeat(40), buildId: `momo-${version}`, architecture: "arm64",
    url: `https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v${version}/momobot-${version}-linux-arm64.tar.gz`,
    sha256: key.repeat(64), bytes: 128, dataSchema: schema, readableSchemas: schema === 1 ? [1] : [1, 2] };
}
const previous = release("1.2.1", 1, "a");
const betaPrevious = release("1.2.2", 1, "b");
const upgraded = release("1.2.3", 2, "c");

function row(slug: string, index: number): FleetRegistryWorkspace {
  const port = 8810 + 10 * index, home = `/var/lib/openmausbot/${slug}`, uid = 50001 + index;
  return { slug, host: `${slug}.example.test`, port, webhookPort: port + 1, status: "running", createdAt: at,
    reservation: { workspaceId: ids[index]!, slug, unixUser: `omb-${slug}`, uid, gid: uid, home, dataDir: `${home}/.openmausbot`, port, webhookPort: port + 1 },
    currentRelease: index === 1 ? betaPrevious : previous, previousRelease: null, activeJobId: null };
}
function registry(): FleetRegistryV2 {
  return { version: 2, revision: 7, hostId, generation, recoveryRequiredJobId: null, domain: "example.test", nextPort: 8840, nextUid: 50004,
    workspaces: { alpha: row("alpha", 0), beta: row("beta", 1), gamma: row("gamma", 2) }, tombstones: [] };
}
function command(override: Record<string, unknown> = {}) {
  return { version: 1, kind: "remote", operationId: job, hostId, generation, expectedRevision: 7, workspaceIds: ids, action: "upgrade", release: upgraded, ...override };
}
function rollbackCommand(expectedRevision: number) {
  return { version: 1, kind: "remote", operationId: rollback, hostId, generation, expectedRevision, workspaceIds: ids, action: "rollback", sourceOperationId: job };
}
function start(record: FleetJournalRecord, phase: string, workspaceId: string | null) {
  return step(record, phase, workspaceId, "started");
}
function step(record: FleetJournalRecord, phase: string, workspaceId: string | null, outcome: "started" | "confirmed" | "unknown" | "failed") {
  return appendFleetCheckpoint(record, { sequence: record.checkpoints.length + 1, at, phase, workspaceId, outcome });
}
function confirm(record: FleetJournalRecord, phase: string, workspaceId: string | null) {
  return step(start(record, phase, workspaceId), phase, workspaceId, "confirmed");
}
function staged(input = command()) {
  return confirm(transitionFleetJournal(createFleetJournalRecord(input), "running", null), "verify_release", null);
}
function alphaCompleted() {
  return ["select_release", "restart", "health", "confirm_release"].reduce((r, phase) => confirm(r, phase, alpha), staged());
}
function betaHealthFailed() {
  const r = confirm(confirm(alphaCompleted(), "select_release", beta), "restart", beta);
  return step(start(r, "health", beta), "health", beta, "failed");
}
function source(record = betaHealthFailed(), update?: (r: FleetRegistryV2) => void) {
  const sourceRegistryRaw = JSON.stringify(registry());
  const current = registry();
  current.revision = 9;
  current.recoveryRequiredJobId = job;
  for (const row of Object.values(current.workspaces)) row.activeJobId = job;
  if (record.checkpoints.some((s) => s.phase === "confirm_release" && s.workspaceId === alpha && s.outcome === "confirmed")) {
    current.workspaces.alpha!.currentRelease = upgraded;
    current.workspaces.alpha!.previousRelease = previous;
  }
  update?.(current);
  const registryRaw = JSON.stringify(current);
  const sourcePublication = Buffer.from(serializeFleetPublication({ storageVersion: 1, record, publication: {
    phase: "committed", base: { revision: 7, sha256: sha(sourceRegistryRaw) }, claim: { revision: 8, sha256: "f".repeat(64) },
    final: { revision: 9, sha256: sha(registryRaw) }, outcome: "blocked", source: null,
  } }));
  return { sourceRegistryRaw, registryRaw, sourcePublication, input: rollbackCommand(current.revision), architecture: "arm64" as const };
}

const next = (workspaceId: string, phase: string) => ({ kind: "next", step: { workspaceId, phase } });
function publication(base: ReturnType<typeof source>, record: FleetJournalRecord, sourceSha256 = sha(base.sourcePublication), committed = true, finalSha256 = "e".repeat(64)) {
  return Buffer.from(serializeFleetPublication({ storageVersion: 1, record, publication: {
    phase: record.status === "queued" ? "prepared" : record.status === "succeeded" ? committed ? "committed" : "finalizing" : "claimed",
    base: { revision: base.input.expectedRevision, sha256: sha(base.registryRaw) }, claim: { revision: base.input.expectedRevision + 1, sha256: "d".repeat(64) },
    final: record.status === "succeeded" ? { revision: base.input.expectedRevision + 2, sha256: finalSha256 } : null,
    outcome: record.status === "succeeded" ? "succeeded" : null,
    source: { operationId: base.input.sourceOperationId, storageSha256: sourceSha256 },
  } }));
}
function ready(base: Parameters<typeof planFleetRollback>[0] = source()) {
  const plan = planFleetRollback(base);
  if (plan.kind !== "ready") throw new Error(`expected plan: ${plan.kind}`);
  return plan;
}
function observations(workspaceId: string, phase = "restart") {
  const isBeta = workspaceId === beta;
  const verifiedInstalledRelease = isBeta ? betaPrevious : previous;
  const selection = planFleetReleaseSelection({ slug: isBeta ? "beta" : "alpha", previousRelease: upgraded, selectedRelease: verifiedInstalledRelease, architecture: "arm64" });
  return { workspaceId, verifiedInstalledRelease, dataSchema: 1, dropInBytes: Buffer.from(phase === "restart" ? selection.selectedContent : selection.previousContent) };
}

describe("Fleet rollback sequencing", () => {
  it("uses only changed source targets in reverse, retaining the full command scope and source journal", () => {
    const base = source();
    const original = Buffer.from(base.sourcePublication);
    const plan = ready(base);
    expect(plan.targets.map((row) => [row.workspaceId, row.release.version])).toEqual([[beta, "1.2.2"], [alpha, "1.2.1"]]);
    expect(plan.sourceStorageSha256).toBe(sha(original));
    const target = plan.targets[0]!;
    expect(target.selection.observe(Buffer.from(target.selection.previousContent))).toBe("previous");
    expect(target.selection.selectedContent).toContain(`/opt/momo/releases/${betaPrevious.version}-${betaPrevious.sha256}/`);
    let record = transitionFleetJournal(createFleetJournalRecord(base.input), "running", null);
    let progress = null;
    for (const [workspaceId, phase] of [
      [beta, "verify_previous_release"], [alpha, "verify_previous_release"],
      [beta, "select_release"], [beta, "restart"], [beta, "health"], [beta, "confirm_release"],
      [alpha, "select_release"], [alpha, "restart"], [alpha, "health"], [alpha, "confirm_release"],
    ] as const) {
      const observed = plan.observe(publication(base, record), progress, observations(workspaceId, phase));
      expect(observed.decision).toEqual(next(workspaceId, phase));
      record = confirm(record, phase, workspaceId);
      progress = observed.progress;
    }
    const observed = plan.observe(publication(base, record), progress, null);
    expect(observed.decision).toEqual({ kind: "ready_to_finalize" });
    const succeeded = transitionFleetJournal(record, "succeeded", null);
    const finalizing = plan.observe(publication(base, succeeded, sha(original), false), observed.progress, null);
    expect(finalizing.decision).toEqual({ kind: "observe_finalization" });
    const completed = plan.observe(publication(base, succeeded), finalizing.progress, null);
    expect(completed.decision).toEqual({ kind: "recorded_complete" });
    expect(() => plan.observe(publication(base, succeeded, sha(original), false), completed.progress, null)).toThrow(/progress/i);
    expect(() => plan.observe(publication(base, succeeded, sha(original), true, "a".repeat(64)), finalizing.progress, null)).toThrow(/progress/i);
    expect(base.sourcePublication).toEqual(original);
  });

  it("requires exact observed bytes to settle the source's unconfirmed selection", () => {
    const selected = start(alphaCompleted(), "select_release", beta);
    const base = source(step(selected, "select_release", beta, "unknown"));
    const pending = planFleetRollback(base);
    if (pending.kind !== "reconcile_source") throw new Error(`expected reconciliation: ${pending.kind}`);
    expect(pending.workspaceId).toBe(beta);
    const withBytes = (bytes: Uint8Array | null) => planFleetRollback({ ...base, sourceSelection: { workspaceId: beta, bytes } });
    expect(withBytes(null)).toMatchObject({ kind: "blocked", errorCode: "identity_conflict", workspaceId: beta });
    expect(withBytes(Buffer.from(pending.selection.previousContent + "\n"))).toMatchObject({ kind: "blocked", errorCode: "identity_conflict" });
    expect(withBytes(Buffer.from(pending.selection.previousContent))).toMatchObject({ kind: "ready", targets: [{ workspaceId: alpha }] });
    expect(withBytes(Buffer.from(pending.selection.selectedContent))).toMatchObject({ kind: "ready", targets: [{ workspaceId: beta }, { workspaceId: alpha }] });
    expect(() => planFleetRollback({ ...base, sourceSelection: { workspaceId: gamma, bytes: Buffer.from(pending.selection.selectedContent) } })).toThrow(/selection observation/i);
  });

  it("preserves resolved source selection in child checkpoints when a new process reconstructs the plan", () => {
    const selected = start(alphaCompleted(), "select_release", beta);
    const base = source(step(selected, "select_release", beta, "unknown"));
    const pending = planFleetRollback(base);
    if (pending.kind !== "reconcile_source") throw new Error(`expected reconciliation: ${pending.kind}`);
    const live = { ...base, sourceSelection: { workspaceId: beta, bytes: Buffer.from(pending.selection.selectedContent) } };
    const planned = ready(live);
    let record = transitionFleetJournal(createFleetJournalRecord(base.input), "running", null);
    expect(planned.observe(publication(base, record), null, null).decision).toEqual(next(beta, "reconcile_source_selected"));
    record = confirm(record, "reconcile_source_selected", beta);
    record = confirm(confirm(confirm(record, "verify_previous_release", beta), "verify_previous_release", alpha), "select_release", beta);
    const observedAfter = { ...base, rollbackHistory: publication(base, record) };
    const resumed = ready(observedAfter);
    expect(resumed.targets.map(({ workspaceId }) => workspaceId)).toEqual([beta, alpha]);
    expect(resumed.observe(observedAfter.rollbackHistory, null, observations(beta)).decision).toEqual(next(beta, "restart"));
    expect(() => planFleetRollback({ ...observedAfter, rollbackHistory: publication(base, record, "0".repeat(64)) })).toThrow(/journal/i);
    const running = transitionFleetJournal(createFleetJournalRecord(base.input), "running", null);
    const notConfirmed = start(running, "reconcile_source_selected", beta);
    expect(planFleetRollback({ ...base, rollbackHistory: publication(base, notConfirmed) })).toMatchObject({ kind: "reconcile_source", workspaceId: beta });
    expect(ready({ ...live, rollbackHistory: publication(base, notConfirmed) }).observe(publication(base, notConfirmed), null, null).decision)
      .toEqual({ kind: "observe", step: { phase: "reconcile_source_selected", workspaceId: beta } });
    const previousSelection = { ...base, sourceSelection: { workspaceId: beta, bytes: Buffer.from(pending.selection.previousContent) } };
    expect(planFleetRollback({ ...previousSelection, rollbackHistory: publication(base, notConfirmed) })).toMatchObject({ kind: "blocked", errorCode: "identity_conflict" });
    expect(() => planFleetRollback({ ...previousSelection, rollbackHistory: observedAfter.rollbackHistory })).toThrow(/already recorded/i);
    expect(() => resumed.observe(publication(base, confirm(running, "reconcile_source_previous", beta)), null, null)).toThrow(/progress/i);
    expect(() => resumed.observe(publication(base, confirm(running, "reconcile_source_selected", beta)), null, null)).toThrow(/progress/i);
    expect(() => planFleetRollback({ ...base, rollbackHistory: publication(base, confirm(running, "verify_previous_release", alpha)) })).toThrow(/journal/i);
    const unrelated = transitionFleetJournal(createFleetJournalRecord({ ...base.input, operationId: other }), "running", null);
    expect(() => planFleetRollback({ ...base, rollbackHistory: publication(base, unrelated) })).toThrow(/journal/i);
    const forked = JSON.parse(Buffer.from(observedAfter.rollbackHistory).toString());
    forked.publication.base.sha256 = "0".repeat(64);
    expect(() => planFleetRollback({ ...base, rollbackHistory: Buffer.from(serializeFleetPublication(forked)) })).toThrow(/journal/i);
  });

  it("durably settles a source selection that never changed before allowing an empty rollback to finalize", () => {
    const selected = start(staged(), "select_release", alpha);
    const base = source(step(selected, "select_release", alpha, "unknown"));
    const pending = planFleetRollback(base);
    if (pending.kind !== "reconcile_source") throw new Error(`expected reconciliation: ${pending.kind}`);
    const plan = ready({ ...base, sourceSelection: { workspaceId: alpha, bytes: Buffer.from(pending.selection.previousContent) } });
    expect(plan.targets).toEqual([]);
    const running = transitionFleetJournal(createFleetJournalRecord(base.input), "running", null);
    expect(plan.observe(publication(base, running), null, null).decision).toEqual(next(alpha, "reconcile_source_previous"));
    const rollbackHistory = publication(base, confirm(running, "reconcile_source_previous", alpha));
    const resumed = ready({ ...base, rollbackHistory });
    expect(resumed.targets).toEqual([]);
    expect(resumed.observe(rollbackHistory, null, null).decision).toEqual({ kind: "ready_to_finalize" });
  });

  it("requires source runtime reconciliation when the upgrade restart acknowledgement was lost", () => {
    const restarted = start(confirm(alphaCompleted(), "select_release", beta), "restart", beta);
    const base = source(step(restarted, "restart", beta, "unknown"));
    expect(planFleetRollback(base)).toEqual({ kind: "reconcile_source_step", phase: "restart", workspaceId: beta });
    const failedRestart = source(step(restarted, "restart", beta, "failed"));
    expect(planFleetRollback(failedRestart)).toEqual({ kind: "reconcile_source_step", phase: "restart", workspaceId: beta });
  });

  it("refuses unbound source, stale or forked snapshots, changed scope and an unrecognized durable step", () => {
    const base = source();
    for (const input of [{ ...base.input, sourceOperationId: other }, { ...base.input, hostId: other }, { ...base.input, generation: other },
      { ...base.input, expectedRevision: 8 }, { ...base.input, workspaceIds: [beta, alpha, gamma] }, { ...base.input, workspaceIds: [beta, alpha] }]) {
      expect(() => planFleetRollback({ ...base, input })).toThrow(/rollback/i);
    }
    expect(() => planFleetRollback({ ...base, sourceRegistryRaw: base.sourceRegistryRaw + "\n" })).toThrow(/rollback/i);
    expect(() => planFleetRollback({ ...base, registryRaw: base.registryRaw + "\n" })).toThrow(/rollback/i);
    expect(() => planFleetRollback(source(betaHealthFailed(), (r) => { r.workspaces.gamma!.activeJobId = other; }))).toThrow(/rollback/i);
    expect(() => planFleetRollback(source(betaHealthFailed(), (r) => { r.workspaces.alpha!.previousRelease = betaPrevious; }))).toThrow(/release/i);
    expect(() => planFleetRollback(source(betaHealthFailed(), (r) => { r.workspaces.alpha!.currentRelease = previous; r.workspaces.alpha!.previousRelease = null; }))).toThrow(/release/i);
    expect(() => planFleetRollback(source(transitionFleetJournal(confirm(staged(), "select_release", gamma), "failed", "execution_failed")))).toThrow(/history/i);
  });

  it("does not manufacture rollback effects when the source changed nothing, including selecting the same release", () => {
    const stopped = transitionFleetJournal(staged(), "failed", "artifact_invalid");
    expect(planFleetRollback(source(stopped))).toMatchObject({ kind: "nothing_changed" });
    const sameRelease = confirm(staged(command({ release: previous })), "select_release", alpha);
    expect(planFleetRollback(source(transitionFleetJournal(sameRelease, "failed", "execution_failed")))).toMatchObject({ kind: "nothing_changed" });
  });

  it("refuses missing, wrong or not yet observed previous artifacts before selection, and rechecks at restart", () => {
    const base = source();
    const plan = ready(base);
    const record = transitionFleetJournal(createFleetJournalRecord(base.input), "running", null);
    const raw = publication(base, record);
    expect(plan.observe(raw, null, null).decision).toEqual({ kind: "inspect_previous", step: { phase: "verify_previous_release", workspaceId: beta } });
    for (const verifiedInstalledRelease of [null, previous, { ...betaPrevious, buildId: "wrong-build" }]) {
      expect(plan.observe(raw, null, { ...observations(beta), verifiedInstalledRelease }).decision).toMatchObject({ kind: "blocked", errorCode: "artifact_invalid", step: { workspaceId: beta } });
    }
    const verified = confirm(confirm(record, "verify_previous_release", beta), "verify_previous_release", alpha);
    expect(plan.observe(publication(base, verified), null, { ...observations(beta), verifiedInstalledRelease: null }).decision).toMatchObject({ kind: "blocked", errorCode: "artifact_invalid", step: { phase: "select_release", workspaceId: beta } });
    const selected = confirm(verified, "select_release", beta);
    expect(plan.observe(publication(base, selected), null, { ...observations(beta), verifiedInstalledRelease: null }).decision).toMatchObject({ kind: "blocked", errorCode: "artifact_invalid", step: { phase: "restart", workspaceId: beta } });
  });

  it("requires a measured schema before restart and distinguishes incompatible data from unreadable evidence", () => {
    const base = source();
    const plan = ready(base);
    let record = transitionFleetJournal(createFleetJournalRecord(base.input), "running", null);
    record = confirm(confirm(confirm(record, "verify_previous_release", beta), "verify_previous_release", alpha), "select_release", beta);
    for (const dataSchema of [null, 0, NaN]) {
      expect(plan.observe(publication(base, record), null, { ...observations(beta), dataSchema }).decision).toMatchObject({ kind: "blocked", errorCode: "operator_required", step: { phase: "restart" } });
    }
    expect(plan.observe(publication(base, record), null, { ...observations(beta), dataSchema: 2 }).decision).toMatchObject({ kind: "blocked", errorCode: "backup_restore_required", step: { phase: "restart" } });
    expect(plan.observe(publication(base, record), null, observations(alpha)).decision).toMatchObject({ kind: "inspect_previous", step: { phase: "restart", workspaceId: beta } });
    for (const dropInBytes of [null, observations(beta, "select_release").dropInBytes, observations(alpha).dropInBytes]) {
      expect(plan.observe(publication(base, record), null, { ...observations(beta), dropInBytes }).decision).toMatchObject({ kind: "blocked", errorCode: "identity_conflict" });
    }
    expect(plan.observe(publication(base, record), null, observations(beta)).decision).toEqual(next(beta, "restart"));
  });

  it("a fresh process observes in-flight rollback restart and health from disk without changing the source", () => {
    const selected = start(alphaCompleted(), "select_release", beta);
    const base = source(step(selected, "select_release", beta, "unknown"));
    const dir = mkdtempSync(join(tmpdir(), "momo-fleet-rollback-"));
    try {
      writeFileSync(join(dir, "source.bin"), base.sourcePublication, { flag: "wx", mode: 0o600 });
      writeFileSync(join(dir, "input.json"), JSON.stringify({
        input: base.input, architecture: base.architecture, registryRaw: base.registryRaw, sourceRegistryRaw: base.sourceRegistryRaw,
      }), { flag: "wx", mode: 0o600 });
      const runner = `
        import { readFileSync } from 'node:fs';
        import { planFleetRollback } from ${JSON.stringify(new URL('./fleet-rollback.ts', import.meta.url).href)};
        const rollbackHistory = readFileSync('rollback.bin');
        const plan = planFleetRollback({ ...JSON.parse(readFileSync('input.json', 'utf8')), sourcePublication: readFileSync('source.bin'), rollbackHistory });
        if (plan.kind !== 'ready') throw new Error(plan.kind);
        const { decision } = plan.observe(rollbackHistory, null, null);
        process.stdout.write(JSON.stringify({ decision, targets: plan.targets.map(row => row.workspaceId) }));
      `;
      let r = transitionFleetJournal(createFleetJournalRecord(base.input), "running", null);
      r = confirm(r, "reconcile_source_selected", beta);
      r = confirm(confirm(confirm(r, "verify_previous_release", beta), "verify_previous_release", alpha), "select_release", beta);
      const restart = start(r, "restart", beta);
      const health = start(step(restart, "restart", beta, "confirmed"), "health", beta);
      for (const [record, phase] of [[restart, "restart"], [health, "health"]] as const) {
        writeFileSync(join(dir, "rollback.bin"), publication(base, record), { mode: 0o600 });
        const raw = execFileSync(process.execPath, ["--input-type=module", "--eval", runner], {
          cwd: dir, env: { HOME: dir, TMPDIR: dir }, timeout: 5_000, encoding: "utf8",
        });
        expect(JSON.parse(raw)).toEqual({ decision: { kind: "observe", step: { phase, workspaceId: beta } }, targets: [beta, alpha] });
        expect(readFileSync(join(dir, "source.bin"))).toEqual(base.sourcePublication);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(existsSync(dir)).toBe(false);
  });

  it("never advances another target on rollback failure or repeats an already started restart or health", () => {
    const base = source();
    const plan = ready(base);
    let record = transitionFleetJournal(createFleetJournalRecord(base.input), "running", null);
    record = confirm(confirm(confirm(record, "verify_previous_release", beta), "verify_previous_release", alpha), "select_release", beta);
    const restart = start(record, "restart", beta);
    expect(plan.observe(publication(base, restart), null, null).decision).toEqual({ kind: "observe", step: { phase: "restart", workspaceId: beta } });
    const health = start(step(restart, "restart", beta, "confirmed"), "health", beta);
    const observed = plan.observe(publication(base, health), null, null);
    expect(observed.decision).toEqual({ kind: "observe", step: { phase: "health", workspaceId: beta } });
    const failed = step(health, "health", beta, "failed");
    expect(plan.observe(publication(base, failed), observed.progress, null).decision).toMatchObject({ kind: "blocked", step: { phase: "health", workspaceId: beta } });
    expect(() => plan.observe(publication(base, record), observed.progress, null)).toThrow(/progress/i);
    expect(() => plan.observe(publication(base, record, "0".repeat(64)), null, null)).toThrow(/journal/i);
  });
});
