import { describe, expect, it } from "vitest";
import {
  appendFleetPublicationCheckpoint,
  claimPreparedFleetPublication,
  createPreparedFleetPublication,
  parseFleetPublication,
  serializeFleetPublication,
  type FleetPublicationEnvelope,
} from "./fleet-publication.ts";
import { createFleetJournalRecord, transitionFleetJournal, type FleetCheckpoint } from "./fleet-journal-record.ts";

const targetId = "11111111-1111-4111-8111-111111111111";
const hostId = "33333333-3333-4333-8333-333333333333";
const generation = "44444444-4444-4444-8444-444444444444";
const operationId = "55555555-5555-4555-8555-555555555555";
const sourceId = "66666666-6666-4666-8666-666666666666";
const at = "2026-11-22T01:02:03.004Z";
const baseRaw = '{"version":2,"revision":7,"hostId":"33333333-3333-4333-8333-333333333333","generation":"44444444-4444-4444-8444-444444444444","recoveryRequiredJobId":null,"domain":"example.test","nextPort":8840,"nextUid":50004,"workspaces":{"alpha":{"slug":"alpha","host":"alpha.example.test","port":8810,"webhookPort":8811,"status":"running","createdAt":"2026-11-22T01:02:03.004Z","reservation":{"workspaceId":"11111111-1111-4111-8111-111111111111","slug":"alpha","unixUser":"omb-alpha","uid":50001,"gid":50001,"home":"/var/lib/openmausbot/alpha","dataDir":"/var/lib/openmausbot/alpha/.openmausbot","port":8810,"webhookPort":8811},"currentRelease":null,"previousRelease":null,"activeJobId":null}},"tombstones":[]}';
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const bytes = (raw: string) => Buffer.from(raw, "utf8");
function command(action = "suspend"): Record<string, unknown> {
  const common = { version: 1, operationId, hostId, generation, expectedRevision: 7 };
  if (["users", "providers", "init", "migrate-registry"].includes(action)) return { ...common, kind: "maintenance", action,
    ...(action === "init" ? { expectedRevision: 0 } : {}),
    ...(["users", "providers"].includes(action) ? { workspaceId: targetId } : {}),
    localInputFile: `/run/openmausbot/inputs/${operationId}.json`, localInputSha256: "c".repeat(64) };
  return { ...common, kind: "remote", action, workspaceIds: [targetId],
    ...(action === "provision" ? { workspaceSlug: "alpha", createdAt: "2026-11-23T01:02:03.004Z" } : {}),
    ...(["provision", "resume"].includes(action) ? { seedRef: "seed_123", seedSha256: "d".repeat(64) } : {}),
    ...(["provision", "upgrade"].includes(action) ? { release: { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "momo_123", architecture: "x64",
      url: "https://releases.example.test/momo/1.2.3/runtime.tar.gz", sha256: "b".repeat(64), bytes: 12345, dataSchema: 1, readableSchemas: [1] } } : {}),
    ...(["recover", "rollback"].includes(action) ? { sourceOperationId: sourceId } : {}) };
}
function envelope(action = "suspend", phase: FleetPublicationEnvelope["publication"]["phase"] = "prepared"): FleetPublicationEnvelope {
  const record = createFleetJournalRecord(command(action));
  const base = record.command.expectedRevision;
  const result: FleetPublicationEnvelope = { storageVersion: 1, record, publication: {
    phase, base: { revision: base, sha256: "a".repeat(64) }, claim: { revision: base + 1, sha256: "b".repeat(64) }, final: null, outcome: null,
    source: ["recover", "rollback"].includes(action) ? { operationId: sourceId, storageSha256: "c".repeat(64) } : null,
  } };
  if (phase !== "prepared") result.record = transitionFleetJournal(record, "running", null);
  if (phase === "finalizing" || phase === "committed") {
    result.record = transitionFleetJournal(result.record, "succeeded", null);
    result.publication.final = { revision: base + 2, sha256: "d".repeat(64) };
    result.publication.outcome = "succeeded";
  }
  return result;
}
const checkpoint = (sequence = 1, outcome: FleetCheckpoint["outcome"] = "started"): FleetCheckpoint => ({ sequence, phase: "tenant_effect", workspaceId: targetId, outcome, at });
const started = () => appendFleetPublicationCheckpoint(claimPreparedFleetPublication(createPreparedFleetPublication(baseRaw, command()).envelope), checkpoint());
function rawParts(input = envelope()) {
  return { record: JSON.stringify(input.record), publication: JSON.stringify(input.publication), prefix: '{"storageVersion":1,"record":', middle: ',"publication":', suffix: "}" };
}

