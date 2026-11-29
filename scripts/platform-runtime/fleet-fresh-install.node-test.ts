import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { test } from "node:test";

const product = "/opt/openmausbot/fleet", parent = `${product}/server/fleet-fresh-parent.ts`;
const enabled = process.platform === "linux" && /^[0-9a-f-]{36}$/u.test(process.env.MOMO_FLEET_FRESH_INSTALL_FIXTURE ?? "");
const storeSnapshot = () => ["/etc/openmausbot/fleet.json", "/var/lib/openmausbot/.fleet/bootstrap.json", "/var/lib/openmausbot/.fleet/host.lock"].map(path => {
  const state = lstatSync(path, { bigint: true });
  return { path, bytes: readFileSync(path).toString("hex"), identity: [state.dev, state.ino, state.mode, state.uid, state.gid, state.nlink, state.size, state.mtimeNs, state.ctimeNs].join(":") };
});
const selection = { domain: "fleet.example.test", nextPort: 9120, nextUid: 50000 };
const call = (input: unknown = selection, env = { LANG: "C" }) => spawnSync(process.execPath, [parent], {
  env, encoding: "utf8", input: JSON.stringify(input), timeout: 10_000,
});

test("fixed root Fleet installer owns first publication and refuses all prior namespace", { skip: enabled ? false : "requires owned disposable Linux fixture", timeout: 35_000 }, async t => {
  assert.equal(process.pid, 1); assert.equal(process.geteuid!(), 0);
  assert.equal(process.version, "v24.19.0");
  for (const name of [product, "/etc/openmausbot", "/var/lib/openmausbot", "/var/lib/.momo-fleet-install.lock", "/var/lib/.momo-fleet-install.json", "/run/systemd"]) assert.equal(existsSync(name), false);
  chmodSync(process.execPath, 0o555);
  cpSync("/fixture", product, { recursive: true });
  chmodSync("/opt/openmausbot", 0o700); chmodSync(product, 0o700);
  const clear = () => { for (const name of ["/etc/systemd/system/openmausbot-fleet.service", "/run/openmausbot", "/etc/openmausbot", "/var/lib/openmausbot", "/var/lib/.momo-fleet-install.lock", "/var/lib/.momo-fleet-install.json", "/run/systemd"]) rmSync(name, { recursive: true, force: true }); };
  for (const [name, setup] of [
    ["prior-empty-config", () => mkdirSync("/etc/openmausbot", { mode: 0o700 })],
    ["prior-empty-store", () => mkdirSync("/var/lib/openmausbot", { mode: 0o700 })],
    ["prior-lock", () => writeFileSync("/var/lib/.momo-fleet-install.lock", "", { mode: 0o600 })],
    ["prior-journal", () => writeFileSync("/var/lib/.momo-fleet-install.json", "", { mode: 0o600 })],
    ["systemd-controller", () => mkdirSync("/run/systemd", { mode: 0o700 })],
    ["legacy-unit", () => { mkdirSync("/etc/systemd/system", { recursive: true, mode: 0o755 }); writeFileSync("/etc/systemd/system/openmausbot-fleet.service", "", { mode: 0o600 }); }],
    ["legacy-control-namespace", () => mkdirSync("/run/openmausbot", { mode: 0o700 })],
  ] as const) await t.test(name, () => {
    clear(); setup(); const result = call(); assert.equal(result.status, 78, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: "unavailable", reason: "retirement_required" });
    assert.equal(existsSync("/etc/openmausbot/fleet.json"), false);
    console.log(JSON.stringify({ freshInstallObservation: { scenario: name, refused: true, registryAbsent: true } }));
  });
  await t.test("caller-authority", () => {
    clear(); const result = call({ ...selection, retired: true }); assert.equal(result.status, 78, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { status: "unavailable", reason: "arguments_not_supported" });
    assert.equal(existsSync("/var/lib/.momo-fleet-install.lock"), false);
    console.log(JSON.stringify({ freshInstallObservation: { scenario: "caller-authority", refused: true, untouched: true } }));
  });
  await t.test("actual-worker-missing-install", async () => {
    clear();
    const child = spawn(process.execPath, [`${product}/server/fleet-owned-worker.ts`], { env: { LANG: "C" }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const messages: unknown[] = []; child.on("message", message => messages.push(message)); child.stdout!.resume(); child.stderr!.resume();
    const code = await new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
    assert.equal(code, 78); assert.deepEqual(messages, [{ type: "refused", reason: "retirement_required" }]);
    assert.equal(existsSync("/etc/openmausbot"), false); assert.equal(existsSync("/var/lib/.momo-fleet-install.lock"), false);
    console.log(JSON.stringify({ freshInstallObservation: { scenario: "actual-worker-missing-install", refused: true, untouched: true } }));
  });
  await t.test("native-write-uncertainty", () => {
    clear();
    const result = spawnSync("/bin/sh", ["-c", `ulimit -f 0; exec /usr/bin/env -i LANG=C /usr/local/bin/node ${parent}`], {
      env: { LANG: "C" }, input: JSON.stringify(selection), encoding: "utf8", timeout: 10_000,
    });
    assert.equal(result.status, 78, result.stderr + result.stdout);
    assert.deepEqual(JSON.parse(result.stdout), { status: "unavailable", reason: "installation_uncertain" });
    assert.equal(existsSync("/var/lib/.momo-fleet-install.lock"), true); assert.equal(existsSync("/etc/openmausbot/fleet.json"), false);
    const retry = call(); assert.equal(retry.status, 78);
    assert.deepEqual(JSON.parse(retry.stdout), { status: "unavailable", reason: "retirement_required" });
    console.log(JSON.stringify({ freshInstallObservation: { scenario: "native-write-uncertainty", sealed: true, registryAbsent: true } }));
  });
  await t.test("fresh-publication", async () => {
    clear();
    const child = spawn(process.execPath, [parent], { env: { LANG: "C" }, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = ""; child.stderr.on("data", value => { stderr += String(value); });
    const closed = new Promise<number | null>(resolve => child.once("close", resolve));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.end(JSON.stringify(selection));
    try {
      const first = await lines.next(); assert.equal(first.done, false, stderr);
      const ready = JSON.parse(first.value!);
      assert.equal(ready.status, "ready", first.value);
      assert.equal(ready.generation, 1);
      const unauthorized = spawn(process.execPath, [`${product}/server/fleet-owned-worker.ts`], { env: { LANG: "C" }, stdio: ["ignore", "pipe", "pipe", "ipc"] });
      const unauthorizedMessages: unknown[] = []; unauthorized.on("message", value => unauthorizedMessages.push(value)); unauthorized.stdout!.resume(); unauthorized.stderr!.resume();
      const denied = await new Promise<number | null>(resolve => unauthorized.once("close", resolve));
      assert.equal(denied, 78); assert.deepEqual(unauthorizedMessages, [{ type: "refused", reason: "retirement_required" }]);
      const originalStore = storeSnapshot();
      child.kill("SIGUSR1");
      const second = await lines.next(); assert.equal(second.done, false, stderr);
      const successor = JSON.parse(second.value!);
      assert.equal(successor.status, "ready", second.value); assert.equal(successor.generation, 2);
      const events = successor.supervisor.events as { event: string; generation: number; sequence: number }[];
      const spawned = events.find(event => event.generation === 2 && event.event === "spawned")!;
      for (const required of ["exit", "child_closed", "stdout_closed", "stderr_closed", "ipc_disconnected", "joined"])
        assert.ok(events.find(event => event.generation === 1 && event.event === required)!.sequence < spawned.sequence);
      child.kill("SIGTERM"); assert.equal(await closed, 0, stderr);
      assert.deepEqual(storeSnapshot(), originalStore);
      const installation = JSON.parse(readFileSync("/etc/openmausbot/fleet-install.json", "utf8"));
      const registry = JSON.parse(readFileSync("/etc/openmausbot/fleet.json", "utf8"));
      assert.equal(installation.format, "momo.fleet.fresh-install"); assert.equal(installation.ancestry.length, 10);
      assert.equal(installation.hostId, registry.hostId); assert.equal(installation.generation, registry.generation);
      assert.deepEqual(registry.workspaces, {}); assert.equal(registry.revision, 1);
      assert.equal(JSON.parse(readFileSync("/var/lib/.momo-fleet-install.json", "utf8")).phase, "committed");
      assert.deepEqual(readdirSync("/var/lib/openmausbot/.fleet").sort(), ["bootstrap.json", "host.lock", "jobs"]);
      const retry = call(); assert.equal(retry.status, 78);
      assert.deepEqual(JSON.parse(retry.stdout), { status: "unavailable", reason: "retirement_required" });
      console.log(JSON.stringify({ freshInstallObservation: { scenario: "fresh-publication", installation, registry,
        actualProductWorker: true, secondParentRefused: true, supervisor: successor.supervisor } }));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    }
  });
  for (const scenario of ["missing-install", "stale-parent", "mismatched-install", "uncommitted-journal", "unsealed-worker", "wrong-owner-role", "crashed-parent"] as const) await t.test(scenario, async () => {
    clear();
    const child = spawn(process.execPath, [parent], { env: { LANG: "C" }, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.resume(); const closed = new Promise<number | null>(resolve => child.once("close", resolve));
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator](); child.stdin.end(JSON.stringify(selection));
    try {
      const first = await lines.next(); assert.equal(first.done, false);
      assert.equal(JSON.parse(first.value!).status, "ready", first.value);
      const store = storeSnapshot();
      if (scenario === "crashed-parent") {
        child.kill("SIGKILL"); await closed;
        const retry = call(); assert.equal(retry.status, 78);
        assert.deepEqual(JSON.parse(retry.stdout), { status: "unavailable", reason: "retirement_required" });
      } else {
        if (scenario === "unsealed-worker") chmodSync(`${product}/server/fleet-owned-worker.ts`, 0o600);
        else if (scenario === "wrong-owner-role") {
          const path = `${product}/server/native/fleet-store-owner/linux-arm64-gnu/manifest.json`;
          const changed = JSON.parse(readFileSync(path, "utf8")); changed.kind = "momo.fleet-store.readonly";
          chmodSync(path, 0o600); writeFileSync(path, JSON.stringify(changed) + "\n"); chmodSync(path, 0o400);
        }
        else if (scenario === "missing-install") rmSync("/etc/openmausbot/fleet-install.json");
        else {
          const path = scenario === "stale-parent" ? "/etc/openmausbot/fleet-parent.json" : scenario === "uncommitted-journal"
            ? "/var/lib/.momo-fleet-install.json" : "/etc/openmausbot/fleet-install.json";
          const changed = JSON.parse(readFileSync(path, "utf8"));
          if (scenario === "stale-parent") changed.start = "1";
          else if (scenario === "uncommitted-journal") changed.phase = "prepared";
          else changed.pins.node = "0".repeat(64);
          writeFileSync(path, JSON.stringify(changed) + "\n");
        }
        child.kill("SIGUSR1"); const next = await lines.next(); assert.equal(next.done, false);
        const refused = JSON.parse(next.value!);
        assert.equal(refused.status, "unavailable", next.value); assert.equal(refused.reason, "retirement_required");
        assert.equal(refused.supervisor.events.filter((event: { event: string }) => event.event === "ready").length, 1);
        assert.equal(await closed, 78);
      }
      assert.deepEqual(storeSnapshot(), store);
      console.log(JSON.stringify({ freshInstallObservation: { scenario, refused: true, storeUnchanged: true } }));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await closed;
      if (scenario === "unsealed-worker") chmodSync(`${product}/server/fleet-owned-worker.ts`, 0o400);
      if (scenario === "wrong-owner-role") {
        const path = `${product}/server/native/fleet-store-owner/linux-arm64-gnu/manifest.json`;
        chmodSync(path, 0o600); writeFileSync(path, readFileSync("/fixture/server/native/fleet-store-owner/linux-arm64-gnu/manifest.json")); chmodSync(path, 0o400);
      }
    }
  });
});
