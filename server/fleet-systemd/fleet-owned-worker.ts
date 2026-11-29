import { openFleetRecoveryExecutor } from "../fleet-recovery-executor.ts";
import { openFleetProvisionExecutor } from "../fleet-provision-executor.ts";
import { fleetOwnedWorkerShutdown } from "./fleet-owned-worker-protocol.ts";
import { openFleetSystemdExistingWorkerSession } from "./existing-worker-session.ts";
import { readFleetReopenRequest } from "./reopen-records.ts";

if (process.argv.length !== 2 || !process.send || !process.connected) process.exit(78);
let executor: ReturnType<typeof openFleetProvisionExecutor> | undefined;
let existing: ReturnType<typeof openFleetSystemdExistingWorkerSession> | undefined;
let recovery: ReturnType<typeof openFleetRecoveryExecutor> | undefined;
let ended = false;
const finish = async (success: boolean) => {
  if (ended) return;
  ended = true;
  try { existing?.close(); await recovery?.close(); await executor?.close(); } catch { success = false; }
  process.exitCode = success ? 0 : 78;
  if (!process.connected) return;
  process.send!(success ? { type: "drained" } : { type: "refused", reason: "retirement_required" }, error => {
    if (error) process.exitCode = 78;
    if (process.connected) process.disconnect!();
  });
};
process.on("message", message => { void finish(fleetOwnedWorkerShutdown(message)); });
process.once("disconnect", () => { if (!ended) void finish(false); });
process.once("SIGTERM", () => { void finish(false); });
try {
  const reopen = await readFleetReopenRequest();
  if (reopen?.purpose === "recover" || reopen?.purpose === "diagnostic") {
    recovery = openFleetRecoveryExecutor();
    const measurement = recovery.measure();
    process.send!({ type: "ready" }, error => {
      if (error) { void finish(false); return; }
      if (ended) return;
      process.stdout.write(JSON.stringify({ type: "existing-measurement", activationAllowed: false, measurement }) + "\n");
      void recovery!.recoverRequested().then(result => {
        if (!ended) process.stdout.write(JSON.stringify({ type: reopen.purpose === "diagnostic" ? "contained-diagnostic" : "cold-recovery", ...result }) + "\n");
      }).catch(() => { if (!ended) void finish(false); });
    });
  } else if (reopen) {
    existing = openFleetSystemdExistingWorkerSession();
    const measurement = existing.measure();
    process.send!({ type: "ready" }, error => {
      if (error) { void finish(false); return; }
      if (!ended) process.stdout.write(JSON.stringify({ type: "existing-measurement", activationAllowed: false, measurement }) + "\n");
    });
  } else {
    executor = openFleetProvisionExecutor();
    process.send!({ type: "ready" }, error => {
      if (error) { void finish(false); return; }
      if (ended) return;
      void executor!.prepareRequested().then(result => {
        if (!ended && result.status === "prepared") process.stdout.write(JSON.stringify({ type: "preparation", ...result }) + "\n");
      }).catch(() => { if (!ended) void finish(false); });
    });
  }
} catch { void finish(false); }