describe("fleet publication creation and closed transitions", () => {
  it("derives prepared descriptors from actual base and own claim bytes", () => {
    const result = createPreparedFleetPublication(baseRaw, command());
    expect(result.envelope.record).toEqual(createFleetJournalRecord(command()));
    expect(result.envelope.publication).toEqual({ phase: "prepared",
      base: { revision: 7, sha256: "3db1940357cbf29c98afaa032c5696e35d10fa526f7c2082f174fbb928d40a18" },
      claim: { revision: 8, sha256: "b066a8dca0a713c81034757c6b51f72e18df1363393d21f2aaa6f851e9dec716" }, final: null, outcome: null, source: null });
    expect(result.claim.registry.revision).toBe(8);
    expect(result.claim.registry.recoveryRequiredJobId).toBe(operationId);
    expect(result.claim.registry.workspaces.alpha!.activeJobId).toBe(operationId);
    expect(Buffer.from(result.claim.bytes).toString("utf8")).toContain('"revision":8');
  });

  it.each(["suspend", "retain", "users", "providers"])("creates and claims %s without descriptor mutation", (action) => {
    const source = createPreparedFleetPublication(baseRaw, command(action)).envelope;
    const before = clone(source);
    const result = claimPreparedFleetPublication(source);
    expect(result).toEqual({ ...before, record: { ...before.record, status: "running" }, publication: { ...before.publication, phase: "claimed" } });
    expect(source).toEqual(before);
    expect(claimPreparedFleetPublication(result)).toEqual(result);
  });

  it.each(["resume", "purge", "upgrade", "recover", "rollback", "init", "migrate-registry"])
  ("parses %s data while refusing every producer for that action", (action) => {
    const data = envelope(action);
    expect(parseFleetPublication(bytes(JSON.stringify(data)))).toEqual(data);
    expect(() => createPreparedFleetPublication(baseRaw, command(action))).toThrow(/Unsupported/);
    expect(() => claimPreparedFleetPublication(data)).toThrow(/Unsupported fleet publication action/);
    expect(() => appendFleetPublicationCheckpoint(envelope(action, "claimed"), checkpoint())).toThrow(/Unsupported fleet publication action/);
  });

  it("appends only accepted record deltas and keeps exact replay after recovering", () => {
    const first = started(), before = clone(first);
    const recovered = appendFleetPublicationCheckpoint(first, checkpoint(2, "unknown"));
    expect(first).toEqual(before);
    expect(recovered.publication).toEqual(before.publication);
    expect(recovered.record.command).toEqual(before.record.command);
    expect(recovered.record.inputSha256).toBe(before.record.inputSha256);
    expect(recovered.record.status).toBe("recovering");
    expect(recovered.record.errorCode).toBe("effect_unknown");
    expect(appendFleetPublicationCheckpoint(recovered, checkpoint())).toEqual(recovered);
    expect(appendFleetPublicationCheckpoint(recovered, checkpoint(2, "unknown"))).toEqual(recovered);
    expect(claimPreparedFleetPublication(recovered)).toEqual(recovered);
    expect(() => appendFleetPublicationCheckpoint(recovered, { ...checkpoint(), phase: "changed" })).toThrow(/Fleet journal conflict/);
    expect(() => appendFleetPublicationCheckpoint(recovered, checkpoint(3))).toThrow(/Fleet journal conflict/);
  });

  it("keeps failed checkpoints in claimed recovering data without a finalizer", () => {
    const result = appendFleetPublicationCheckpoint(started(), checkpoint(2, "failed"));
    expect(result.record.status).toBe("recovering");
    expect(result.record.errorCode).toBe("execution_failed");
    expect(result.publication.phase).toBe("claimed");
    expect(result.publication.final).toBeNull();
    expect(result.publication.outcome).toBeNull();
  });

  it.each(["finalizing", "committed"] as const)("parses %s but refuses claim/checkpoint updates", (phase) => {
    const data = envelope("suspend", phase);
    expect(parseFleetPublication(bytes(serializeFleetPublication(data)))).toEqual(data);
    expect(() => claimPreparedFleetPublication(data)).toThrow(/Fleet publication conflict/);
    expect(() => appendFleetPublicationCheckpoint(data, checkpoint())).toThrow(/Fleet publication conflict/);
  });

  it("rejects checkpoint append before claim and proof-decorated replacements", () => {
    expect(() => appendFleetPublicationCheckpoint(envelope(), checkpoint())).toThrow(/Fleet publication conflict/);
    expect(() => appendFleetPublicationCheckpoint(started(), { ...checkpoint(2, "confirmed"), publication: { final: {} }, verified: true })).toThrow();
    expect(() => createPreparedFleetPublication(baseRaw, { ...command(), verified: true })).toThrow();
    expect(() => claimPreparedFleetPublication({ ...envelope(), verified: true })).toThrow();
  });

  it("preserves presented descriptors without pretending to establish factory provenance", () => {
    const data = envelope();
    data.publication.base.sha256 = "e".repeat(64);
    expect(claimPreparedFleetPublication(data).publication.base.sha256).toBe("e".repeat(64));
  });

  it("owns caller, output, retry and factory projections independently", () => {
    const input = command();
    const first = createPreparedFleetPublication(baseRaw, input), second = createPreparedFleetPublication(baseRaw, input);
    first.claim.base.sha256 = "e".repeat(64);
    first.claim.claim.sha256 = "f".repeat(64);
    first.claim.bytes.fill(0);
    first.claim.registry.workspaces.alpha!.reservation.uid = 99;
    expect(first.envelope).toEqual(second.envelope);
    const claimed = claimPreparedFleetPublication(second.envelope), copied = claimPreparedFleetPublication(claimed);
    copied.publication.claim.sha256 = "a".repeat(64);
    copied.record.checkpoints.push(checkpoint());
    if (copied.record.command.kind === "remote") copied.record.command.workspaceIds[0] = sourceId;
    expect(claimed.record.checkpoints).toEqual([]);
    expect(claimed.record.command).toEqual(input);
    expect(claimed.publication.claim.sha256).toBe("b066a8dca0a713c81034757c6b51f72e18df1363393d21f2aaa6f851e9dec716");
  });
});

