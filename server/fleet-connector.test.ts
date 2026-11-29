import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import { createFleetConnector, initialFleetConnectorCheckpoint, type FleetJournalBridge } from "./fleet-connector.ts";
import { appendFleetCheckpoint, createFleetJournalRecord, serializeFleetJournalRecord, transitionFleetJournal } from "./fleet-journal-record.ts";
import type { FleetPlatformClaim, FleetPlatformReceipt } from "./fleet-platform-client.ts";

const now = Date.parse("2026-11-23T01:00:00.000Z");
type Grant = Extract<FleetPlatformClaim, { status: "claimed" }>;

function fixture() {
  const identity = { hostId: randomUUID(), generation: randomUUID() };
  const workspaceId = randomUUID(), jobId = randomUUID();
  let checkpoint: unknown = initialFleetConnectorCheckpoint(identity);
  const store = { async write(value: unknown) { checkpoint = structuredClone(value); }, async read() { return structuredClone(checkpoint); } };
  const registration = encodeFleetRegistration({ requestId: randomUUID(), hostId: identity.hostId,
    action: "suspend", expectedRevision: 3, workspaceIds: [workspaceId] })!;
  const grant = (claimId: string): Grant => ({ status: "claimed", jobId, claimId, generation: identity.generation, input: registration.input,
    inputDigest: registration.digest, expiresAt: new Date(now + 100_000).toISOString() });
  const claim = vi.fn(async (claimId: string): Promise<FleetPlatformClaim> => grant(claimId));
  const events = new Map<number, FleetPlatformReceipt>();
  const sendReceipt = vi.fn(async (event: FleetPlatformReceipt) => {
    const replay = events.has(event.sequence);
    expect(events.get(event.sequence) ?? event).toStrictEqual(event);
    events.set(event.sequence, event);
    return { status: "accepted" as const, sequence: event.sequence, replay };
  });
  const records = new Map<string, string>();
  const journal = {
    activeOperation: vi.fn(async (): Promise<string | null> => null),
    read: vi.fn(async (id: string) => records.get(id) ?? null),
    submit: vi.fn(async (lease: Parameters<FleetJournalBridge["submit"]>[0]) => {
      const { operationId } = lease.command;
      expect(records.has(operationId)).toBe(false);
      expect(lease.registrationDigest).toBe(registration.digest);
      const at = new Date(now).toISOString();
      let record = transitionFleetJournal(createFleetJournalRecord(lease.command), "running", null);
      record = appendFleetCheckpoint(record, { sequence: 1, phase: "stop_unit", workspaceId, at, outcome: "started" });
      record = appendFleetCheckpoint(record, { sequence: 2, phase: "stop_unit", workspaceId, at, outcome: "confirmed" });
      records.set(operationId, serializeFleetJournalRecord(transitionFleetJournal(record, "succeeded", null)));
    }),
  };
  const restart = (clock = () => now) => createFleetConnector({ identity, store, journal, platform: { claim, sendReceipt }, now: clock });
  return { restart, claim, grant, sendReceipt, journal, jobId, workspaceId, events, store, records };
}

