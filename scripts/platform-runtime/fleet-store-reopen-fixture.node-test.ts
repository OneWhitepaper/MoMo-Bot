import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createFleetEmptyBootstrap } from "../../server/fleet-empty-bootstrap.ts";
import { guardFixture, identity, inspect } from "./fleet-store-fresh-fixture.node-test.ts";

const writer = "/fixture/native/fleet-store-fresh";
const trace = "/fixture/native/fleet-store-fresh-fsync.so";
const fleet = "/var/lib/openmausbot/.fleet";
const current = "/etc/openmausbot/fleet.json";
const scenario = process.env.MOMO_FLEET_FRESH_CASE;
const reopenCases = ["reopen", "reopen-prepared", "reopen-corrupt", "reopen-jobs", "reopen-lock"];

async function execute(args: string[], input: Uint8Array, onEvent?: (line: string) => void | Promise<void>) {
  const child = spawn(writer, args, { env: { LANG: "C", HOME: "/tmp", LD_PRELOAD: trace }, stdio: ["pipe", "ignore", "pipe", "pipe", "pipe"] });
  const control = child.stdio[4] as Writable;
  const lines = createInterface({ input: child.stdio[3] as Readable, crlfDelay: Infinity });
  const errors: string[] = [], events: string[] = [];
  child.stderr!.on("data", bytes => { if (errors.length < 10) errors.push(String(bytes).slice(0, 512)); });
  child.stdin!.on("error", () => {});
  control.on("error", () => {});
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  child.stdin!.end(input);
  try {
    for await (const line of lines) {
      assert.ok(line.length <= 128 && events.length < 64);
      events.push(line);
      await onEvent?.(line);
      control.write("+\n");
    }
    const outcome = await exited;
    return { ...outcome, events, stderr: errors.join(""), pid: child.pid };
  } finally {
    clearTimeout(timer);
    lines.close();
    control.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

test("a joined initial writer reopens only an intact committed empty Fleet store", {
  skip: !reopenCases.includes(scenario ?? "") ? "requires the owned Linux reopen fixture" : false, timeout: 20_000,
}, async () => {
  guardFixture();
  const vectors = createFleetEmptyBootstrap({ domain: "fleet.example.test", nextUid: 50_000, nextPort: 9_120 });
  const parts = [vectors.prepared, vectors.registry, vectors.committed].map(value => Buffer.from(value));
  const header = Buffer.alloc(12);
  parts.forEach((value, index) => header.writeUInt32BE(value.length, index * 4));
  const input = Buffer.concat([header, ...parts]);
  const initialized = await execute([], input);
  assert.equal(initialized.code, 0, initialized.stderr);
  if (scenario === "reopen-prepared") writeFileSync(`${fleet}/bootstrap.json`, vectors.prepared);
  if (scenario === "reopen-corrupt") writeFileSync(current, vectors.registry.replace("fleet.example.test", "other.example.test"));
  if (scenario === "reopen-jobs") writeFileSync(`${fleet}/jobs/unknown.json`, "{}\n", { mode: 0o600, flag: "wx" });
  const paths = [`${fleet}/host.lock`, `${fleet}/bootstrap.json`, current];
  const before = paths.map(path => ({ identity: identity(path, 0o100600, readFileSync(path).length), bytes: readFileSync(path) }));
  let contentionChecked = false;
  const reopened = await execute(["--reopen"], input, async event => {
    if (!event.startsWith("sync-before ") && event !== "readback reopened") return;
    assert.deepEqual(inspect(), { status: "unavailable", reason: "host_busy" });
    if (scenario === "reopen-lock" && !contentionChecked) {
      contentionChecked = true;
      const denied = await execute(["--reopen"], input);
      assert.equal(denied.code, 2);
      assert.deepEqual(denied.events, []);
      assert.match(denied.stderr, /unavailable: lock/u);
    }
  });
  const refused = ["reopen-prepared", "reopen-corrupt", "reopen-jobs"].includes(scenario!);
  assert.equal(reopened.code, refused ? 2 : 0, reopened.stderr);
  assert.equal(reopened.signal, null);
  if (refused) assert.deepEqual(reopened.events, []);
  else {
    assert.equal(reopened.events.filter(event => event.startsWith("sync-before ")).length, 7);
    assert.equal(reopened.events.filter(event => event.startsWith("sync-after ")).length, 7);
    assert.equal(reopened.events.at(-1), "readback reopened");
  }
  if (scenario === "reopen-lock") assert.equal(contentionChecked, true);
  paths.forEach((path, index) => {
    assert.equal(identity(path, 0o100600, before[index]!.bytes.length), before[index]!.identity);
    assert.deepEqual(readFileSync(path), before[index]!.bytes);
  });
  if (!refused) assert.deepEqual(inspect(), { status: "observed", bootstrap: "committed", content: "closed" });
  console.log(JSON.stringify({ scenario, runtime: process.version, joinedInitialPid: initialized.pid, reopenedPid: reopened.pid,
    reopenedEvents: reopened.events, fileIdentities: before.map(value => value.identity) }));
});

test("the fixture owner joins a predecessor that released its lock before reopening", {
  skip: scenario !== "reopen-owner" ? "requires the owned Linux predecessor fixture" : false, timeout: 20_000,
}, async () => {
  guardFixture();
  const vectors = createFleetEmptyBootstrap({ domain: "fleet.example.test", nextUid: 50_000, nextPort: 9_120 });
  const parts = [vectors.prepared, vectors.registry, vectors.committed].map(value => Buffer.from(value));
  const header = Buffer.alloc(12);
  parts.forEach((value, index) => header.writeUInt32BE(value.length, index * 4));
  const input = Buffer.concat([header, ...parts]);
  const order: string[] = [];
  let reopening: ReturnType<typeof execute> | undefined;
  let reopenStarted = false;
  const initial = execute(["--hold-exit"], input, async event => {
    if (event !== "readback released") return;
    order.push("predecessor_released_lock");
    assert.deepEqual(inspect(), { status: "observed", bootstrap: "committed", content: "closed" });
    const acquired = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "--conflict-exit-code", "73", `${fleet}/host.lock`, "/usr/bin/true"], {
      env: { LANG: "C", PATH: "/usr/bin:/bin", HOME: "/tmp" }, timeout: 3000, encoding: "utf8",
    });
    assert.equal(acquired.status, 0, acquired.error?.message ?? acquired.stderr);
    reopening = initial.then(() => {
      order.push("predecessor_joined", "reopen_started");
      reopenStarted = true;
      return execute(["--reopen"], input);
    });
    await setImmediate();
    assert.equal(reopenStarted, false);
    order.push("reopen_queued_while_predecessor_alive");
  });
  const initialized = await initial;
  assert.equal(initialized.code, 0, initialized.stderr);
  assert.ok(reopening);
  const reopened = await reopening;
  assert.equal(reopened.code, 0, reopened.stderr);
  assert.deepEqual(order, ["predecessor_released_lock", "reopen_queued_while_predecessor_alive", "predecessor_joined", "reopen_started"]);
  assert.deepEqual(inspect(), { status: "observed", bootstrap: "committed", content: "closed" });
  console.log(JSON.stringify({ scenario, runtime: process.version, joinedInitialPid: initialized.pid, reopenedPid: reopened.pid, order }));
});
