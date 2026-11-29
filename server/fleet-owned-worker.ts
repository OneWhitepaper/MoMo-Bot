import { openFleetFreshWorkerSession } from "./fleet-fresh-worker-session.ts";
import { fleetOwnedWorkerShutdown } from "./fleet-owned-worker-protocol.ts";

if (process.argv.length !== 2 || !process.send || !process.connected) process.exit(78);
let session: ReturnType<typeof openFleetFreshWorkerSession> | undefined;
let ended = false;
const finish = (success: boolean) => {
  if (ended) return;
  ended = true;
  try { session?.close(); } catch { success = false; }
  process.exitCode = success ? 0 : 78;
  if (!process.connected) return;
  process.send!(success ? { type: "drained" } : { type: "refused", reason: "retirement_required" }, error => {
    if (error) process.exitCode = 78;
    if (process.connected) process.disconnect!();
  });
};
process.on("message", message => finish(fleetOwnedWorkerShutdown(message)));
process.once("disconnect", () => { if (!ended) finish(false); });
process.once("SIGTERM", () => finish(false));
try {
  session = openFleetFreshWorkerSession();
  process.send!({ type: "ready" }, error => { if (error) finish(false); });
} catch { finish(false); }