describe("fleet publication bounded codec", () => {
  it("serializes deterministic field order independently of insertion order", () => {
    const source = envelope(), p = source.publication;
    const shuffled = { publication: { source: p.source, outcome: p.outcome, final: p.final, claim: { sha256: p.claim.sha256, revision: 8 },
      base: { sha256: p.base.sha256, revision: 7 }, phase: p.phase }, record: source.record, storageVersion: 1 };
    const text = serializeFleetPublication(shuffled);
    expect(text).toBe(serializeFleetPublication(source));
    expect(Object.keys(JSON.parse(text))).toEqual(["storageVersion", "record", "publication"]);
    expect(Object.keys(JSON.parse(text).publication)).toEqual(["phase", "base", "claim", "final", "outcome", "source"]);
    expect(parseFleetPublication(bytes(text))).toEqual(source);
  });

  it.each<[string, (input: FleetPublicationEnvelope) => void]>([
    ["storage version", (v) => { v.storageVersion = 2 as 1; }],
    ["base revision", (v) => { v.publication.base.revision = 6; }],
    ["claim revision", (v) => { v.publication.claim.revision = 9; }],
    ["base hash", (v) => { v.publication.base.sha256 = "A".repeat(64); }],
    ["claim hash", (v) => { v.publication.claim.sha256 = "b".repeat(63); }],
    ["prepared status", (v) => { v.record = transitionFleetJournal(v.record, "running", null); }],
    ["claimed queued", (v) => { v.publication.phase = "claimed"; }],
    ["prepared outcome", (v) => { v.publication.outcome = "blocked"; }],
    ["prepared final", (v) => { v.publication.final = { revision: 9, sha256: "d".repeat(64) }; }],
    ["finalizing no descriptor", (v) => { v.publication.phase = "finalizing"; }],
    ["unrelated source", (v) => { v.publication.source = { operationId: sourceId, storageSha256: "c".repeat(64) }; }],
    ["command commitment", (v) => { v.record.inputSha256 = "f".repeat(64); }],
  ])("rejects invalid %s relationships on parse and serialization", (_label, change) => {
    const data = envelope(); change(data);
    expect(() => parseFleetPublication(bytes(JSON.stringify(data)))).toThrow();
    expect(() => serializeFleetPublication(data)).toThrow();
  });

  it("checks final revision/outcome and accepts failed or recovering blocked data only", () => {
    const success = envelope("suspend", "committed");
    const wrongRevision = clone(success); wrongRevision.publication.final!.revision = 10;
    const wrongOutcome = clone(success); wrongOutcome.publication.outcome = "blocked";
    const missingOutcome = clone(success); missingOutcome.publication.outcome = null;
    for (const data of [wrongRevision, wrongOutcome, missingOutcome]) expect(() => serializeFleetPublication(data)).toThrow();
    for (const status of ["failed", "recovering"] as const) {
      const data = envelope("suspend", "claimed");
      data.record = transitionFleetJournal(data.record, status, "operator_required");
      data.publication = { ...data.publication, phase: "committed", final: { revision: 9, sha256: "d".repeat(64) }, outcome: "blocked" };
      expect(parseFleetPublication(bytes(serializeFleetPublication(data)))).toEqual(data);
    }
    const cancelled = envelope(); cancelled.record = transitionFleetJournal(cancelled.record, "cancelled", null);
    expect(() => serializeFleetPublication(cancelled)).toThrow();
  });

  it("requires exact recovery source identity but provides no recovery authority", () => {
    const original = envelope("recover");
    for (const source of [null, { operationId, storageSha256: "c".repeat(64) }, { operationId: sourceId, storageSha256: "C".repeat(64) }]) {
      expect(() => serializeFleetPublication({ ...original, publication: { ...original.publication, source } })).toThrow();
    }
    expect(parseFleetPublication(bytes(serializeFleetPublication(original))).publication.source).toEqual(original.publication.source);
  });

  it("reserves a safe final revision even before finalizing", () => {
    for (const revision of [Number.MAX_SAFE_INTEGER - 2, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
      const input = { ...command(), expectedRevision: revision }, record = createFleetJournalRecord(input);
      const data = envelope(); data.record = record; data.publication.base.revision = revision; data.publication.claim.revision = revision + 1;
      if (revision === Number.MAX_SAFE_INTEGER - 2) expect(() => serializeFleetPublication(data)).not.toThrow();
      else expect(() => serializeFleetPublication(data)).toThrow();
    }
    expect(parseFleetPublication(bytes(serializeFleetPublication(envelope("init")))).publication.base.revision).toBe(0);
    expect(() => createFleetJournalRecord({ ...command("migrate-registry"), expectedRevision: 0 })).toThrow();
  });

  it.each([
    [0xef, 0xbb, 0xbf], [0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xe2, 0x82], [0xf4, 0x90, 0x80, 0x80],
  ])("rejects BOM or malformed UTF8 prefix %j", (...prefix) => {
    expect(() => parseFleetPublication(Buffer.concat([Buffer.from(prefix), bytes(JSON.stringify(envelope()))]))).toThrow();
  });

  it("snapshots intrinsic Uint8Array/Buffer bytes without calling shadowed hooks", () => {
    let calls = 0;
    const input = bytes(JSON.stringify(envelope()));
    for (const name of ["buffer", "byteOffset", "byteLength", "slice", "constructor", Symbol.iterator]) {
      Object.defineProperty(input, name, { get() { calls++; throw 3; } });
    }
    const result = parseFleetPublication(input);
    expect(result).toEqual(envelope());
    expect(calls).toBe(0);
    input.fill(0);
    expect(result).toEqual(envelope());
  });

  it("rejects Proxy, non-byte, shared, resizable and detached inputs without invoking traps", () => {
    let calls = 0;
    const input = bytes(JSON.stringify(envelope()));
    const detached = new Uint8Array(4); structuredClone(detached.buffer, { transfer: [detached.buffer] });
    const resizable = Reflect.construct(ArrayBuffer, [8, { maxByteLength: 16 }]) as ArrayBuffer;
    const values = [new Proxy(input, { get() { calls++; throw 9; } }), new DataView(new ArrayBuffer(2)),
      new Uint8ClampedArray(2), [1, 2], JSON.stringify(envelope()), new Uint8Array(new SharedArrayBuffer(2)), new Uint8Array(resizable), detached];
    for (const value of values) expect(() => parseFleetPublication(value as Uint8Array)).toThrow();
    expect(calls).toBe(0);
  });

  it.each<[string, (raw: string) => string]>([
    ["outer", (s) => s.replace('"storageVersion":1', '"storageVersion":1,"storage\\u0056ersion":1')],
    ["record", (s) => s.replace('"version":1', '"version":1,"\\u0076ersion":1')],
    ["command", (s) => s.replace(`"operationId":"${operationId}"`, `"operationId":"${operationId}","operation\\u0049d":"${operationId}"`)],
    ["descriptor", (s) => s.replace('"revision":7', '"revision":7,"revi\\u0073ion":7')],
    ["checkpoint", (s) => s.replace('"sequence":1', '"sequence":1,"sequen\\u0063e":1')],
  ])("rejects decoded duplicate keys in %s before collapse", (_label, change) => {
    expect(() => parseFleetPublication(bytes(change(JSON.stringify(started()))))).toThrow();
  });

  it("counts original multibyte record bytes including leading and trailing whitespace", () => {
    const data = envelope("upgrade");
    if (data.record.command.kind === "remote" && data.record.command.action === "upgrade") data.record.command.release.url = "https://releases.example.test/版本/猫😀.tar.gz";
    data.record = createFleetJournalRecord(data.record.command);
    const p = rawParts(data);
    const room = 8 * 1024 * 1024 - Buffer.byteLength(p.record);
    const raw = p.prefix + " " + p.record + " ".repeat(room - 1) + p.middle + p.publication + p.suffix;
    expect(parseFleetPublication(bytes(raw))).toEqual(data);
    expect(() => parseFleetPublication(bytes(raw.replace(p.middle, " " + p.middle)))).toThrow();
  });

  it("counts original publication whitespace separately from whole-envelope capacity", () => {
    const p = rawParts();
    const raw = p.prefix + p.record + p.middle + "\t" + p.publication + " ".repeat(4096 - Buffer.byteLength(p.publication) - 1) + p.suffix;
    expect(parseFleetPublication(bytes(raw))).toEqual(envelope());
    expect(() => parseFleetPublication(bytes(raw.slice(0, -1) + " " + p.suffix))).toThrow();
  });

  it("counts all outer bytes at the independent whole-envelope limit", () => {
    const normal = JSON.stringify(envelope());
    const raw = " ".repeat(8 * 1024 * 1024 + 8 * 1024 - Buffer.byteLength(normal)) + normal;
    expect(parseFleetPublication(bytes(raw))).toEqual(envelope());
    expect(() => parseFleetPublication(bytes(raw + " "))).toThrow();
  });

  it("admits the accepted maximum checkpoint history through owned codec copies", () => {
    const data = envelope("suspend", "claimed");
    data.record.checkpoints = Array.from({ length: 10000 }, (_, index) => checkpoint(index + 1, index % 2 === 0 ? "started" : "confirmed"));
    const copied = parseFleetPublication(bytes(serializeFleetPublication(data)));
    expect(copied.record.checkpoints).toHaveLength(10000);
    expect(copied.record.checkpoints[9999]).toEqual({ sequence: 10000, phase: "tenant_effect", workspaceId: targetId, outcome: "confirmed", at });
    copied.record.checkpoints[0]!.phase = "changed";
    expect(data.record.checkpoints[0]!.phase).toBe("tenant_effect");
  });

  it("bounds deep malformed JSON without treating depth-only validity as schema admission", () => {
    for (const depth of [33, 34, 1000]) expect(() => parseFleetPublication(bytes("[".repeat(depth) + "0" + "]".repeat(depth)))).toThrow();
  });

  it("rejects hidden/accessor/proxy/cyclic/decorated envelope data without caller hooks", () => {
    let calls = 0;
    const hook = () => { calls++; throw { toString() { throw 8; } }; };
    const getter = envelope(); Object.defineProperty(getter.publication, "base", { enumerable: true, get: hook });
    const hidden = envelope(); Object.defineProperty(hidden, "verified", { value: true });
    const symbolic = envelope(); Object.defineProperty(symbolic.publication, Symbol(), { value: true, enumerable: true });
    const cyclic = envelope() as unknown as Record<string, unknown>; cyclic.record = cyclic;
    const proxy = envelope(); proxy.record = new Proxy(proxy.record, { getPrototypeOf: hook });
    const array = envelope(); Object.defineProperty(array.record.checkpoints, "toJSON", { enumerable: true, value: hook });
    const decorated = envelope(); Object.setPrototypeOf(decorated.publication.base, { toJSON: hook });
    for (const value of [getter, hidden, symbolic, cyclic, proxy, array, decorated, { ...envelope(), toJSON: hook }]) {
      expect(() => serializeFleetPublication(value)).toThrow();
    }
    expect(calls).toBe(0);
  });

  it("roundtrips non-ASCII UTF8 as data without normalizing its bytes", () => {
    const input = command("upgrade");
    (input.release as { url: string }).url = "https://releases.example.test/版本/é/runtime.tar.gz";
    const data = envelope("upgrade"); data.record = createFleetJournalRecord(input);
    const raw = serializeFleetPublication(data);
    expect(parseFleetPublication(bytes(raw))).toEqual(data);
    expect(raw).toContain("版本/é");
  });
});
