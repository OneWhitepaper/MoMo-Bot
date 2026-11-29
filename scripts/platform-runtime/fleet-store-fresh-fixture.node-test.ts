import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFleetBootstrap } from "../../server/fleet-bootstrap.ts";
import { createFleetEmptyBootstrap } from "../../server/fleet-empty-bootstrap.ts";
import { parseFleetRegistryV2 } from "../../server/fleet-registry.ts";

const config = "/etc/openmausbot";
const base = "/var/lib/openmausbot";
const fleet = `${base}/.fleet`;
const lock = `${fleet}/host.lock`;
const jobs = `${fleet}/jobs`;
const bootstrap = `${fleet}/bootstrap.json`;
const current = `${config}/fleet.json`;
const writer = "/fixture/native/fleet-store-fresh";
const trace = "/fixture/native/fleet-store-fresh-fsync.so";
const checkSource = new URL("../../server/fleet-store.ts", import.meta.url);
const freshCases = ["success", "namespace", "prepared", "genesis", "committed"] as const;
type Phase = (typeof freshCases)[number];
const busy = { status: "unavailable", reason: "host_busy" };

export function guardFixture() {
  assert.equal(process.platform, "linux");
  assert.equal(process.pid, 1);
  assert.equal(process.geteuid?.(), 0);
  assert.equal(process.getegid?.(), 0);
  assert.match(process.env.MOMO_FLEET_FRESH_OWNER ?? "", /^[0-9a-f-]{36}$/u);
  assert.equal(fileURLToPath(import.meta.url), "/fixture/scripts/platform-runtime/fleet-store-fresh-fixture.node-test.ts");
  const status = readFileSync("/proc/self/status", "utf8");
  for (const field of ["CapEff", "CapPrm", "CapBnd"]) assert.match(status, new RegExp(`^${field}:\\s+0+$`, "mu"));
  assert.match(status, /^NoNewPrivs:\s+1$/mu);
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => line.split(" "));
  const at = (path: string) => {
    const matches = mounts.filter(values => values[4] === path);
    assert.equal(matches.length, 1);
    return matches[0]!;
  };
  for (const path of ["/", "/fixture"]) assert.ok(at(path)[5]!.split(",").includes("ro"));
  for (const path of [base, config]) {
    const fields = at(path), separator = fields.indexOf("-");
    assert.equal(fields[separator + 1], "tmpfs");
    assert.ok(fields[5]!.split(",").includes("rw"));
    assert.ok(!fields.slice(6, separator).some(value => value.startsWith("shared:")));
    assert.deepEqual(readdirSync(path), []);
  }
  assert.notEqual(statSync(base, { bigint: true }).dev, statSync(config, { bigint: true }).dev);
}

export function inspect() {
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval",
    `import { inspectFleetStore } from ${JSON.stringify(checkSource.href)}; process.stdout.write(JSON.stringify(inspectFleetStore()));`], {
    env: { LANG: "C", PATH: "/usr/bin:/bin", HOME: "/tmp" }, encoding: "utf8", timeout: 5000, maxBuffer: 8192,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout) as unknown;
}

export function identity(path: string, mode: number, size?: number) {
  const stat = statSync(path, { bigint: true });
  assert.equal(stat.uid, 0n);
  assert.equal(stat.gid, 0n);
  assert.equal(stat.mode, BigInt(mode));
  if (size !== undefined) {
    assert.equal(stat.size, BigInt(size));
    assert.equal(stat.nlink, 1n);
  }
  return `${stat.dev} ${stat.ino}`;
}

function onlyEntry(path: string, prefix: string) {
  const matches = readdirSync(path).filter(name => name.startsWith(prefix));
  assert.equal(matches.length, 1);
  return `${path}/${matches[0]}`;
}

function held(path: string) {
  const contender = spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "--conflict-exit-code", "73", path, "/usr/bin/true"], {
    env: { LANG: "C", PATH: "/usr/bin:/bin", HOME: "/tmp" }, encoding: "utf8", timeout: 5000, maxBuffer: 8192,
  });
  assert.equal(contender.status, 73, contender.error?.message ?? contender.stderr);
}

