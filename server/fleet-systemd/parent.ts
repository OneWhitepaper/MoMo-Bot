import { openFleetSystemdInstallation } from "./installation.ts";
import { fleetOwnedSupervisor } from "./fleet-owned-supervisor.ts";
import { openFleetSystemdExistingInstallation } from "./existing-installation.ts";
import { readFleetReopenRequest } from "./reopen-records.ts";

let stopping = false, changing = false;
let installation: Awaited<ReturnType<typeof openFleetSystemdInstallation | typeof openFleetSystemdExistingInstallation>> | undefined;
let pendingStop: Promise<void> | undefined;
let initialized!: () => void;
const initialization = new Promise<void>(resolve => { initialized = resolve; });
const report = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const stop = () => pendingStop ??= (async () => {
  stopping = true;
  await initialization;
  const result = await fleetOwnedSupervisor.shutdown();
  if (result.status !== "stopped") process.exitCode = 78;
  try { await installation?.close(); } catch { process.exitCode = 78; }
  report({ ...result, supervisor: fleetOwnedSupervisor.inspect(), installation: installation?.inspect() });
})();
const start = async () => {
  const result = await fleetOwnedSupervisor.start();
  report({ ...result, supervisor: fleetOwnedSupervisor.inspect(), installation: installation?.inspect() });
  if (result.status !== "ready") { process.exitCode = 78; await stop(); }
};
process.on("SIGTERM", () => { void stop(); });
process.on("SIGINT", () => { void stop(); });
process.on("SIGUSR1", () => {
  if (stopping || changing || !installation) return;
  changing = true;
  void fleetOwnedSupervisor.shutdown().then(async result => {
    if (result.status !== "stopped") { process.exitCode = 78; report(result); await stop(); return; }
    if (!stopping) await start();
  }).finally(() => { changing = false; });
});
try {
  installation = await (await readFleetReopenRequest() ? openFleetSystemdExistingInstallation() : openFleetSystemdInstallation());
  initialized();
  void installation.sealed.then(async () => { if (!stopping) { process.exitCode = 78; await stop(); } });
  if (stopping) await stop(); else await start();
} catch (error) {
  initialized();
  report({ status: "unavailable", reason: error instanceof Error ? error.message : "installation_uncertain" });
  process.exitCode = 78;
  await stop();
}
