import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { test } from "node:test";
import { fleetOwnerFixtureInput } from "./fleet-store-owner-input.ts";
import { createPreparedFleetPublication, parseFleetPublication, serializeFleetPublication } from "../../server/fleet-publication.ts";
import { adoptFleetStoreSession } from "../../server/fleet-store-session.ts";

const enabled = process.platform === "linux" && /^[0-9a-f-]{36}$/u.test(process.env.MOMO_FLEET_OWNER_FIXTURE ?? "");
const base = "/var/lib/openmausbot", privateStore = `${base}/.fleet`, config = "/etc/openmausbot";
const current = `${config}/fleet.json`, bootstrap = `${privateStore}/bootstrap.json`;
const product = "/opt/momo-fixture";
const files = () => [current, bootstrap, `${privateStore}/host.lock`, ...readdirSync(`${privateStore}/jobs`).map(name => `${privateStore}/jobs/${name}`)];
const identities = () => files().map(path => {
  const stat = lstatSync(path, { bigint: true });
  return { path, dev: String(stat.dev), ino: String(stat.ino), mode: String(stat.mode), uid: String(stat.uid), gid: String(stat.gid),
    links: String(stat.nlink), bytes: readFileSync(path).toString("base64") };
});

function guard() {
  assert.equal(process.pid, 1);
  assert.equal(process.geteuid!(), 0);
  assert.equal(process.getegid!(), 0);
  assert.equal(process.env.HOME, "/tmp");
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => line.split(" "));
  const root = mounts.find(entry => entry[4] === "/")!;
  assert.ok(root[5].split(",").includes("rw"));
  assert.equal(root[root.indexOf("-") + 1], "overlay");
  assert.ok(mounts.find(entry => entry[4] === "/fixture")![5].split(",").includes("ro"));
  for (const path of [base, config, product]) assert.equal(existsSync(path), false, `Unexpected owned fixture path ${path}`);
  cpSync("/fixture", product, { recursive: true });
  chmodSync(product, 0o700);
}

function install(empty = false) {
  for (const path of [base, config]) rmSync(path, { recursive: true, force: true });
  mkdirSync(`${privateStore}/jobs`, { recursive: true, mode: 0o700 });
  mkdirSync(config, { mode: 0o700 });
  const input = fleetOwnerFixtureInput(empty);
  for (const [path, value] of [[current, input.current], [bootstrap, input.bootstrap], [`${privateStore}/host.lock`, Buffer.alloc(0)]] as const) {
    writeFileSync(path, value, { mode: 0o600, flag: "wx" });
  }
  return input;
}

function checkpointRetention(session: ReturnType<typeof adoptFleetStoreSession>, command: { operationId: string; workspaceIds: string[] }) {
  const phases = ["revoke_access", "stop_service", "disable_service", "confirm_stopped", "remove_site", "remove_environment", "confirm_retention"];
  for (const [index, phase] of phases.entries()) {
    for (const [step, outcome] of ["started", "confirmed"].entries()) session.checkpoint(command.operationId,
      { sequence: index * 2 + step + 1, phase, outcome, workspaceId: command.workspaceIds[0], at: "2026-11-23T00:00:00.000Z" });
  }
}

