import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadFleetStoreOwnerNative } from "../../server/fleet-store-owner-native.ts";
import { adoptFleetStoreSession } from "../../server/fleet-store-session.ts";
import { fleetOwnedWorkerShutdown } from "../../server/fleet-owned-worker-protocol.ts";

assert.equal(process.platform, "linux"); assert.equal(process.geteuid!(), 0); assert.equal(process.getegid!(), 0);
assert.equal(fileURLToPath(import.meta.url), "/opt/momo-fixture/server/fleet-owned-worker.ts");
const mounts = readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map(line => line.split(" "));
const root = mounts.find(entry => entry[4] === "/")!;
assert.equal(root[root.indexOf("-") + 1], "overlay"); assert.ok(root[5].split(",").includes("rw"));
assert.ok(mounts.find(entry => entry[4] === "/fixture")![5].split(",").includes("ro"));
const scenario = readFileSync("/tmp/fleet-owned-worker-scenario", "utf8");
const trace = (event: string, extra = {}) => appendFileSync("/tmp/fleet-owned-worker-events.ndjson", JSON.stringify({ event, pid: process.pid,
  at: process.hrtime.bigint().toString(), ...extra }) + "\n", { mode: 0o600 });
const native = loadFleetStoreOwnerNative().open();
const image = native.snapshot() as { current: Uint8Array };
const session = adoptFleetStoreSession(native);
trace("opened", { registrySha256: createHash("sha256").update(image.current).digest("hex"),
  absentOperation: session.read("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa") });
let released = false;
const release = () => { if (!released) { released = true; session.close(); trace("lock-released"); } };
process.once("exit", () => { release(); trace("worker-exiting"); });
process.on("SIGTERM", () => { if (scenario !== "stubborn") { release(); process.exit(0); } });
process.on("disconnect", () => { if (scenario !== "disconnect") { release(); process.exit(0); } });
process.on("message", value => {
  if (!fleetOwnedWorkerShutdown(value)) process.exit(78);
  release();
  process.send!({ type: "drained" });
  process.send!({ type: "drained" });
  if (scenario === "hold-pipes") {
    spawn(process.execPath, ["-e", "setTimeout(()=>{},3500)"], { stdio: ["ignore", process.stdout, process.stderr] });
    process.exit(0);
  }
});
setInterval(() => {}, 1000);
if (scenario !== "silent") process.send!({ type: "ready" }, () => {
  if (scenario === "crash") setTimeout(() => { trace("crashing"); process.kill(process.pid, "SIGKILL"); }, 100);
  if (scenario === "disconnect") setTimeout(() => process.disconnect!(), 100);
  if (scenario === "malformed") setTimeout(() => process.send!({ type: "ready", path: "/not-an-admission" }), 100);
});
