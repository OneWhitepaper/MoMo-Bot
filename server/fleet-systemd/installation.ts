import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Writable } from "node:stream";
import { createFleetEmptyBootstrap } from "../fleet-empty-bootstrap.ts";
import { parseFleetRegistryV2 } from "../fleet-registry.ts";
import { systemdAncestry, systemdBoot, systemdFail, systemdHash, systemdInstaller, systemdObservation,
  systemdParentProcess, systemdPins, systemdProcess, systemdRead, systemdRecord } from "./authority.ts";

function pristine() {
  for (const path of ["/etc/openmausbot", "/var/lib/openmausbot", "/run/openmausbot", "/var/lib/.momo-fleet-install.lock", "/var/lib/.momo-fleet-install.json"]) {
    try { lstatSync(path); systemdFail(`retirement_required:namespace:${path}`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  for (const entry of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/u.test(entry) || Number(entry) === process.pid) continue;
    try {
      const command = readFileSync(`/proc/${entry}/cmdline`).toString().split("\0");
      if (command.some(argument => /(?:^|\/)(?:openmausbot|momobot|momo-fleet[a-z0-9-]*|fleet-(?:agent|cli|owned-worker|fresh-parent))(?:\.[cm]?[jt]s)?$/iu.test(argument)
        || /^\/[^\0]*openmausbot\/[^\0]*\.[cm]?[jt]s$/iu.test(argument))) systemdFail(`retirement_required:process:${entry}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existsSync(`/proc/${entry}`)) systemdFail(`retirement_required:process-read:${entry}:${(error as NodeJS.ErrnoException).code}`);
    }
  }
}

export async function openFleetSystemdInstallation() {
  if (arguments.length !== 0) systemdFail("arguments_not_supported");
  const pins = systemdPins(), parent = systemdParentProcess();
  pristine();
  const manager = systemdObservation("parent");
  if (manager.mainPid !== parent.pid) systemdFail();
  const selected = JSON.parse(systemdRead("/etc/momo-fleet-bootstrap/request.json").toString());
  if (Object.keys(selected).sort().join(":") !== "domain:nextPort:nextUid") systemdFail("arguments_not_supported");
  const vectors = createFleetEmptyBootstrap(selected), registry = parseFleetRegistryV2(vectors.registry), installationId = randomUUID();
  const manifest = { format: "momo.fleet.systemd-install", version: 1, installationId, pins, hostId: registry.hostId,
    generation: registry.generation, registrySha256: systemdHash(vectors.registry), bootstrapSha256: systemdHash(vectors.committed) };
  const helper = spawn(systemdInstaller, [], { env: { LANG: "C" }, stdio: ["pipe", "pipe", "pipe", "pipe"] });
  let stopping = false, joined = false, failed = false, output = "", errorText = "";
  let exitCode: number | null = null, exitSignal: NodeJS.Signals | null = null;
  let seal!: () => void;
  const sealed = new Promise<void>(resolve => { seal = resolve; });
  const closed = new Promise<number | null>(resolve => helper.once("close", (code, signal) => { exitCode = code; exitSignal = signal; joined = true; if (!stopping) { failed = true; seal(); } resolve(code); }));
  helper.once("error", () => { failed = true; seal(); });
  helper.stdin!.on("error", () => { failed = true; seal(); });
  helper.stderr!.on("data", bytes => { errorText = (errorText + String(bytes)).slice(0, 4096); });
  const close = async () => {
    stopping = true;
    if (!joined) {
      try { (helper.stdio[3] as Writable).end("Q"); } catch { failed = true; }
    }
    const timeout = setTimeout(() => { failed = true; helper.kill("SIGKILL"); }, 2000);
    const code = await closed;
    clearTimeout(timeout);
    if (failed || code !== 0 || errorText) systemdFail("installation_uncertain");
  };
  try {
    const helperPid = helper.pid ?? systemdFail();
    const monitor = systemdProcess(helperPid);
    const admission = { format: "momo.fleet.systemd-parent", version: 1, installationId, boot: systemdBoot(), pid: parent.pid,
      start: parent.start, pinsSha256: systemdHash(JSON.stringify(pins)), manager, helperPid: monitor.pid, helperStart: monitor.start };
    const chunks = [vectors.prepared, vectors.registry, vectors.committed, JSON.stringify(manifest) + "\n", JSON.stringify(admission) + "\n"]
      .map(value => Buffer.from(value));
    const header = Buffer.alloc(20); chunks.forEach((bytes, at) => header.writeUInt32BE(bytes.length, at * 4));
    const ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("installation_uncertain")), 5000);
      helper.once("close", () => { clearTimeout(timeout); reject(new Error(errorText.trim() || "installation_uncertain")); });
      helper.stdout!.on("data", bytes => {
        output += String(bytes);
        if (output.length > 4096) { clearTimeout(timeout); reject(new Error("installation_uncertain")); return; }
        if (!output.endsWith("\n")) return;
        clearTimeout(timeout);
        try {
          const result = JSON.parse(output);
          if (Object.keys(result).length !== 2 || result.type !== "installed" || !isDeepStrictEqual(result.manager, manager)) systemdFail();
          resolve();
        } catch { reject(new Error("installation_uncertain")); }
      });
    });
    helper.stdin!.end(Buffer.concat([header, ...chunks]));
    await ready;
    const installed = systemdRecord("/etc/openmausbot/fleet-install.json");
    const { ancestry, ...actual } = installed;
    if (failed || !isDeepStrictEqual(actual, manifest) || !isDeepStrictEqual(ancestry, systemdAncestry())
      || !isDeepStrictEqual(systemdRecord("/etc/openmausbot/fleet-parent.json"), admission)
      || !systemdRead("/etc/openmausbot/fleet.json", false).equals(chunks[1])
      || !systemdRead("/var/lib/openmausbot/.fleet/bootstrap.json", false).equals(chunks[2])
      || !isDeepStrictEqual(systemdRecord("/var/lib/.momo-fleet-install.json"), { phase: "committed", installation: installed })
      || !isDeepStrictEqual(systemdPins(), pins) || systemdProcess(helperPid).start !== monitor.start) systemdFail("installation_uncertain");
    return Object.freeze({ sealed, close, inspect: () => Object.freeze({ manager: Object.freeze({ ...manager }), helperPid: monitor.pid, sealed: failed, joined, exitCode, exitSignal, reason: errorText.trim() || null }) });
  } catch (error) {
    failed = true;
    helper.kill("SIGKILL");
    await closed;
    throw error;
  }
}
