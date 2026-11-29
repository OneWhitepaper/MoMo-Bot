import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { fleetOwnerFixtureInput } from "../scripts/platform-runtime/fleet-store-owner-input.ts";
import { parseFleetBootstrap, serializeFleetBootstrap } from "./fleet-bootstrap.ts";
import { parseFleetPublication } from "./fleet-publication.ts";
import { adoptFleetStoreSession, openFleetStoreSession, retainFleetStoreOwner, type FleetStoreOwnerNative } from "./fleet-store-session.ts";

function recorded(empty = false) {
  const data = fleetOwnerFixtureInput(empty);
  const jobs = new Map<string, Buffer>();
  const operations: string[] = [];
  let ended = false;
  let failAt = "";
  let snapshots = 0;
  const native: FleetStoreOwnerNative = {
    snapshot() {
      snapshots++;
      return { current: data.current, bootstrap: data.bootstrap, jobs: [...jobs].map(([operationId, bytes]) => ({ operationId, bytes })) };
    },
    synchronize() { operations.push("synchronize"); },
    replaceRegistry(expected, next) {
      assert.equal(ended, false);
      assert.deepEqual(expected, data.current);
      operations.push("registry");
      if (failAt === "registry") throw new Error("synthetic publication uncertainty");
      data.current = Buffer.from(next);
    },
    replaceJob(id, expected, next) {
      assert.equal(ended, false);
      assert.deepEqual(expected, jobs.get(id) ?? null);
      const phase = parseFleetPublication(next).publication.phase;
      operations.push(`job:${phase}`);
      if (failAt === `job:${phase}`) throw new Error("synthetic publication uncertainty");
      jobs.set(id, Buffer.from(next));
    },
    close() { operations.push("close"); ended = true; },
  };
  return { data, jobs, native, operations, fail: (name: string) => { failAt = name; }, snapshots: () => snapshots };
}

it("keeps the production supplier closed without trusted retirement and rejects caller assertions", () => {
  assert.deepEqual(openFleetStoreSession(), { status: "unavailable", reason: "retirement_required" });
  assert.deepEqual(Reflect.apply(openFleetStoreSession, null, [{ retired: true }]), { status: "unavailable", reason: "arguments_not_supported" });
});

it("adopts an existing committed empty store and synchronizes before returning its owner", () => {
  const r = recorded(true), session = adoptFleetStoreSession(r.native);
  assert.deepEqual(r.operations, ["synchronize"]);
  assert.ok(r.snapshots() >= 2);
  assert.equal(session.read(randomUUID()), null);
  session.close(); session.close();
  assert.deepEqual(r.operations, ["synchronize", "close"]);
  assert.throws(() => session.read(randomUUID()), { code: "session_closed" });
});

it("rejects uncommitted and inconsistent bootstrap before any sync", () => {
  for (const kind of ["prepared", "changed-current"] as const) {
    const r = recorded(true);
    if (kind === "prepared") r.data.bootstrap = Buffer.from(serializeFleetBootstrap({ ...parseFleetBootstrap(r.data.bootstrap), phase: "prepared" }));
    else r.data.current = Buffer.from(r.data.current.toString().replace('"revision":1', '"revision":2'));
    assert.throws(() => adoptFleetStoreSession(r.native));
    assert.deepEqual(r.operations, ["close"]);
  }
});

it("publishes a prepared job, claimed registry and claimed job in order, then replays without writes", () => {
  const r = recorded(), session = adoptFleetStoreSession(r.native);
  const claimed = session.claim(r.data.command);
  assert.equal(claimed.publication.phase, "claimed");
  assert.equal(claimed.record.status, "running");
  assert.deepEqual(r.operations, ["synchronize", "job:prepared", "registry", "job:claimed"]);
  assert.equal(JSON.parse(r.data.current.toString()).recoveryRequiredJobId, r.data.command!.operationId);
  assert.deepEqual(session.claim(r.data.command), claimed);
  assert.equal(r.operations.length, 4);
  assert.throws(() => session.claim({ ...r.data.command, action: "retain" }), { code: "operation_conflict" });
  assert.throws(() => session.claim({ ...r.data.command, operationId: randomUUID(), expectedRevision: 2 }), { code: "recovery_required" });
  claimed.record.status = "succeeded";
  assert.equal(session.read(r.data.command!.operationId)?.record.status, "running");
  session.close();
  const snapshotsBefore = r.snapshots();
  assert.throws(() => adoptFleetStoreSession({ ...r.native, close() {} }), { code: "recovery_required" });
  assert.equal(r.snapshots(), snapshotsBefore + 1);
});

