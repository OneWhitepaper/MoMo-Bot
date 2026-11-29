import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { createFleetEmptyBootstrap } from "../../server/fleet-empty-bootstrap.ts";
import { parseFleetPublication } from "../../server/fleet-publication.ts";
import { adoptFleetStoreSession } from "../../server/fleet-store-session.ts";

const enabled = process.platform === "linux" && /^[0-9a-f-]{36}$/u.test(process.env.MOMO_FLEET_OWNER_FIXTURE ?? "");
const base = "/var/lib/openmausbot", store = `${base}/.fleet`, config = "/etc/openmausbot", product = "/opt/momo-fixture";
const current = `${config}/fleet.json`, bootstrap = `${store}/bootstrap.json`;
const files = () => [current, bootstrap, `${store}/host.lock`, ...readdirSync(`${store}/jobs`).map(name => `${store}/jobs/${name}`)];
const identities = () => files().map(path => {
  const stat = lstatSync(path, { bigint: true });
  return { path, inode: String(stat.ino), mode: String(stat.mode), uid: String(stat.uid), gid: String(stat.gid), links: String(stat.nlink), bytes: readFileSync(path).toString("base64") };
});
function install() {
  rmSync(base, { recursive: true, force: true }); rmSync(config, { recursive: true, force: true });
  mkdirSync(`${store}/jobs`, { recursive: true, mode: 0o700 }); mkdirSync(config, { mode: 0o700 });
  const empty = createFleetEmptyBootstrap({ domain: "example.test", nextPort: 8800, nextUid: 50000 });
  for (const [path, bytes] of [[current, empty.registry], [bootstrap, empty.committed], [`${store}/host.lock`, ""]]) writeFileSync(path!, bytes!, { flag: "wx", mode: 0o600 });
  const registry = JSON.parse(empty.registry);
  return { version: 1, kind: "remote", action: "provision", operationId: "55555555-5555-4555-8555-555555555555", hostId: registry.hostId,
    generation: registry.generation, expectedRevision: 1, workspaceIds: ["11111111-1111-4111-8111-111111111111"], workspaceSlug: "alpha", createdAt: "2026-11-23T01:02:03.004Z",
    seedRef: "seed_123", seedSha256: "c".repeat(64), release: { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "momo_123", architecture: "arm64",
      url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3/momobot-1.2.3-linux-arm64.tar.gz", sha256: "b".repeat(64), bytes: 1000, dataSchema: 1, readableSchemas: [1] } };
}

test("held native Fleet owner durably reserves the first provision on an isolated Linux overlay", {
  skip: enabled ? false : "requires the owned provision reservation Linux fixture", timeout: 35_000,
}, async t => {
  assert.equal(process.pid, 1); assert.equal(process.geteuid!(), 0); assert.equal(process.env.HOME, "/tmp");
  const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => line.split(" "));
  const root = mounts.find(row => row[4] === "/")!;
  assert.equal(root[root.indexOf("-") + 1], "overlay"); assert.ok(root[5]!.split(",").includes("rw"));
  assert.ok(mounts.find(row => row[4] === "/fixture")![5]!.split(",").includes("ro"));
  for (const path of [base, config, product]) assert.equal(existsSync(path), false);
  cpSync("/fixture", product, { recursive: true }); chmodSync(product, 0o700);
  const { loadFleetStoreOwnerNative } = await import(`${product}/server/fleet-store-owner-native.ts`);
  const native = loadFleetStoreOwnerNative(), checks: string[] = [];
  await t.test("empty registry claim holds one real lock and publishes private durable reservation bytes", async () => {
    const command = install(), session = adoptFleetStoreSession(native.open());
    assert.deepEqual(session.identity(), { hostId: command.hostId, generation: command.generation, domain: "example.test" });
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      const { loadFleetStoreOwnerNative } = await import('/opt/momo-fixture/server/fleet-store-owner-native.ts');
      try { loadFleetStoreOwnerNative().open().close(); process.send({status:'unexpected'}); }
      catch(error) { process.send({status:'refused',code:error.code}); }
      process.disconnect();
    `], { env: { HOME: "/tmp", LANG: "C" }, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    const joined = once(child, "close"), [message] = await once(child, "message");
    assert.deepEqual(message, { status: "refused", code: "host_busy" }); assert.deepEqual(await joined, [0, null]);
    const claimed = session.claim(command), reservation = session.reservationFor(command.operationId);
    assert.equal(claimed.publication.phase, "claimed"); assert.equal(reservation.reservation.uid, 50000); assert.equal(reservation.reservation.port, 8800);
    const registry = JSON.parse(readFileSync(current, "utf8"));
    assert.equal(registry.revision, 2); assert.equal(registry.workspaces.alpha.status, "provisioning");
    assert.equal(registry.workspaces.alpha.accountCreated, false); assert.equal(registry.workspaces.alpha.currentRelease, null);
    assert.equal(registry.recoveryRequiredJobId, command.operationId); assert.equal(registry.workspaces.alpha.activeJobId, command.operationId);
    assert.equal(existsSync(`${base}/alpha`), false); assert.equal(readFileSync("/etc/passwd", "utf8").includes("omb-alpha:"), false);
    const saved = identities();
    assert.deepEqual(session.claim(command), claimed); assert.deepEqual(identities(), saved);
    assert.throws(() => session.claim({ ...command, seedSha256: "d".repeat(64) }), { code: "operation_conflict" });
    assert.deepEqual(identities(), saved);
    for (const path of files()) { const stat = lstatSync(path); assert.equal(stat.mode & 0o7777, 0o600); assert.equal(stat.uid, 0); assert.equal(stat.gid, 0); assert.equal(stat.nlink, 1); }
    session.close();
    assert.throws(() => adoptFleetStoreSession(native.open()), { code: "recovery_required" }); assert.deepEqual(identities(), saved);
    checks.push("real native owner lock, durable provisioning reservation, exact retry and changed-seed refusal; ordinary reopen fenced without OS creation");
  });
  for (const boundary of ["prepared", "registry", "claimed"] as const) await t.test(`uncertain publication after durable ${boundary} retains evidence and closes admission`, () => {
    const command = install(), held = native.open();
    const session = adoptFleetStoreSession({ snapshot: () => held.snapshot(), synchronize: () => held.synchronize(), close: () => held.close(),
      replaceRegistry(expected, next) { held.replaceRegistry(expected, next); if (boundary === "registry") throw new Error("fixture response loss"); },
      replaceJob(id, expected, next) { held.replaceJob(id, expected, next); if (JSON.parse(next.toString()).publication.phase === boundary) throw new Error("fixture response loss"); } });
    assert.throws(() => session.claim(command), { code: "write_uncertain" });
    assert.throws(() => session.reservationFor(command.operationId), { code: "session_closed" });
    const saved = identities(), registry = JSON.parse(readFileSync(current, "utf8"));
    assert.equal(registry.revision, boundary === "prepared" ? 1 : 2);
    assert.equal(parseFleetPublication(readFileSync(`${store}/jobs/${command.operationId}.json`)).publication.phase, boundary === "claimed" ? "claimed" : "prepared");
    assert.throws(() => adoptFleetStoreSession(native.open()), { code: "recovery_required" }); assert.deepEqual(identities(), saved);
    assert.equal(existsSync(`${base}/alpha`), false);
    checks.push(`durable ${boundary} response loss remains unresolved and refuses ordinary reopen`);
  });
  process.stdout.write(JSON.stringify({ scenario: "product-owner", runtime: process.version, filesystem: "disposable-container-overlay", checks,
    productionSupplierEnabled: false, operatingSystemLifecycleMeasured: false }) + "\n");
});