describe("Fleet connector handoff", () => {
  it("recovers the same claim after a response is lost", async () => {
    const f = fixture();
    f.claim.mockRejectedValueOnce(new Error("fixture lost claim response"));
    await expect(f.restart().step()).rejects.toThrow("lost claim response");
    await expect(f.restart().step()).resolves.toBe("leased");
    expect(f.claim.mock.calls[0]).toEqual(f.claim.mock.calls[1]);
    expect(f.journal.submit).not.toHaveBeenCalled();
  });

  it("replays persisted receipts after ambiguous acknowledgement, without repeating a host effect", async () => {
    const f = fixture();
    const execute = f.journal.submit.getMockImplementation()!;
    f.journal.submit.mockImplementationOnce(async lease => { await execute(lease); throw new Error("fixture lost socket response"); });
    await expect(f.restart().step()).resolves.toBe("leased");
    await expect(f.restart().step()).rejects.toThrow("lost socket response");
    const accept = f.sendReceipt.getMockImplementation()!;
    f.sendReceipt.mockImplementationOnce(async event => { await accept(event); throw new Error("fixture lost receipt response"); });
    await expect(f.restart().step()).rejects.toThrow("lost receipt response");
    for (let i = 0; i < 3; i++) await expect(f.restart().step()).resolves.toBe("receipt_sent");
    await expect(f.restart().step()).resolves.toBe("waiting_for_finalization");
    expect(f.claim).toHaveBeenCalledTimes(1);
    expect(f.journal.submit).toHaveBeenCalledTimes(1);
    expect(f.sendReceipt.mock.calls[0]).toStrictEqual(f.sendReceipt.mock.calls[1]);
    expect([...f.events].map(([sequence, event]) => [sequence, event.kind])).toEqual([[1, "progress"], [2, "progress"], [3, "succeeded"]]);
  });

  it("reports success without confirmed host evidence as uncertain instead of waiting indefinitely", async () => {
    const f = fixture();
    f.journal.submit.mockImplementationOnce(async lease => {
      const record = transitionFleetJournal(createFleetJournalRecord(lease.command), "running", null);
      f.records.set(f.jobId, serializeFleetJournalRecord(transitionFleetJournal(record, "succeeded", null)));
    });
    expect(await f.restart().step()).toBe("leased");
    expect(await f.restart().step()).toBe("submitted");
    expect(await f.restart().step()).toBe("receipt_sent");
    expect(await f.restart().step()).toBe("waiting_for_reconciliation");
    expect(f.events.get(1)).toMatchObject({ jobId: f.jobId, kind: "uncertain", errorCode: "operator_required" });
    expect(f.journal.submit).toHaveBeenCalledTimes(1);
  });

  it("holds unresolved work after restart even without a readable journal record", async () => {
    const f = fixture();
    f.journal.submit.mockRejectedValueOnce(new Error("fixture lost socket response"));
    expect(await f.restart().step()).toBe("leased");
    await expect(f.restart().step()).rejects.toThrow("lost socket response");
    expect(await f.restart().step()).toBe("acceptance_unknown");
    expect(f.claim).toHaveBeenCalledTimes(1);
    expect(f.journal.submit).toHaveBeenCalledTimes(1);
    expect(f.sendReceipt).not.toHaveBeenCalled();
  });

  it("reports an unresolved journal and stops before admitting a new operation", async () => {
    const f = fixture();
    f.journal.activeOperation.mockResolvedValueOnce(randomUUID());
    expect(await f.restart().step()).toBe("journal_busy");
    expect(f.claim).not.toHaveBeenCalled();
    expect(await f.restart().step()).toBe("leased");
    expect(await f.restart().step()).toBe("submitted");
    const { command } = f.journal.submit.mock.calls[0][0];
    let record = transitionFleetJournal(createFleetJournalRecord(command), "running", null);
    const checkpoint = { phase: "stop_unit", workspaceId: f.workspaceId, at: new Date(now).toISOString() };
    record = appendFleetCheckpoint(record, { ...checkpoint, sequence: 1, outcome: "started" });
    record = appendFleetCheckpoint(record, { ...checkpoint, sequence: 2, outcome: "unknown" });
    f.records.set(f.jobId, serializeFleetJournalRecord(record));
    expect(await f.restart().step()).toBe("receipt_sent");
    expect(await f.restart().step()).toBe("receipt_sent");
    expect(await f.restart().step()).toBe("waiting_for_reconciliation");
    expect(f.events.get(2)).toMatchObject({ kind: "uncertain", errorCode: "effect_unknown", workspaceId: f.workspaceId });
    expect(f.claim).toHaveBeenCalledTimes(1);
  });

  it("refuses missing state, changed input and a different host generation before effects", async () => {
    const f = fixture();
    await f.store.write(null);
    await expect(f.restart().step()).rejects.toThrow("identity is invalid");
    expect(f.claim).not.toHaveBeenCalled();
    for (const value of [{ generation: randomUUID() }, { inputDigest: "0".repeat(64) }]) {
      const g = fixture();
      g.claim.mockImplementationOnce(async id => ({ ...g.grant(id), ...value }));
      await expect(g.restart().step()).rejects.toThrow("identity is invalid");
      expect(g.journal.submit).not.toHaveBeenCalled();
    }
  });

  it("expires a lease before submission and holds jobs that require unavailable seed delivery", async () => {
    const f = fixture();
    expect(await f.restart().step()).toBe("leased");
    expect(await f.restart(() => now + 100_001).step()).toBe("lease_expired");
    expect(f.journal.submit).not.toHaveBeenCalled();
    const g = fixture();
    g.claim.mockImplementationOnce(async id => {
      const grant = g.grant(id);
      const registration = encodeFleetRegistration({ ...grant.input, action: "resume" })!;
      return { ...grant, input: registration.input, inputDigest: registration.digest };
    });
    expect(await g.restart().step()).toBe("leased");
    expect(await g.restart().step()).toBe("seed_required");
    expect(g.journal.submit).not.toHaveBeenCalled();
  });
});
