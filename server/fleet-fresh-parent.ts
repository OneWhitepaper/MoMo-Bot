import { freshParentProcess, freshPins } from "./fleet-fresh-authority.ts";
import { installFleetFreshHost } from "./fleet-fresh-install.ts";
import { fleetOwnedSupervisor } from "./fleet-owned-supervisor.ts";

let stopping = false, changing = false, installed = false;
const report = (result: unknown) => process.stdout.write(JSON.stringify(result) + "\n");
const stop = async () => {
  stopping = true;
  if (!installed) { process.stdin.destroy(); return; }
  const result = await fleetOwnedSupervisor.shutdown();
  if (result.status !== "stopped") process.exitCode = 78;
  report({ ...result, supervisor: fleetOwnedSupervisor.inspect() });
};
const start = async () => {
  const result = await fleetOwnedSupervisor.start();
  report({ ...result, supervisor: fleetOwnedSupervisor.inspect() });
  if (result.status !== "ready") { process.exitCode = 78; await stop(); }
};
process.on("SIGTERM", () => { void stop(); });
process.on("SIGINT", () => { void stop(); });
process.on("SIGUSR1", () => {
  if (stopping || changing || !installed) return;
  changing = true;
  void fleetOwnedSupervisor.shutdown().then(async result => {
    if (result.status !== "stopped") { process.exitCode = 78; report(result); return; }
    if (!stopping) await start();
  }).finally(() => { changing = false; });
});
try {
  freshPins(); freshParentProcess();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) { const bytes = Buffer.from(chunk); size += bytes.length; if (size > 4096) throw new Error("arguments_not_supported"); chunks.push(bytes); }
  await installFleetFreshHost(JSON.parse(Buffer.concat(chunks).toString()));
  installed = true;
  if (stopping) await stop(); else await start();
} catch (error) {
  report({ status: "unavailable", reason: error instanceof Error ? error.message : "installation_uncertain" });
  process.exitCode = 78;
  if (installed) await stop();
}
