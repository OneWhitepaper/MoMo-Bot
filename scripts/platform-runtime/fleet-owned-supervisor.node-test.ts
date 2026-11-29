import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { fleetOwnerFixtureInput } from "./fleet-store-owner-input.ts";

const enabled = process.platform === "linux" && /^[0-9a-f-]{36}$/u.test(process.env.MOMO_FLEET_OWNED_SUPERVISOR_FIXTURE ?? "");
const product = "/opt/momo-fixture", base = "/var/lib/openmausbot", config = "/etc/openmausbot";
const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const store = () => [`${base}/.fleet/host.lock`, `${base}/.fleet/bootstrap.json`, `${config}/fleet.json`].map(path => {
  const stat = lstatSync(path, { bigint: true });
  return { path, hash: hash(path), dev: String(stat.dev), ino: String(stat.ino), mode: String(stat.mode), uid: String(stat.uid),
    gid: String(stat.gid), links: String(stat.nlink) };
});

test("owned product supervisor joins exact children before Fleet store handoff", { skip: enabled ? false : "requires owned disposable Linux fixture", timeout: 35_000 }, async t => {
  assert.equal(process.pid, 1); assert.equal(process.geteuid!(), 0); assert.equal(process.getegid!(), 0);
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => line.split(" "));
  const root = mounts.find(entry => entry[4] === "/")!;
  assert.equal(root[root.indexOf("-") + 1], "overlay"); assert.ok(root[5].split(",").includes("rw"));
  assert.ok(mounts.find(entry => entry[4] === "/fixture")![5].split(",").includes("ro"));
  for (const path of [base, config, product]) assert.equal(existsSync(path), false);
  cpSync("/fixture", product, { recursive: true }); chmodSync(product, 0o700);
  for (const scenario of ["production-refusal", "handoff", "startup-stop", "stubborn", "crash", "disconnect", "silent", "hold-pipes", "malformed"]) await t.test(scenario, async () => {
    for (const path of [base, config]) rmSync(path, { recursive: true, force: true });
    for (const path of ["/tmp/fleet-owned-worker-events.ndjson", "/tmp/fleet-owned-worker-scenario"]) rmSync(path, { force: true });
    mkdirSync(`${base}/.fleet/jobs`, { recursive: true, mode: 0o700 }); mkdirSync(config, { mode: 0o700 });
    const input = fleetOwnerFixtureInput(true);
    writeFileSync(`${base}/.fleet/host.lock`, "", { mode: 0o600 });
    writeFileSync(`${base}/.fleet/bootstrap.json`, input.bootstrap, { mode: 0o600 });
    writeFileSync(`${config}/fleet.json`, input.current, { mode: 0o600 });
    const before = store();
    const fixed = `${product}/server/fleet-owned-worker.ts`;
    chmodSync(fixed, 0o600);
    writeFileSync(fixed, readFileSync(scenario === "production-refusal" ? "/fixture/server/fleet-owned-worker.ts"
      : "/fixture/scripts/platform-runtime/fleet-owned-supervisor-worker.ts").toString().replaceAll('"../../server/', '"./'));
    chmodSync(fixed, 0o400);
    const child = spawn(process.execPath, [`${product}/scripts/platform-runtime/fleet-owned-supervisor-scenario.ts`, scenario], {
      env: { HOME: "/tmp", LANG: "C" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
    const code = await new Promise<number | null>((resolve, reject) => { child.once("close", resolve); child.once("error", reject); });
    assert.equal(code, 0, `${scenario}: ${stderr}\n${stdout}`);
    const observed = JSON.parse(stdout.trim());
    assert.equal(observed.scenario, scenario);
    assert.equal(observed.supervisor.phase, "stopped");
    assert.deepEqual(store(), before); assert.deepEqual(readdirSync(`${base}/.fleet/jobs`), []);
    process.stdout.write(JSON.stringify({ ownedSupervisorObservation: { ...observed, storeUnchanged: true,
      originalProductWorkerSha256: hash("/fixture/server/fleet-owned-worker.ts"),
      fixtureWorkerSourceSha256: hash("/fixture/scripts/platform-runtime/fleet-owned-supervisor-worker.ts"),
      effectiveWorkerEntrypointSha256: hash(fixed) } }) + "\n");
  });
});
