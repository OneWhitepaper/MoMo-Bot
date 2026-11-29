import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { isDeepStrictEqual, types } from "node:util";
import { createFleetEmptyBootstrap } from "./fleet-empty-bootstrap.ts";
import { parseFleetBootstrap } from "./fleet-bootstrap.ts";
import { parseFleetRegistryV2 } from "./fleet-registry.ts";
import { fleetFreshInstaller, freshFail, freshHash, freshParentProcess, freshPins, freshRead } from "./fleet-fresh-authority.ts";

function selection(input: unknown) {
  if (!input || typeof input !== "object" || types.isProxy(input) || Object.getPrototypeOf(input) !== Object.prototype
    || Reflect.ownKeys(input).length !== 3) freshFail("arguments_not_supported");
  const selected: Record<string, unknown> = {};
  for (const name of ["domain", "nextPort", "nextUid"]) {
    const property = Object.getOwnPropertyDescriptor(input, name);
    if (!property?.enumerable || !("value" in property)) freshFail("arguments_not_supported");
    selected[name] = property!.value;
  }
  return selected;
}

function legacyAbsent() {
  for (const path of ["/etc/openmausbot", "/var/lib/openmausbot", "/var/lib/.momo-fleet-install.lock", "/var/lib/.momo-fleet-install.json",
    "/run/openmausbot", "/run/systemd", "/run/dbus/system_bus_socket"]) {
    try { lstatSync(path); freshFail("retirement_required"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  for (const entry of readdirSync("/proc")) {
    if (!/^[1-9][0-9]*$/u.test(entry) || Number(entry) === process.pid) continue;
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`).toString();
      if (/openmausbot|fleet-(?:agent|cli|owned-worker|fresh-parent)|momo-fleet/iu.test(cmdline)) freshFail("retirement_required");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existsSync(`/proc/${entry}`)) freshFail("retirement_required");
    }
  }
}

export function installFleetFreshHost(input: unknown): Promise<void> {
  if (arguments.length !== 1) freshFail("arguments_not_supported");
  const selected = selection(input);
  const pins = freshPins(), parent = freshParentProcess();
  legacyAbsent();
  const vectors = createFleetEmptyBootstrap(selected), current = Buffer.from(vectors.registry);
  const prepared = parseFleetBootstrap(Buffer.from(vectors.prepared)), committed = parseFleetBootstrap(Buffer.from(vectors.committed));
  if (prepared.origin.kind !== "empty" || committed.origin.kind !== "empty" || prepared.phase !== "prepared" || committed.phase !== "committed"
    || prepared.bootstrapId !== committed.bootstrapId || !Buffer.from(prepared.genesis).equals(current)
    || !Buffer.from(committed.genesis).equals(current)) freshFail();
  const registry = parseFleetRegistryV2(vectors.registry), installationId = randomUUID();
  const manifest = { format: "momo.fleet.fresh-install", version: 1, installationId, pins,
    hostId: registry.hostId, generation: registry.generation, registrySha256: freshHash(current), bootstrapSha256: freshHash(vectors.committed) };
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const admission = { format: "momo.fleet.fresh-parent", version: 1, installationId, boot, pid: parent.pid,
    start: parent.start, pinsSha256: freshHash(JSON.stringify(pins)) };
  const chunks = [vectors.prepared, vectors.registry, vectors.committed, JSON.stringify(manifest) + "\n", JSON.stringify(admission) + "\n"].map(value => Buffer.from(value));
  const header = Buffer.alloc(20); chunks.forEach((value, index) => header.writeUInt32BE(value.length, index * 4));
  const installerManifest = JSON.parse(freshRead(fleetFreshInstaller.replace(/fleet-install$/u, "manifest.json")).toString());
  if (Object.keys(installerManifest).sort().join(":") !== "architecture:binarySha256:kind:sourceSha256:version"
    || installerManifest.kind !== "momo.fleet-install" || installerManifest.version !== 1 || installerManifest.architecture !== "arm64"
    || installerManifest.sourceSha256 !== pins["native/fleet-install/fleet-install.cc"]
    || installerManifest.binarySha256 !== freshHash(freshRead(fleetFreshInstaller))) freshFail();
  return new Promise<void>((resolve, reject) => {
    const child = spawn(fleetFreshInstaller, [], { env: { LANG: "C" }, stdio: ["pipe", "pipe", "pipe"] });
    let failed = false, exited = false, output = "";
    const timeout = setTimeout(() => { failed = true; child.kill("SIGKILL"); }, 5000);
    child.stdout.resume(); child.stderr.on("data", bytes => { output = (output + String(bytes)).slice(0, 1024); });
    child.once("error", () => { failed = true; }); child.stdin.on("error", () => { failed = true; });
    child.once("exit", code => { exited = code === 0; });
    child.once("close", code => {
      clearTimeout(timeout);
      try {
        if (failed || !exited || code !== 0) freshFail(output.includes("retirement_required") ? "retirement_required" : "installation_uncertain");
        const installed = JSON.parse(freshRead("/etc/openmausbot/fleet-install.json", false).toString());
        const { ancestry, ...actual } = installed;
        if (!isDeepStrictEqual(actual, manifest) || !Array.isArray(ancestry) || ancestry.length !== 10
          || !freshRead("/etc/openmausbot/fleet-parent.json", false).equals(chunks[4])
          || !freshRead("/etc/openmausbot/fleet.json", false).equals(current)
          || !freshRead("/var/lib/openmausbot/.fleet/bootstrap.json", false).equals(chunks[2])
          || !isDeepStrictEqual(freshPins(), pins)) freshFail("installation_uncertain");
        resolve();
      } catch (error) { reject(error); }
    });
    child.stdin.end(Buffer.concat([header, ...chunks]));
  });
}
