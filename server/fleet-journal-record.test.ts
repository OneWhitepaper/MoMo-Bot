import { describe, expect, it } from "vitest";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import {
  appendFleetCheckpoint, classifyFleetJournalRecovery, createFleetJournalRecord,
  parseFleetJournalRecord, serializeFleetJournalRecord, transitionFleetJournal,
} from "./fleet-journal-record.ts";

const operationId = "11111111-1111-4111-8111-111111111111";
const hostId = "22222222-2222-4222-8222-222222222222";
const generation = "33333333-3333-4333-8333-333333333333";
const workspaceId = "44444444-4444-4444-8444-444444444444";
const secondWorkspaceId = "55555555-5555-4555-8555-555555555555";
const sourceOperationId = "66666666-6666-4666-8666-666666666666";
const at = "2026-11-22T01:02:03.004Z";
const invalid = "Invalid fleet journal input";
const conflict = "Fleet journal conflict";
const digest = "524a62715f30a1ba5db9aeb5d8cc5771dd9f722b790278d7585f1fa5f3c4df76";
const errors = ["host_busy", "host_offline", "identity_conflict", "health_failed", "artifact_invalid", "operator_required",
  "backup_restore_required", "execution_failed", "effect_unknown", "input_conflict"];
const statuses = ["queued", "running", "recovering", "succeeded", "failed", "cancelled"];

function command(): Record<string, unknown> {
  return { version: 1, kind: "remote", operationId, hostId, generation, action: "suspend", expectedRevision: 7, workspaceIds: [workspaceId] };
}

function checkpoint(sequence = 1, outcome = "started", extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { sequence, phase: "service_stop", workspaceId, outcome, at, ...extra };
}

function record(status = "queued", checkpoints: unknown[] = [], errorCode: string | null = null): Record<string, unknown> {
  return { version: 1, ...createFleetCommandIdentity(command()), status, checkpoints, errorCode };
}

function parse(value: unknown) { return parseFleetJournalRecord(JSON.stringify(value)); }
function invalidRecord(value: unknown): void {
  expect(() => serializeFleetJournalRecord(value)).toThrow(invalid);
  expect(() => classifyFleetJournalRecovery(value)).toThrow(invalid);
  expect(() => appendFleetCheckpoint(value, checkpoint())).toThrow(invalid);
  expect(() => transitionFleetJournal(value, "running", null)).toThrow(invalid);
}

function running() { return transitionFleetJournal(createFleetJournalRecord(command()), "running", null); }
const confirmed = () => [checkpoint(), checkpoint(2, "confirmed")];

