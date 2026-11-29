import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { parseFleetReopenRequest, parseFleetParentAdmission, parseFleetParentRebind, readFleetReopenRequest,
  parseFleetExistingInstallation, validateFleetWorkerSelector, validateFleetReopenSelection, validateFleetParentRebindHistory } from "./reopen-records.ts";
import { openFleetSystemdExistingInstallation } from "./existing-installation.ts";
import { openFleetSystemdExistingWorkerSession } from "./existing-worker-session.ts";

const installationId = "11111111-1111-4111-8111-111111111111";
const boot = "22222222-2222-4222-8222-222222222222";
const hostId = "33333333-3333-4333-8333-333333333333";
const generation = "44444444-4444-4444-8444-444444444444";
const operationId = "55555555-5555-4555-8555-555555555555";
const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");
const hash = (value: unknown) => createHash("sha256").update(encode(value)).digest("hex");
function admission(pid = 100, invocation = "a".repeat(32)) {
  return { format: "momo.fleet.systemd-parent", version: 1, installationId, boot, pid, start: String(pid * 10), pinsSha256: "b".repeat(64),
    manager: { unit: "momo-fleet-parent.service", mainPid: pid, invocation, cgroup: "/system.slice/momo-fleet-parent.service", peerPid: 1 },
    helperPid: pid + 1, helperStart: String(pid * 10 + 1) };
}
const previous = admission(), next = { ...admission(200, "c".repeat(32)), version: 2, previousParentSha256: hash(previous) };
const request = { schemaVersion: 1, installationId, previousParentSha256: hash(previous) };
function rebind() {
  return { format: "momo.fleet.systemd-rebind", version: 1, phase: "committed", installationId, boot,
    previousParent: previous, previousParentSha256: hash(previous), nextParent: next, nextParentSha256: hash(next),
    measurement: { schemaVersion: 1, hostId, generation, classification: "pending-provision", revision: 2,
      registrySha256: "d".repeat(64), bootstrapSha256: "e".repeat(64), jobs: [{ operationId, sha256: "f".repeat(64) }], sourceOperationId: operationId } };
}

it("binds an explicit canonical reopen request to exactly one prior parent", () => {
  const parsed = parseFleetReopenRequest(encode(request));
  expect(parsed).toEqual(request);
  expect(Object.isFrozen(parsed)).toBe(true);
  expect(() => validateFleetReopenSelection(parsed, parseFleetParentAdmission(encode(previous)), boot)).not.toThrow();
  expect(() => validateFleetReopenSelection(parsed, parseFleetParentAdmission(encode(next)), boot)).toThrow();
  expect(() => validateFleetReopenSelection(parsed, parseFleetParentAdmission(encode(previous)), generation)).toThrow();
});

it("rejects noncanonical, duplicate, oversized and foreign reopen fields", () => {
  for (const bytes of [encode({ ...request, root: "/tmp" }), Buffer.from(JSON.stringify(request)), Buffer.from(JSON.stringify(request, null, 2) + "\n"),
    Buffer.from(encode(request).toString().replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1')),
    encode({ ...request, previousParentSha256: "A".repeat(64) }), Buffer.alloc(4097, 32), Buffer.from([0xff])]) {
    expect(() => parseFleetReopenRequest(bytes)).toThrow();
  }
});

it("refuses caller-selected paths before touching the fixed restart request", async () => {
  await expect(Reflect.apply(readFleetReopenRequest, null, [{ path: "/tmp/request" }])).rejects.toThrow();
});

it("refuses caller asserted authority at the parent and restricted worker entry points", async () => {
  await expect(Reflect.apply(openFleetSystemdExistingInstallation, null, [{ parentPid: process.ppid }])).rejects.toThrow("arguments_not_supported");
  expect(() => Reflect.apply(openFleetSystemdExistingWorkerSession, null, [{ allowPending: true }])).toThrow("arguments_not_supported");
});

it("parses only the original complete immutable installation shape", () => {
  const value = { format: "momo.fleet.systemd-install", version: 1, installationId, pins: { node: "a".repeat(64) }, hostId, generation,
    registrySha256: "b".repeat(64), bootstrapSha256: "c".repeat(64), ancestry: Array.from({ length: 10 }, () => "1:2:16832:0:0") };
  expect(parseFleetExistingInstallation(encode(value))).toEqual(value);
  for (const changed of [{ ...value, pins: {} }, { ...value, ancestry: [] }, { ...value, ancestry: value.ancestry.map(() => "1:2:16832:42:0") },
    { ...value, retired: true }]) expect(() => parseFleetExistingInstallation(encode(changed))).toThrow();
});

it("checks actual parent admission field consistency before it can be rebound", () => {
  expect(parseFleetParentAdmission(encode(previous))).toEqual(previous);
  for (const changed of [{ ...previous, pid: 1 }, { ...previous, start: "01" }, { ...previous, helperPid: previous.pid },
    { ...previous, manager: { ...previous.manager, mainPid: 99 } }, { ...previous, manager: { ...previous.manager, invocation: "0".repeat(32) } },
    { ...previous, manager: { ...previous.manager, peerPid: 42 } }, { ...previous, manager: { ...previous.manager, cgroup: "/other" } },
    { ...previous, parentExited: true }]) expect(() => parseFleetParentAdmission(encode(changed))).toThrow();
});

it("accepts only a same-boot, same-installation, different-invocation parent rebind", () => {
  const value = rebind(), parsed = parseFleetParentRebind(encode(value));
  expect(parsed).toEqual(value);
  expect(Object.isFrozen(parsed.measurement.jobs[0])).toBe(true);
  for (const changed of [{ ...value, boot: generation }, { ...value, previousParentSha256: "0".repeat(64) },
    { ...value, nextParentSha256: "0".repeat(64) }, { ...value, nextParent: previous, nextParentSha256: hash(previous) },
    { ...value, nextParent: { ...next, pinsSha256: "0".repeat(64) }, nextParentSha256: hash({ ...next, pinsSha256: "0".repeat(64) }) },
    { ...value, nextParent: { ...next, manager: { ...next.manager, invocation: previous.manager.invocation } },
      nextParentSha256: hash({ ...next, manager: { ...next.manager, invocation: previous.manager.invocation } }) }]) {
    expect(() => parseFleetParentRebind(encode(changed))).toThrow();
  }
});

it("rejects pending measurements that lose the exact first-provision source", () => {
  const value = rebind();
  for (const changed of [{ ...value.measurement, revision: 3 }, { ...value.measurement, jobs: [] },
    { ...value.measurement, sourceOperationId: hostId }, { ...value.measurement, jobs: [...value.measurement.jobs, ...value.measurement.jobs] }]) {
    expect(() => parseFleetParentRebind(encode({ ...value, measurement: changed }))).toThrow();
  }
  expect(parseFleetParentRebind(encode({ ...value, measurement: { ...value.measurement,
    classification: "empty", revision: 1, jobs: [], sourceOperationId: null } })).measurement.classification).toBe("empty");
  expect(() => parseFleetParentRebind(encode({ ...value, measurement: { ...value.measurement, classification: "empty", revision: 1 } }))).toThrow();
});

it("rejects UTF-8 BOM bytes on every root-private record", () => {
  const installation = { format: "momo.fleet.systemd-install", version: 1, installationId, pins: { node: "a".repeat(64) }, hostId, generation,
    registrySha256: "b".repeat(64), bootstrapSha256: "c".repeat(64), ancestry: Array.from({ length: 10 }, () => "1:2:16832:0:0") };
  for (const [parse, value] of [[parseFleetReopenRequest, request], [parseFleetExistingInstallation, installation],
    [parseFleetParentAdmission, previous], [parseFleetParentRebind, rebind()]] as const) {
    expect(() => parse(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), encode(value)]))).toThrow();
  }
});