it("appends durable checkpoints and keeps the same checkpoint replay inert", () => {
  const r = recorded(), session = adoptFleetStoreSession(r.native);
  const command = r.data.command!;
  session.claim(command);
  const started = { sequence: 1, workspaceId: command.workspaceIds[0], phase: "stop_service", outcome: "started", at: "2026-11-23T00:00:00.000Z" };
  const confirmed = { ...started, sequence: 2, outcome: "confirmed", at: "2026-11-23T00:00:01.000Z" };
  session.checkpoint(command.operationId, started);
  const after = session.checkpoint(command.operationId, confirmed);
  const length = r.operations.length;
  assert.deepEqual(session.checkpoint(command.operationId, confirmed), after);
  assert.equal(r.operations.length, length);
  assert.equal(session.read(command.operationId)?.record.checkpoints.length, 2);
  session.close();
});

function retained(r: ReturnType<typeof recorded>, session: ReturnType<typeof adoptFleetStoreSession>) {
  const command = { ...r.data.command!, action: "retain" };
  session.claim(command);
  const phases = ["revoke_access", "stop_service", "disable_service", "confirm_stopped", "remove_site", "remove_environment", "confirm_retention"];
  for (const [index, phase] of phases.entries()) {
    for (const [step, outcome] of ["started", "confirmed"].entries()) session.checkpoint(command.operationId,
      { sequence: index * 2 + step + 1, workspaceId: command.workspaceIds[0], phase, outcome, at: "2026-11-23T00:00:00.000Z" });
  }
  return command;
}

it("finishes a fully checkpointed retention through finalizing, final registry and committed publication", () => {
  const r = recorded(), session = adoptFleetStoreSession(r.native);
  const before = JSON.parse(r.data.current.toString());
  const command = retained(r, session);
  const count = r.operations.length;
  const done = session.finishRetention(command.operationId);
  assert.equal(done.publication.phase, "committed");
  assert.equal(done.record.status, "succeeded");
  assert.deepEqual(r.operations.slice(count), ["job:finalizing", "registry", "job:committed"]);
  const after = JSON.parse(r.data.current.toString());
  assert.equal(after.revision, before.revision + 2);
  assert.equal(after.recoveryRequiredJobId, null);
  assert.equal(after.workspaces.alpha.status, "retained");
  assert.equal(after.workspaces.alpha.activeJobId, null);
  assert.deepEqual(after.workspaces.alpha.reservation, before.workspaces.alpha.reservation);
  assert.deepEqual(after.workspaces.beta, before.workspaces.beta);
  assert.deepEqual(session.finishRetention(command.operationId), done);
  assert.equal(r.operations.length, count + 3);
  session.close();
  const reopened = adoptFleetStoreSession({ ...r.native, close() {} });
  assert.equal(reopened.read(command.operationId)?.record.status, "succeeded");
  reopened.close();
});

it("does not finalize partial or reordered retention postconditions", () => {
  const r = recorded(), session = adoptFleetStoreSession(r.native);
  const command = { ...r.data.command!, action: "retain" };
  session.claim(command);
  assert.throws(() => session.finishRetention(command.operationId), /postconditions are incomplete/);
  session.checkpoint(command.operationId, { sequence: 1, workspaceId: command.workspaceIds[0], phase: "confirm_retention", outcome: "started", at: "2026-11-23T00:00:00.000Z" });
  const before = r.operations.length;
  assert.throws(() => session.finishRetention(command.operationId), /inconsistent with the plan/);
  assert.equal(r.operations.length, before);
  session.close();
});