describe("fleet journal admission", () => {
  it("creates an owned queued record with the independent command digest", () => {
    const input = command();
    const created = createFleetJournalRecord(input);
    expect(created).toEqual({ version: 1, command: input, inputSha256: digest, status: "queued", checkpoints: [], errorCode: null });
    (input.workspaceIds as string[])[0] = secondWorkspaceId;
    expect(created.command.kind === "remote" && created.command.workspaceIds).toEqual([workspaceId]);
    expect(createFleetJournalRecord(command()).checkpoints).not.toBe(created.checkpoints);
  });

  it.each(["version", "command", "inputSha256", "status", "checkpoints", "errorCode"])("rejects missing and additional %s envelope fields", (key) => {
    const value = record(); delete value[key]; invalidRecord(value);
    invalidRecord({ ...record(), unknown: true });
    expect(() => parse(value)).toThrow(invalid);
  });

  it("rejects corrupt command identity without trusting the supplied digest", () => {
    for (const value of [{ ...record(), inputSha256: "a".repeat(64) }, { ...record(), version: 2 },
      { ...record(), command: { ...command(), expectedRevision: 8 } }, { ...record(), command: { ...command(), key: "synthetic-private" } }]) {
      invalidRecord(value); expect(() => parse(value)).toThrow(invalid);
    }
    expect(() => createFleetJournalRecord({ ...command(), shell: "synthetic-private" })).toThrow(invalid);
  });

  it("rejects decoded duplicate keys at every raw object boundary", () => {
    const raw = JSON.stringify(record("running", confirmed()));
    for (const value of [raw.replace('"version":1', '"version":1,"ver\\u0073ion":1'),
      raw.replace('"phase":"service_stop"', '"phase":"service_stop","ph\\u0061se":"service_stop"'),
      raw.replace('"action":"suspend"', '"action":"suspend","action":"suspend"')]) {
      expect(() => parseFleetJournalRecord(value)).toThrow(invalid);
    }
  });

  it("enforces raw UTF8 byte and nesting bounds before accepting JSON", () => {
    const raw = JSON.stringify(record());
    const maximum = `${" ".repeat(8 * 1024 * 1024 - Buffer.byteLength(raw))}${raw}`;
    expect(parseFleetJournalRecord(maximum).status).toBe("queued");
    expect(() => parseFleetJournalRecord(` ${maximum}`)).toThrow(invalid);
    expect(() => parseFleetJournalRecord(`${"[".repeat(33)}0${"]".repeat(33)}`)).toThrow(invalid);
    for (const value of [null, 1, {}, "", "{", "{} trailing", '{"x":01}', '{"x":"\\x00"}', "[]"]) {
      expect(() => parseFleetJournalRecord(value as string)).toThrow(invalid);
    }
  });

  it("rejects unsafe object descriptors and does not evaluate getters", () => {
    let evaluated = false;
    const getter = { ...record() }; Object.defineProperty(getter, "status", { enumerable: true, get() { evaluated = true; return "queued"; } });
    const hidden = { ...record() }; Object.defineProperty(hidden, "hidden", { value: 1 });
    for (const value of [getter, hidden, { ...record(), [Symbol("extra")]: 1 }, Object.assign(Object.create({}), record()),
      [], null, new Date(0)]) invalidRecord(value);
    expect(evaluated).toBe(false);
    expect(serializeFleetJournalRecord(Object.assign(Object.create(null), record()))).toBe(serializeFleetJournalRecord(record()));
  });

  it("rejects decorated, sparse, subclass and inherited-method arrays", () => {
    class Checkpoints extends Array<unknown> {}
    const decorated: unknown[] = []; Object.defineProperty(decorated, "extra", { value: 1 });
    const accessor = [checkpoint()]; Object.defineProperty(accessor, "0", { enumerable: true, get() { throw new Error("synthetic-private"); } });
    const strange = Object.setPrototypeOf([], Object.create(Array.prototype));
    const sparse: unknown[] = []; sparse.length = 1;
    for (const checkpoints of [decorated, sparse, new Checkpoints(), accessor, strange]) invalidRecord(record("running", checkpoints));
    const inherited = Object.assign(Object.create(Array.prototype), { map: () => [] });
    invalidRecord(record("running", inherited));
  });

  it("converts arbitrary Proxy-thrown values into fixed boundary errors", () => {
    const thrown = new Proxy({}, { get() { throw new Error("must-not-inspect"); }, getPrototypeOf() { throw new Error("must-not-inspect"); } });
    const hostile = new Proxy({}, { ownKeys() { throw thrown; }, getPrototypeOf() { throw thrown; } });
    invalidRecord(hostile);
    expect(() => createFleetJournalRecord(hostile)).toThrow(invalid);
    expect(() => appendFleetCheckpoint(running(), hostile)).toThrow(invalid);
    expect(() => transitionFleetJournal(running(), hostile, null)).toThrow(invalid);
    expect(() => transitionFleetJournal(running(), "recovering", hostile)).toThrow(invalid);
    const cyclic = record("running"); cyclic.checkpoints = [cyclic]; invalidRecord(cyclic);
  });

  it("copies nested release and recovery command data without granting source authority", () => {
    const release = { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "fixture", architecture: "arm64",
      url: "https://example.invalid/momo/1.2.3.tar.gz", sha256: "a".repeat(64), bytes: 1, dataSchema: 1, readableSchemas: [1] };
    const created = createFleetJournalRecord({ ...command(), action: "upgrade", release, workspaceIds: [workspaceId, secondWorkspaceId] });
    release.readableSchemas.push(2);
    expect(created.command.action === "upgrade" && created.command.release.readableSchemas).toEqual([1]);
    const recovery = createFleetJournalRecord({ ...command(), action: "recover", sourceOperationId });
    expect(classifyFleetJournalRecovery(recovery)).toEqual({ kind: "unstarted", operationId, lastConfirmed: null, unresolved: null, errorCode: null });
  });
});