it("refuses a rebind that cannot identify its successor as requiring committed history", () => {
  const value = { ...rebind(), nextParent: admission(200, "c".repeat(32)), nextParentSha256: hash(admission(200, "c".repeat(32))) };
  expect(() => parseFleetParentRebind(encode(value))).toThrow();
});

it("requires a matching committed history for every marked successor", () => {
  const original = parseFleetParentAdmission(encode(previous)), successor = parseFleetParentAdmission(encode(next));
  const committed = parseFleetParentRebind(encode(rebind()));
  expect(() => validateFleetParentRebindHistory(original, null)).not.toThrow();
  expect(() => validateFleetParentRebindHistory(successor, committed)).not.toThrow();
  expect(() => validateFleetParentRebindHistory(successor, null)).toThrow();
  expect(() => validateFleetParentRebindHistory(original, committed)).toThrow();
  expect(() => validateFleetParentRebindHistory(successor, { ...committed, phase: "prepared" })).toThrow();
  for (const changed of [{ ...previous, previousParentSha256: hash(previous) }, { ...previous, version: 2 },
    { ...next, previousParentSha256: undefined }, { ...next, previousParentSha256: "not-a-digest" }]) {
    expect(() => parseFleetParentAdmission(encode(changed))).toThrow();
  }
});

it("requires an explicit recovery purpose while retaining canonical readonly request bytes", () => {
  expect(parseFleetReopenRequest(encode(request))).not.toHaveProperty("purpose");
  expect(parseFleetReopenRequest(encode({ ...request, purpose: "recover" })).purpose).toBe("recover");
  for (const purpose of [null, "resume", "", true]) expect(() => parseFleetReopenRequest(encode({ ...request, purpose }))).toThrow();
});

it("requires the parent-selected purpose in both worker modes and limits legacy admissions to readonly", () => {
  const readonly = parseFleetReopenRequest(encode(request)), recover = parseFleetReopenRequest(encode({ ...request, purpose: "recover" }));
  for (const selector of [readonly, recover]) {
    const bound = { ...next, version: 3, selectorSha256: hash(selector) };
    const active = parseFleetParentRebind(encode({ ...rebind(), nextParent: bound, nextParentSha256: hash(bound) })).nextParent;
    expect(() => validateFleetWorkerSelector(active, selector)).not.toThrow();
    expect(() => validateFleetWorkerSelector(active, selector === readonly ? recover : readonly)).toThrow();
    for (const changed of [{ ...selector, installationId: hostId }, { ...selector, previousParentSha256: "a".repeat(64) }]) {
      expect(() => validateFleetWorkerSelector(active, changed)).toThrow();
    }
  }
  const legacy = parseFleetParentAdmission(encode(next));
  expect(() => validateFleetWorkerSelector(legacy, readonly)).not.toThrow();
  expect(() => validateFleetWorkerSelector(legacy, recover)).toThrow();
  expect(() => validateFleetWorkerSelector(parseFleetParentAdmission(encode(previous)), readonly)).toThrow();
});