const scenario = process.env.MOMO_FLEET_FRESH_CASE as Phase | undefined;
test("fresh Fleet store holds its staged lock through durable genesis publication", {
  skip: scenario === undefined || !freshCases.includes(scenario) ? "requires the owned Linux fresh-store fixture" : false, timeout: 30_000,
}, async () => {
  assert.ok(scenario && freshCases.includes(scenario));
  guardFixture();
  assert.deepEqual(inspect(), { status: "unavailable", reason: "layout_unavailable" });
  const selection = { domain: "fleet.example.test", nextUid: 50_000, nextPort: 9_120 };
  const vectors = createFleetEmptyBootstrap(selection);
  const prepared = Buffer.from(vectors.prepared), genesis = Buffer.from(vectors.registry), committed = Buffer.from(vectors.committed);
  const header = Buffer.alloc(12);
  [prepared, genesis, committed].forEach((value, index) => header.writeUInt32BE(value.length, index * 4));
  const input = Buffer.concat([header, prepared, genesis, committed]);
  const child = spawn(writer, [], {
    env: { LANG: "C", HOME: "/tmp", LD_PRELOAD: trace }, stdio: ["pipe", "ignore", "pipe", "pipe", "pipe"],
  });
  assert.ok(child.stdin && child.stderr);
  const control = child.stdio[4] as Writable;
  const lines = createInterface({ input: child.stdio[3] as Readable, crlfDelay: Infinity });
  const errors: string[] = [];
  child.stderr.on("data", bytes => { if (errors.length < 10) errors.push(String(bytes).slice(0, 512)); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(resolve => {
    child.once("error", error => resolve({ code: null, signal: null, error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 24_000);
  child.stdin.on("error", error => errors.push(error.message));
  control.on("error", error => errors.push(error.message));
  child.stdin.end(input);
  const expected = ["namespace", "prepared", "genesis", "committed"] as const;
  const heads: string[] = [];
  const readbacks: string[] = [];
  const syncs: string[] = [];
  let lockIdentity: string | undefined;
  let interrupted = false;
  let syncBefore: string | undefined;
  try {
    for await (const line of lines) {
      assert.ok(line.length <= 128 && heads.length + readbacks.length + syncs.length <= 20);
      const [kind, first, second] = line.split(" ");
      if (kind === "sync-before") {
        assert.equal(syncBefore, undefined);
        syncBefore = `${first} ${second}`;
        if (syncs.length < 3) {
          const stage = onlyEntry(base, ".fleet-install-");
          assert.ok(!readdirSync(base).includes(".fleet"));
          const stageLock = `${stage}/host.lock`;
          const staged = [identity(stageLock, 0o100600, 0), identity(`${stage}/jobs`, 0o40700), identity(stage, 0o40700)];
          lockIdentity ??= staged[0];
          assert.equal(staged[0], lockIdentity);
          assert.equal(syncBefore, staged[syncs.length]);
          held(stageLock);
        } else if (syncs.length % 2 === 0) {
          const target = syncs.length === 6 ? onlyEntry(config, ".fleet-registry-") : onlyEntry(fleet, ".bootstrap-");
          const bytes = syncs.length === 4 ? prepared : syncs.length === 6 ? genesis : committed;
          assert.equal(syncBefore, identity(target, 0o100600, bytes.length));
          assert.deepEqual(readFileSync(target), bytes);
        } else {
          const phase = expected[heads.length];
          assert.ok(phase);
          const parent = phase === "namespace" ? base : phase === "genesis" ? config : fleet;
          assert.equal(syncBefore, identity(parent, 0o40700));
          assert.deepEqual(inspect(), busy);
          const observed = identity(lock, 0o100600, 0);
          lockIdentity ??= observed;
          assert.equal(observed, lockIdentity);
          heads.push(phase);
          if (phase === scenario) {
            assert.equal(child.kill("SIGKILL"), true);
            interrupted = true;
            break;
          }
        }
      } else if (kind === "sync-after") {
        assert.ok(syncBefore);
        assert.equal(`${first} ${second}`, syncBefore);
        syncs.push(syncBefore);
        syncBefore = undefined;
      } else {
        assert.equal(kind, "readback");
        assert.ok(first);
        assert.equal(first, expected[readbacks.length]);
        assert.equal(first, heads.at(-1));
        assert.equal(syncBefore, undefined);
        assert.deepEqual(inspect(), busy);
        assert.equal(identity(lock, 0o100600, 0), lockIdentity);
        readbacks.push(first);
      }
      control.write("+\n");
    }
    const index = expected.indexOf(scenario as (typeof expected)[number]);
    const visited = index === -1 ? expected : expected.slice(0, index + 1);
    const outcome = await exited;
    assert.deepEqual(heads, [...visited], `writer did not reach the parent fsync boundaries: ${[outcome.error?.message, ...errors].filter(Boolean).join("; ")}`);
    assert.deepEqual(readbacks, [...(interrupted ? visited.slice(0, -1) : visited)]);
    assert.deepEqual(outcome, interrupted ? { code: null, signal: "SIGKILL" } : { code: 0, signal: null });
    assert.equal(syncs.length, interrupted ? 3 + index * 2 : 10);
    const phase = scenario === "success" ? "committed" : scenario;
    assert.equal(identity(lock, 0o100600, 0), lockIdentity);
    identity(fleet, 0o40700);
    identity(jobs, 0o40700);
    assert.deepEqual(readdirSync(base), [".fleet"]);
    assert.deepEqual(readdirSync(jobs), []);
    assert.deepEqual(readdirSync(fleet).sort(), phase === "namespace" ? ["host.lock", "jobs"] : ["bootstrap.json", "host.lock", "jobs"]);
    const hasGenesis = phase === "genesis" || phase === "committed";
    assert.deepEqual(readdirSync(config), hasGenesis ? ["fleet.json"] : []);
    if (phase !== "namespace") {
      const envelope = readFileSync(bootstrap);
      assert.deepEqual(envelope, phase === "committed" ? committed : prepared);
      const decoded = parseFleetBootstrap(envelope);
      assert.deepEqual(decoded.origin, { kind: "empty" });
      assert.equal(decoded.phase, phase === "committed" ? "committed" : "prepared");
      assert.deepEqual(Buffer.from(decoded.genesis), genesis);
      identity(bootstrap, 0o100600, envelope.length);
    }
    if (hasGenesis) {
      const saved = readFileSync(current);
      assert.deepEqual(saved, genesis);
      identity(current, 0o100600, genesis.length);
      const registry = parseFleetRegistryV2(saved.toString("utf8"));
      assert.equal(registry.revision, 1);
      assert.deepEqual(Object.keys(registry.workspaces), []);
      assert.deepEqual(registry.tombstones, []);
      assert.equal(registry.recoveryRequiredJobId, null);
      assert.equal(registry.domain, selection.domain);
    }
    assert.deepEqual(inspect(), phase === "namespace" ? { status: "observed", bootstrap: "absent", content: "uninitialized" } :
      phase === "committed" ? { status: "observed", bootstrap: "committed", content: "closed" } :
        { status: "observed", bootstrap: "prepared", content: "pending" });
    const retry = spawnSync(writer, [], { input, encoding: "utf8", env: { LANG: "C", HOME: "/tmp" }, timeout: 5000, maxBuffer: 8192 });
    if (retry.error) throw retry.error;
    assert.equal(retry.status, 2, retry.stderr);
    assert.equal(identity(lock, 0o100600, 0), lockIdentity);
    if (phase !== "namespace") assert.deepEqual(readFileSync(bootstrap), phase === "committed" ? committed : prepared);
    if (hasGenesis) assert.deepEqual(readFileSync(current), genesis);
    console.log(JSON.stringify({ scenario, runtime: process.version, pid: child.pid, interrupted, heads, readbacks, syncs, lockIdentity }));
  } finally {
    clearTimeout(timer);
    lines.close();
    control.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});