describe("fleet checkpoint history", () => {
  it.each(["sequence", "phase", "workspaceId", "outcome", "at"])("rejects missing and unknown checkpoint %s data", (key) => {
    const value = checkpoint(); delete value[key];
    expect(() => appendFleetCheckpoint(running(), value)).toThrow(invalid);
    expect(() => appendFleetCheckpoint(running(), { ...checkpoint(), extra: 1 })).toThrow(invalid);
  });

  it("checks sequence bounds, phase identifiers and scope without normalizing values", () => {
    for (const sequence of [0, -1, 10001, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "1"]) {
      expect(() => appendFleetCheckpoint(running(), checkpoint(sequence as number))).toThrow(invalid);
    }
    for (const phase of ["", "A", "service-stop", "path/name", "x".repeat(65), "a\n", "猫", null]) {
      expect(() => appendFleetCheckpoint(running(), checkpoint(1, "started", { phase }))).toThrow(invalid);
    }
    expect(appendFleetCheckpoint(running(), checkpoint(1, "started", { phase: "a".repeat(64), workspaceId: null })).checkpoints).toHaveLength(1);
    expect(() => appendFleetCheckpoint(running(), checkpoint(1, "started", { workspaceId: secondWorkspaceId }))).toThrow(invalid);
    for (const outcome of ["done", "", null]) expect(() => appendFleetCheckpoint(running(), checkpoint(1, outcome as string))).toThrow(invalid);
  });

  it("uses maintenance and remote target sets for checkpoint scope", () => {
    for (const action of ["init", "migrate-registry", "users", "providers"]) {
      const maintenance = { version: 1, kind: "maintenance", operationId, hostId, generation, action, expectedRevision: action === "init" ? 0 : 1,
        localInputFile: `/run/openmausbot/inputs/${operationId}.json`, localInputSha256: "a".repeat(64),
        ...(["users", "providers"].includes(action) ? { workspaceId } : {}) };
      const value = transitionFleetJournal(createFleetJournalRecord(maintenance), "running", null);
      expect(appendFleetCheckpoint(value, checkpoint(1, "started", { workspaceId: null })).status).toBe("running");
      if (["users", "providers"].includes(action)) expect(appendFleetCheckpoint(value, checkpoint()).checkpoints[0]?.workspaceId).toBe(workspaceId);
      else expect(() => appendFleetCheckpoint(value, checkpoint())).toThrow(invalid);
    }
    const value = transitionFleetJournal(createFleetJournalRecord({ ...command(), action: "recover", sourceOperationId,
      workspaceIds: [workspaceId, secondWorkspaceId] }), "running", null);
    expect(appendFleetCheckpoint(value, checkpoint(1, "started", { workspaceId: secondWorkspaceId })).checkpoints[0]?.workspaceId).toBe(secondWorkspaceId);
  });

  it("accepts only real canonical UTC millisecond timestamps", () => {
    for (const time of ["1969-12-31T23:59:59.999Z", "2026-02-30T01:02:03.004Z", "2026-11-22T01:02:03Z", "2026-11-22T01:02:03.004+00:00",
      "2026-11-22t01:02:03.004z", "10000-01-01T00:00:00.000Z", 1, null]) {
      expect(() => appendFleetCheckpoint(running(), checkpoint(1, "started", { at: time }))).toThrow(invalid);
    }
    for (const time of ["1970-01-01T00:00:00.000Z", "2000-02-29T00:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
      expect(appendFleetCheckpoint(running(), checkpoint(1, "started", { at: time })).checkpoints[0]?.at).toBe(time);
    }
  });

  it("pairs starts with the next matching outcome and refuses unresolved continuation", () => {
    const started = appendFleetCheckpoint(running(), checkpoint());
    for (const value of [checkpoint(2), checkpoint(3, "confirmed"), checkpoint(2, "confirmed", { phase: "other" }),
      checkpoint(2, "confirmed", { workspaceId: null }), checkpoint(2, "confirmed", { at: "2026-11-22T01:02:03.003Z" })]) {
      expect(() => appendFleetCheckpoint(started, value)).toThrow(conflict);
    }
    expect(() => appendFleetCheckpoint(running(), checkpoint(1, "confirmed"))).toThrow(conflict);
    const done = appendFleetCheckpoint(started, checkpoint(2, "confirmed"));
    expect(done.status).toBe("running");
    expect(appendFleetCheckpoint(done, checkpoint(3)).checkpoints).toHaveLength(3);
    expect(started.checkpoints).toHaveLength(1);
  });

  it.each([["unknown", "effect_unknown"], ["failed", "execution_failed"]])("moves %s atomically into recovering/%s", (outcome, errorCode) => {
    const result = appendFleetCheckpoint(appendFleetCheckpoint(running(), checkpoint()), checkpoint(2, outcome));
    expect(result.status).toBe("recovering"); expect(result.errorCode).toBe(errorCode);
    expect(appendFleetCheckpoint(result, checkpoint(2, outcome))).toEqual(result);
    expect(() => appendFleetCheckpoint(result, checkpoint(3))).toThrow(conflict);
    expect(() => transitionFleetJournal(result, "running", null)).toThrow(conflict);
    invalidRecord({ ...result, errorCode: errorCode === "effect_unknown" ? "execution_failed" : "effect_unknown" });
  });

  it("keeps existing checkpoint retries idempotent after terminal state", () => {
    const done = transitionFleetJournal(appendFleetCheckpoint(appendFleetCheckpoint(running(), checkpoint()), checkpoint(2, "confirmed")), "succeeded", null);
    const retry = appendFleetCheckpoint(done, checkpoint());
    expect(retry).toEqual(done); expect(retry).not.toBe(done); expect(retry.checkpoints[0]).not.toBe(done.checkpoints[0]);
    expect(appendFleetCheckpoint(done, checkpoint(2, "confirmed"))).toEqual(done);
    for (const value of [checkpoint(1, "started", { at: "2026-11-22T01:02:03.005Z" }), checkpoint(2, "failed"), checkpoint(3)]) {
      expect(() => appendFleetCheckpoint(done, value)).toThrow(conflict);
    }
  });

  it("rejects corrupt persisted history rather than hiding an unresolved effect", () => {
    for (const checkpoints of [[checkpoint(2)], [checkpoint(), checkpoint(2)], [checkpoint(1, "confirmed")],
      [checkpoint(), checkpoint(2, "confirmed", { phase: "other" })], [checkpoint(), checkpoint(2, "unknown"), checkpoint(3)],
      [checkpoint(), checkpoint(2, "failed"), checkpoint(3)], [checkpoint(), checkpoint(2, "confirmed", { at: "2026-11-22T01:02:03.003Z" })]]) {
      invalidRecord(record("recovering", checkpoints, "operator_required"));
    }
    invalidRecord(record("running", [checkpoint(), checkpoint(2, "unknown")]));
    invalidRecord(record("failed", [checkpoint()], "execution_failed"));
    invalidRecord(record("succeeded", [checkpoint()]));
    invalidRecord(record("cancelled", confirmed()));
    invalidRecord(record("queued", confirmed()));
  });

  it("accepts 10000 checkpoints and rejects larger histories", () => {
    const checkpoints = Array.from({ length: 10000 }, (_, index) => checkpoint(index + 1, index % 2 ? "confirmed" : "started"));
    const value = parse(record("running", checkpoints));
    expect(value.checkpoints).toHaveLength(10000);
    expect(transitionFleetJournal(value, "succeeded", null).status).toBe("succeeded");
    invalidRecord(record("running", [...checkpoints, checkpoint(10001)]));
    expect(() => appendFleetCheckpoint(value, checkpoint(10001))).toThrow(invalid);
  });
});

describe("fleet journal state transitions", () => {
  it.each(statuses)("admits only valid %s history/error combinations", (status) => {
    const code = ["failed", "recovering"].includes(status) ? "host_busy" : null;
    expect(parse(record(status, [], code)).status).toBe(status);
    invalidRecord(record(status, [], code === null ? "host_busy" : null));
    invalidRecord(record(status, [], "synthetic-private"));
  });

  it.each(errors)("accepts finite %s errors and preserves exact state idempotency", (errorCode) => {
    const failed = transitionFleetJournal(record(), "failed", errorCode);
    expect(failed.errorCode).toBe(errorCode);
    expect(transitionFleetJournal(failed, "failed", errorCode)).toEqual(failed);
    expect(transitionFleetJournal(running(), "recovering", errorCode).errorCode).toBe(errorCode);
  });

  it("allows only the declared queued and empty-running transitions", () => {
    for (const status of statuses) {
      const code = ["failed", "recovering"].includes(status) ? "host_busy" : null;
      const fromQueued = () => transitionFleetJournal(record(), status, code);
      if (["queued", "running", "cancelled", "failed"].includes(status)) expect(fromQueued().status).toBe(status);
      else expect(fromQueued).toThrow(conflict);
      const fromRunning = () => transitionFleetJournal(running(), status, code);
      if (status === "queued") expect(fromRunning).toThrow(conflict);
      else expect(fromRunning().status).toBe(status);
    }
  });

  it("does not finish or cancel started work and preserves source history on recovery", () => {
    const started = appendFleetCheckpoint(running(), checkpoint());
    for (const [status, code] of [["succeeded", null], ["cancelled", null], ["failed", "execution_failed"]] as const) {
      expect(() => transitionFleetJournal(started, status, code)).toThrow(conflict);
    }
    const recovered = transitionFleetJournal(started, "recovering", "host_offline");
    expect(recovered.checkpoints).toEqual(started.checkpoints);
    expect(recovered.checkpoints[0]).not.toBe(started.checkpoints[0]);
    const done = record("running", confirmed());
    expect(() => transitionFleetJournal(done, "cancelled", null)).toThrow(conflict);
    expect(transitionFleetJournal(done, "failed", "health_failed").status).toBe("failed");
    expect(transitionFleetJournal(done, "succeeded", null).status).toBe("succeeded");
  });

  it.each(["recovering", "succeeded", "failed", "cancelled"])("never rewrites %s history or outcome", (status) => {
    const code = ["recovering", "failed"].includes(status) ? "host_busy" : null;
    const value = record(status, [], code);
    for (const next of statuses) {
      const nextCode = ["recovering", "failed"].includes(next) ? "host_busy" : null;
      if (next === status) expect(transitionFleetJournal(value, next, nextCode)).toEqual(value);
      else expect(() => transitionFleetJournal(value, next, nextCode)).toThrow(conflict);
    }
    if (code) expect(() => transitionFleetJournal(value, status, "host_offline")).toThrow(conflict);
    expect(() => appendFleetCheckpoint(value, checkpoint())).toThrow(conflict);
  });

  it("separates invalid status/error values from forbidden well-shaped transitions", () => {
    for (const [status, code] of [["missing", null], [null, null], ["running", "host_busy"], ["failed", null],
      ["recovering", "synthetic-private"], ["succeeded", {}], ["cancelled", undefined]]) {
      expect(() => transitionFleetJournal(running(), status, code)).toThrow(invalid);
    }
    expect(() => transitionFleetJournal(record(), "succeeded", null)).toThrow(conflict);
    expect(() => appendFleetCheckpoint(record(), checkpoint())).toThrow(conflict);
    expect(transitionFleetJournal(record(), "queued", null)).toEqual(record());
  });
});

describe("journal serialization and recovery projections", () => {
  it("serializes deterministic declared field order and stable accepted command bytes", () => {
    const input = record("running", confirmed());
    const shuffled = Object.fromEntries(Object.entries(input).reverse());
    const encoded = serializeFleetJournalRecord(shuffled);
    expect(encoded).toBe(serializeFleetJournalRecord(input));
    expect(Object.keys(JSON.parse(encoded))).toEqual(["version", "command", "inputSha256", "status", "checkpoints", "errorCode"]);
    expect(Object.keys((JSON.parse(encoded) as { checkpoints: object[] }).checkpoints[0]!)).toEqual(["sequence", "phase", "workspaceId", "outcome", "at"]);
    expect(serializeFleetJournalRecord(parseFleetJournalRecord(encoded))).toBe(encoded);
  });

  it.each([
    ["queued", null, "unstarted"], ["running", null, "needs_observation"], ["succeeded", null, "recorded_terminal"],
    ["cancelled", null, "recorded_terminal"], ["failed", "host_busy", "operator_required"],
    ...errors.map<[string, string | null, string]>((errorCode) => ["recovering", errorCode,
      ["identity_conflict", "artifact_invalid", "operator_required", "backup_restore_required", "input_conflict"].includes(errorCode) ? "operator_required" : "needs_observation"]),
  ])("classifies %s/%s as %s without granting execution authority", (status, code, kind) => {
    expect(classifyFleetJournalRecovery(record(status!, [], code))).toEqual({ kind, operationId, lastConfirmed: null, unresolved: null, errorCode: code });
  });

  it("projects exact unresolved checkpoints at every interruption point", () => {
    const cases = [
      { checkpoints: [], status: "running", code: null, last: null, unresolved: null },
      { checkpoints: [checkpoint()], status: "running", code: null, last: null, unresolved: { started: checkpoint(), outcome: null } },
      { checkpoints: confirmed(), status: "running", code: null, last: checkpoint(2, "confirmed"), unresolved: null },
      { checkpoints: [...confirmed(), checkpoint(3)], status: "running", code: null, last: checkpoint(2, "confirmed"), unresolved: { started: checkpoint(3), outcome: null } },
      { checkpoints: [...confirmed(), checkpoint(3), checkpoint(4, "unknown")], status: "recovering", code: "effect_unknown", last: checkpoint(2, "confirmed"),
        unresolved: { started: checkpoint(3), outcome: checkpoint(4, "unknown") } },
      { checkpoints: [checkpoint(), checkpoint(2, "failed")], status: "recovering", code: "execution_failed", last: null,
        unresolved: { started: checkpoint(), outcome: checkpoint(2, "failed") } },
      { checkpoints: [...confirmed(), checkpoint(3), checkpoint(4, "confirmed"), checkpoint(5)], status: "running", code: null,
        last: checkpoint(4, "confirmed"), unresolved: { started: checkpoint(5), outcome: null } },
    ];
    for (const value of cases) {
      const result = classifyFleetJournalRecovery(record(value.status, value.checkpoints, value.code));
      expect(result).toEqual({ kind: "needs_observation", operationId, lastConfirmed: value.last, unresolved: value.unresolved, errorCode: value.code });
    }
  });

  it("owns projected checkpoints and never aliases caller or another result", () => {
    const input = parse(record("recovering", [...confirmed(), checkpoint(3)], "host_offline"));
    const first = classifyFleetJournalRecovery(input);
    const second = classifyFleetJournalRecovery(input);
    first.lastConfirmed!.phase = "changed";
    first.unresolved!.started.phase = "changed";
    expect(input.checkpoints.map((value) => value.phase)).toEqual(["service_stop", "service_stop", "service_stop"]);
    expect(second.lastConfirmed!.phase).toBe("service_stop");
    expect(second.unresolved!.started.phase).toBe("service_stop");
    const unknown = parse(record("recovering", [checkpoint(), checkpoint(2, "unknown")], "effect_unknown"));
    const unknownProjection = classifyFleetJournalRecovery(unknown);
    unknownProjection.unresolved!.outcome!.phase = "changed";
    expect(unknown.checkpoints[1]!.phase).toBe("service_stop");
    expect(parseFleetJournalRecord(serializeFleetJournalRecord(input))).toEqual(input);
  });
});