test("descriptor-bound product Fleet owner on a disposable writable Linux filesystem", {
  skip: enabled ? false : "requires the owned Fleet product owner Linux fixture", timeout: 35_000,
}, async t => {
  guard();
  const { loadFleetStoreOwnerNative } = await import(`${product}/server/fleet-store-owner-native.ts`);
  const native = loadFleetStoreOwnerNative();
  const checks: string[] = [];
  await t.test("missing layout refuses first write and creates no store", () => {
    assert.throws(() => native.open(), { code: "layout_unavailable" });
    for (const path of [base, config]) assert.equal(existsSync(path), false);
    checks.push("missing layout refused without creation");
  });
  await t.test("the live session holds the same lock until close and committed empty data reopens unchanged", async () => {
    install(true);
    const before = identities();
    const session = adoptFleetStoreSession(native.open());
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      const { loadFleetStoreOwnerNative } = await import('/opt/momo-fixture/server/fleet-store-owner-native.ts');
      try { const held = loadFleetStoreOwnerNative().open(); held.close(); process.send({ status: 'unexpected-open' }); }
      catch (error) { process.send({ status: 'refused', code: error.code }); }
      process.disconnect();
    `], { env: { HOME: "/tmp", LANG: "C" }, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const joined = once(child, "close");
    const [message] = await once(child, "message");
    assert.deepEqual(message, { status: "refused", code: "host_busy" });
    assert.deepEqual(await joined, [0, null]);
    session.close();
    const next = adoptFleetStoreSession(native.open());
    assert.deepEqual(identities(), before);
    next.close();
    checks.push("native session lifetime and real competing child lock refusal; committed empty reopen preserves bytes and inode");
  });
  await t.test("two fully checkpointed retentions publish complete graphs and preserve immutable tenant reservations", () => {
    const input = install();
    const before = JSON.parse(input.current.toString());
    const lock = lstatSync(`${privateStore}/host.lock`, { bigint: true }).ino;
    const first = { ...input.command!, action: "retain" };
    const session = adoptFleetStoreSession(native.open());
    session.claim(first); checkpointRetention(session, first);
    const completed = session.finishRetention(first.operationId);
    assert.equal(completed.publication.phase, "committed");
    const firstRegistry = JSON.parse(readFileSync(current, "utf8"));
    assert.equal(firstRegistry.revision, 3);
    assert.equal(firstRegistry.workspaces.alpha.status, "retained");
    assert.deepEqual(firstRegistry.workspaces.alpha.reservation, before.workspaces.alpha.reservation);
    assert.deepEqual(firstRegistry.workspaces.beta, before.workspaces.beta);
    const second = { ...first, operationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", expectedRevision: 3,
      workspaceIds: [before.workspaces.beta.reservation.workspaceId] };
    session.claim(second); checkpointRetention(session, second); session.finishRetention(second.operationId);
    session.close();
    const after = JSON.parse(readFileSync(current, "utf8"));
    assert.equal(after.revision, 5);
    assert.equal(after.recoveryRequiredJobId, null);
    for (const slug of ["alpha", "beta"]) {
      assert.equal(after.workspaces[slug].status, "retained");
      assert.equal(after.workspaces[slug].activeJobId, null);
      assert.deepEqual(after.workspaces[slug].reservation, before.workspaces[slug].reservation);
    }
    const reopened = adoptFleetStoreSession(native.open());
    for (const id of [first.operationId, second.operationId]) assert.equal(reopened.read(id)?.record.status, "succeeded");
    reopened.close();
    assert.equal(lstatSync(`${privateStore}/host.lock`, { bigint: true }).ino, lock);
    assert.deepEqual(readdirSync(privateStore).sort(), ["bootstrap.json", "host.lock", "jobs"]);
    assert.deepEqual(readdirSync(config), ["fleet.json"]);
    assert.equal(readdirSync(`${privateStore}/jobs`).length, 2);
    for (const path of files()) {
      const metadata = lstatSync(path);
      assert.equal(metadata.mode & 0o7777, 0o600); assert.equal(metadata.nlink, 1); assert.equal(metadata.uid, 0); assert.equal(metadata.gid, 0);
    }
    checks.push("prepared/claim/checkpoints/finalizing/final/committed cycles for two tenants; graph reopen and reserved identities preserved");
  });
  await t.test("stale comparisons poison the owner without writing a replacement", () => {
    install(true);
    const held = native.open(), before = identities();
    held.synchronize();
    assert.throws(() => held.replaceRegistry(Buffer.from("wrong"), Buffer.from("replacement")), { code: "compare_conflict" });
    assert.throws(() => held.snapshot(), { code: "session_closed" });
    held.close();
    assert.deepEqual(identities(), before);
    checks.push("stale compare refuses before publication and closes mutation admission");
  });
  await t.test("unresolved prepared publication survives close and blocks normal reentry", () => {
    const input = install(), command = input.command!;
    const prepared = createPreparedFleetPublication(input.current.toString(), command);
    const raw = Buffer.from(serializeFleetPublication(prepared.envelope));
    const held = native.open(); held.synchronize(); held.replaceJob(command.operationId, null, raw); held.close();
    const before = identities();
    assert.throws(() => adoptFleetStoreSession(native.open()), { code: "recovery_required" });
    assert.deepEqual(identities(), before);
    assert.equal(parseFleetPublication(readFileSync(`${privateStore}/jobs/${command.operationId}.json`)).publication.phase, "prepared");
    checks.push("prepared publication is retained and refused by ordinary session reentry");
  });
  await t.test("fixed path and file-type drift are rejected", () => {
    install(true);
    const held = native.open(); held.synchronize();
    renameSync(privateStore, `${base}/.retired-fixture-store`);
    mkdirSync(`${privateStore}/jobs`, { recursive: true, mode: 0o700 });
    assert.throws(() => held.snapshot(), { code: "store_changed" });
    held.close();
    rmSync(`${base}/.retired-fixture-store`, { recursive: true });
    install(true);
    renameSync(current, `${config}/saved-registry`);
    symlinkSync("saved-registry", current);
    assert.throws(() => native.open(), { code: "unsafe_file" });
    checks.push("ancestor replacement and symlink selected file refuse");
  });
  process.stdout.write(JSON.stringify({ scenario: "product-owner", runtime: process.version, filesystem: "disposable-container-overlay",
    checks, productionSupplierEnabled: false, operatingSystemLifecycleMeasured: false }) + "\n");
});
