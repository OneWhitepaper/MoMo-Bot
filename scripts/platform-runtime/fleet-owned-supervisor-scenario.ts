import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";

const scenario = process.argv[2];
const product = "/opt/momo-fixture";
const trace = "/tmp/fleet-owned-worker-events.ndjson";
const events = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const until = async (predicate: () => boolean, timeout = 6000) => {
  const end = Date.now() + timeout;
  while (!predicate()) { assert.ok(Date.now() < end, "fixture observation timed out"); await pause(10); }
};

writeFileSync("/tmp/fleet-owned-worker-scenario", scenario, { mode: 0o600 });
const { fleetOwnedSupervisor: supervisor } = await import(`${product}/server/fleet-owned-supervisor.ts`);
const before = hash("/etc/openmausbot/fleet.json");
const first = supervisor.start();
assert.equal(supervisor.start(), first);
if (scenario === "startup-stop") {
  const stopping = supervisor.shutdown();
  assert.equal(supervisor.shutdown(), stopping);
  const successor = supervisor.start();
  assert.deepEqual(await first, { status: "unavailable", reason: "shutdown_requested" });
  assert.deepEqual(await stopping, { status: "stopped" });
  assert.deepEqual(await successor, { status: "ready", generation: 2 });
  assert.deepEqual(await supervisor.shutdown(), { status: "stopped" });
} else if (scenario === "production-refusal") {
  assert.deepEqual(await first, { status: "unavailable", reason: "retirement_required" });
  assert.deepEqual(await supervisor.start(), { status: "unavailable", reason: "retirement_required" });
  assert.equal(supervisor.inspect().events.filter((event: { event: string }) => event.event === "spawned").length, 1);
  assert.equal(supervisor.inspect().phase, "stopped");
  assert.equal(existsSync(trace), false);
} else if (scenario === "silent") {
  assert.deepEqual(await first, { status: "unavailable", reason: "startup_timeout" });
  assert.deepEqual(await supervisor.start(), { status: "unavailable", reason: "startup_timeout" });
} else {
  assert.equal((await first).status, "ready");
  if (scenario === "handoff" || scenario === "stubborn") {
    const stopping = supervisor.shutdown();
    assert.equal(supervisor.shutdown(), stopping);
    const successor = supervisor.start();
    const duplicate = supervisor.start();
    await until(() => events().some(event => event.event === "lock-released"));
    await pause(100);
    assert.equal(events().filter(event => event.event === "opened").length, 1);
    assert.equal(supervisor.inspect().events.some((event: { event: string }) => event.event === "exit"), false);
    assert.equal((await stopping).status, "stopped", JSON.stringify({ state: supervisor.inspect(), worker: events() }));
    assert.equal((await successor).status, "ready");
    assert.deepEqual(await duplicate, await successor);
    assert.equal(events().filter(event => event.event === "opened").length, 2);
    const state = supervisor.inspect();
    const closed = state.events.find((event: { event: string; generation: number }) => event.event === "child_closed" && event.generation === 1);
    const second = state.events.find((event: { event: string; generation: number }) => event.event === "spawned" && event.generation === 2);
    assert.ok(closed && second && closed.sequence < second.sequence);
    assert.equal(state.events.filter((event: { event: string; generation: number }) => event.event === "SIGKILL" && event.generation === 1).length, scenario === "stubborn" ? 1 : 0);
    for (const pipe of ["stdout_closed", "stderr_closed"]) assert.ok(state.events.find((event: { event: string; generation: number }) => event.event === pipe && event.generation === 1).sequence < second.sequence);
    assert.equal(events()[0].registrySha256, events().find(event => event.event === "opened" && event.pid !== events()[0].pid).registrySha256);
    assert.ok(events().filter(event => event.event === "opened").every(event => event.absentOperation === null && event.registrySha256 === before));
    assert.equal((await supervisor.shutdown()).status, "stopped");
  } else if (scenario === "hold-pipes") {
    const stopping = supervisor.shutdown();
    const successor = supervisor.start();
    assert.deepEqual(await stopping, { status: "unavailable", reason: "predecessor_unknown" });
    assert.deepEqual(await successor, { status: "unavailable", reason: "predecessor_unknown" });
    assert.equal(events().filter(event => event.event === "opened").length, 1);
    await until(() => supervisor.inspect().events.some((event: { event: string }) => event.event === "child_closed"));
    assert.deepEqual(await supervisor.start(), { status: "unavailable", reason: "predecessor_unknown" });
  } else {
    await until(() => supervisor.inspect().reason !== null);
    const refused = await supervisor.start();
    assert.deepEqual(refused, { status: "unavailable", reason: "worker_failed" });
    await supervisor.shutdown();
    assert.equal(events().filter(event => event.event === "opened").length, 1);
    assert.equal(supervisor.inspect().events.filter((event: { event: string }) => event.event === "spawned").length, 1);
  }
}
assert.equal(hash("/etc/openmausbot/fleet.json"), before);
assert.equal((await supervisor.shutdown()).status, "stopped", JSON.stringify({ state: supervisor.inspect(), worker: events() }));
process.stdout.write(JSON.stringify({ scenario, storeSha256: before, workerEvents: events(), supervisor: supervisor.inspect() }) + "\n");
