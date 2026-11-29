import { isDeepStrictEqual } from "node:util";
import { adoptFleetPendingProvisionSession } from "../fleet-pending-session.ts";
import { readFleetProvisionSourceContext, reconstructFleetProvisionSourceCommand } from "../fleet-source-context.ts";
import { loadFleetStoreOwnerNative } from "../fleet-store-owner-native.ts";
import { systemdBoot, systemdFail, systemdInstaller, systemdProcess, systemdRead } from "./authority.ts";
import { existingActiveAuthority } from "./existing-authority.ts";
import { parseFleetReopenRequest, validateFleetWorkerSelector } from "./reopen-records.ts";
import { retainFleetStoreOwner } from "../fleet-store-session.ts";
import { measureFleetExistingSnapshot } from "./existing-measurement.ts";

export function openFleetSystemdExistingWorkerSession() {
  if (arguments.length) systemdFail("arguments_not_supported");
  const { measure, close } = openExistingSession(undefined);
  return Object.freeze({ measure, close });
}

export function openFleetSystemdRecoveryWorkerSession() {
  if (arguments.length) systemdFail("arguments_not_supported");
  return openExistingSession("recovery-worker");
}

function openExistingSession(role: "recovery-worker" | undefined) {
  let held: ReturnType<typeof retainFleetStoreOwner> | undefined, closed = false;
  let pending: ReturnType<typeof adoptFleetPendingProvisionSession> | undefined;
  const close = () => { if (!closed) { closed = true; try { pending?.close(); } finally { held?.close(); } } };
  try {
    const authority = existingActiveAuthority();
    const path = "/etc/momo-fleet-bootstrap/reopen.json";
    const selector = systemdRead(path, "private", 512), request = parseFleetReopenRequest(selector);
    const purpose = request.purpose;
    if (role === undefined ? purpose !== undefined : purpose === undefined) systemdFail("selector_changed");
    validateFleetWorkerSelector(authority.active, request);
    held = retainFleetStoreOwner(loadFleetStoreOwnerNative().open());
    const owner = held.borrowed;
    const expected = authority.rebind.measurement;
    const bytes = Buffer.from(JSON.stringify(authority.active) + "\n"), binding = Buffer.from(JSON.stringify(authority.rebind) + "\n");
    const check = () => {
      if (closed || !selector.equals(systemdRead(path, "private", 512)) || !process.connected || process.ppid !== authority.active.pid) systemdFail("session_closed");
      const parent = systemdProcess(process.ppid), monitor = systemdProcess(authority.active.helperPid);
      if (parent.start !== authority.active.start || parent.parentPid !== 1 || monitor.start !== authority.active.helperStart || monitor.parentPid !== parent.pid
        || monitor.executable !== systemdInstaller || authority.active.boot !== systemdBoot()
        || !systemdRead("/etc/openmausbot/fleet-parent.json", false).equals(bytes)
        || !systemdRead("/var/lib/.momo-fleet-parent-rebind.json", false).equals(binding)) systemdFail("session_closed");
    };
    const measure = () => {
      if (closed) systemdFail("session_closed");
      try {
        check();
        const { hostId, generation, registrySha256, bootstrapSha256 } = authority.install;
        const actual = measureFleetExistingSnapshot(owner.snapshot(), { hostId, generation, registrySha256, bootstrapSha256 });
        if (!isDeepStrictEqual(actual, expected)) systemdFail("store_changed");
        return actual;
      } catch (error) { owner.close(); throw error; }
    };
    measure(); owner.synchronize(); measure();
    if (!isDeepStrictEqual(existingActiveAuthority(), authority)) systemdFail();
    return Object.freeze({ measure, close, check, purpose,
      async adoptPending(authorizeReplace: () => void) {
        if (purpose === undefined || typeof authorizeReplace !== "function") systemdFail("recovery_required");
        const measurement = measure();
        if (pending || !measurement.sourceOperationId) systemdFail("pending_required");
        const source = await readFleetProvisionSourceContext(measurement.sourceOperationId!);
        measure();
        const { hostId, generation, registrySha256, bootstrapSha256 } = authority.install;
        const { claimId, inputDigest, registration, credentialRevision } = source;
        pending = adoptFleetPendingProvisionSession(owner, { hostId, generation, registrySha256, bootstrapSha256 }, { claimId, inputDigest, registration, credentialRevision }, authorizeReplace);
        if (!isDeepStrictEqual(pending.read(source.operationId)?.record.command, reconstructFleetProvisionSourceCommand(source))) systemdFail("source_conflict");
        return { source, pending };
      },
    });
  } catch { close(); return systemdFail("retirement_required"); }
}