it.each(["job:finalizing", "registry", "job:committed"])("retains an unresolved record after uncertain retention %s", phase => {
  const r = recorded(), session = adoptFleetStoreSession(r.native);
  const command = retained(r, session);
  r.fail(phase);
  assert.throws(() => session.finishRetention(command.operationId), { code: "write_uncertain" });
  assert.equal(r.operations.at(-1), "close");
  assert.throws(() => adoptFleetStoreSession({ ...r.native, close() {} }), { code: "recovery_required" });
});

it.each(["job:prepared", "registry", "job:claimed"])("closes the held owner after an uncertain %s and refuses a normal reopen", (phase) => {
  const r = recorded(), session = adoptFleetStoreSession(r.native);
  r.fail(phase);
  assert.throws(() => session.claim(r.data.command), { code: "write_uncertain" });
  assert.equal(r.operations.at(-1), "close");
  assert.throws(() => session.checkpoint(r.data.command!.operationId, {}), { code: "session_closed" });
  if (phase !== "job:prepared") assert.throws(() => adoptFleetStoreSession({ ...r.native, close() {} }), { code: "recovery_required" });
});

it("rejects snapshot drift during synchronization and closes the owner", () => {
  const r = recorded(true);
  r.native.synchronize = () => { r.operations.push("synchronize"); r.data.current = Buffer.from(r.data.current.toString().replace('"revision":1', '"revision":2')); };
  assert.throws(() => adoptFleetStoreSession(r.native), { code: "store_changed" });
  assert.deepEqual(r.operations, ["synchronize", "close"]);
});

it("owns snapshot bytes before the native boundary is called again", () => {
  const r = recorded(), original = r.native.snapshot;
  r.native.snapshot = () => {
    const value = original() as { current: Buffer; bootstrap: Buffer; jobs: [] };
    return { ...value, current: Buffer.from(value.current), bootstrap: Buffer.from(value.bootstrap) };
  };
  const session = adoptFleetStoreSession(r.native);
  const record = session.claim(r.data.command);
  record.record.command.operationId = randomUUID();
  assert.equal(session.read(r.data.command!.operationId)?.record.command.operationId, r.data.command!.operationId);
  session.close();
});

it("closes an observer after detected drift and rejects further access", () => {
  const r = recorded(true), session = adoptFleetStoreSession(r.native);
  r.data.current = Buffer.from(r.data.current.toString().replace('"revision":1', '"revision":2'));
  assert.throws(() => session.read(randomUUID()), { code: "store_changed" });
  assert.equal(r.operations.at(-1), "close");
  assert.throws(() => session.claim({}), { code: "session_closed" });
});

it("refuses accessor, proxy, shared and sparse snapshots without evaluating user code", () => {
  const r = recorded(true);
  let getters = 0;
  const fixtures = [
    Object.defineProperty({}, "current", { enumerable: true, get() { getters++; throw new Error("getter must stay inert"); } }),
    new Proxy({}, { ownKeys() { getters++; throw new Error("proxy must stay inert"); } }),
    { current: new Uint8Array(new SharedArrayBuffer(4)), bootstrap: r.data.bootstrap, jobs: [] },
    { current: r.data.current, bootstrap: r.data.bootstrap, jobs: Array(1) },
  ];
  for (const value of fixtures) assert.throws(() => adoptFleetStoreSession({ ...r.native, snapshot: () => value }));
  assert.equal(getters, 0);
  assert.equal(r.operations.filter(value => value === "close").length, fixtures.length);
});

it("revokes an invalid metadata borrow immediately but keeps its native owner until explicit release", () => {
  const r = recorded(true), held = retainFleetStoreOwner(r.native), session = adoptFleetStoreSession(held.borrowed);
  r.data.current[0] = 0;
  assert.throws(() => session.identity()); assert.throws(() => held.borrowed.snapshot(), { code: "session_closed" });
  session.close(); assert.deepEqual(r.operations, ["synchronize"]);
  held.close(); held.close(); assert.deepEqual(r.operations, ["synchronize", "close"]);
});
