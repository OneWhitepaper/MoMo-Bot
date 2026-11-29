import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual, types } from "node:util";
import { encodeFleetRegistration } from "../packages/platform-contracts/src/fleet-registration.ts";
import { openFleetSystemdWorkerSession } from "./fleet-systemd/worker-session.ts";
import { systemdInstaller, systemdProcess, systemdRecord } from "./fleet-systemd/authority.ts";
import { fleetPlatformGrantSchema } from "./fleet-platform-client.ts";
import { openFleetProvisionPlatform } from "./fleet-provision-platform.ts";
import { readFleetProvisionRequest } from "./fleet-provision-request.ts";
import { createFleetProvisionCommand } from "./fleet-provision-command.ts";
import { createFleetProvisionSourceContext, writeFleetProvisionSourceContext } from "./fleet-source-context.ts";
import { confirmFleetProvisionHandle, fleetProvisionRootDirectory, readFleetProvisionPlatformConfiguration, readFleetProvisionRootFile,
  renderFleetProvisionAssets, verifyFleetProvisionRelease } from "./fleet-provision-assets.ts";
import type { FleetReservation } from "./fleet-registry.ts";
import { fleetLayout, initialConfig } from "./fleet.ts";

const layout = fleetLayout();
const environment = { LANG: "C", PATH: "/usr/sbin:/usr/bin:/sbin:/bin" };
type Failure = "invalid_request" | "lease_expired" | "host_conflict" | "resource_conflict" | "reconciliation_required" | "preparation_uncertain" | "cleanup_unconfirmed"
  | "preparation_cancelled" | "executor_busy" | "executor_closed" | "operator_required";
const refusal = (code: Failure) => Object.assign(new Error("Fleet provision preparation unavailable"), { code });

function owned(input: unknown): unknown {
  let count = 0;
  const seen = new Set<object>();
  const copy = (value: unknown, depth: number): unknown => {
    if (++count > 10000 || depth > 20) throw refusal("invalid_request");
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
    if (!value || typeof value !== "object" || types.isProxy(value) || seen.has(value)) throw refusal("invalid_request");
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (prototype !== (array ? Array.prototype : Object.prototype) && (array || prototype !== null)) throw refusal("invalid_request");
    seen.add(value);
    const result: unknown[] | Record<string, unknown> = array ? [] : Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === "length") continue;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !field?.enumerable || !("value" in field)) throw refusal("invalid_request");
      (result as Record<string, unknown>)[key] = copy(field.value, depth + 1);
    }
    if (array && (Object.keys(result).length !== (value as unknown[]).length || (result as unknown[]).length !== (value as unknown[]).length)) throw refusal("invalid_request");
    seen.delete(value);
    return result;
  };
  return copy(input, 0);
}

function expired(expiresAt: string): boolean { return Date.now() >= Date.parse(expiresAt); }

function command(signal: AbortSignal, program: "/usr/bin/getent" | "/usr/sbin/groupadd" | "/usr/sbin/useradd", argv: string[], allowAbsent = false): Promise<string> {
  return new Promise((resolve, reject) => {
    let failure: (Error & { code?: string | number }) | null = null, output = "";
    const child = execFile(program, argv, { cwd: "/", env: environment, signal, timeout: 10_000, maxBuffer: 16384, killSignal: "SIGKILL", encoding: "utf8" }, (error, stdout) => {
      failure = error; output = stdout;
    });
    child.once("close", () => {
      if (signal.aborted) reject(refusal("preparation_cancelled"));
      else if (!failure || (allowAbsent && failure.code === 2 && output === "")) resolve(output);
      else reject(refusal("resource_conflict"));
    });
  });
}

async function absent(path: string): Promise<void> {
  try { await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw refusal("resource_conflict");
}

async function ensureRootDirectory(path: string, mode: number): Promise<void> {
  const parent = dirname(path);
  if (parent !== path) await fleetProvisionRootDirectory(parent);
  let created = false;
  try { await mkdir(path, { mode }); created = true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (created) {
    const expected = await fleetProvisionRootDirectory(path);
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
    try {
      await confirmFleetProvisionHandle(path, file, expected);
      await file.chmod(mode); await file.sync();
      await confirmFleetProvisionHandle(path, file, await file.stat({ bigint: true }));
    } finally { await file.close(); }
  }
  const stat = await fleetProvisionRootDirectory(path);
  if ((stat.mode & 0o7777n) !== BigInt(mode)) throw refusal("resource_conflict");
}

async function syncDirectory(path: string): Promise<void> {
  const expected = await fleetProvisionRootDirectory(path);
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try { await confirmFleetProvisionHandle(path, fd, expected); await fd.sync(); }
  finally { await fd.close(); }
}

async function writeRootFile(path: string, content: string, mode: number, acceptExisting = false): Promise<void> {
  await fleetProvisionRootDirectory(dirname(path));
  let file: FileHandle;
  try { file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, mode); }
  catch (error) {
    if (acceptExisting && (error as NodeJS.ErrnoException).code === "EEXIST") {
      if (!(await readFleetProvisionRootFile(path, 65536, [BigInt(mode)])).equals(Buffer.from(content))) throw refusal("resource_conflict");
      return;
    }
    throw error;
  }
  try {
    await file.chmod(mode);
    await file.writeFile(content);
    await file.sync();
    const state = await file.stat({ bigint: true });
    if (!state.isFile() || state.uid !== 0n || state.gid !== 0n || state.nlink !== 1n || (state.mode & 0o7777n) !== BigInt(mode)
      || state.size !== BigInt(Buffer.byteLength(content))) throw refusal("resource_conflict");
    await confirmFleetProvisionHandle(path, file, state);
    const bytes = Buffer.alloc(Number(state.size));
    if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length || !bytes.equals(Buffer.from(content))) throw refusal("resource_conflict");
  } finally { await file.close(); }
  await syncDirectory(dirname(path));
}

async function unusedIdentity(reservation: FleetReservation, signal: AbortSignal): Promise<void> {
  for (const [database, key] of [["passwd", reservation.unixUser], ["passwd", String(reservation.uid)], ["group", reservation.unixUser], ["group", String(reservation.gid)]]) {
    if (await command(signal, "/usr/bin/getent", [database!, key!], true) !== "") throw refusal("resource_conflict");
  }
  for (const pid of await readdir("/proc")) {
    if (!/^[1-9]\d*$/u.test(pid)) continue;
    let status: string;
    try { status = await readFile(`/proc/${pid}/status`, "utf8"); }
    catch (error) { if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) continue; throw error; }
    for (const key of ["Uid", "Gid", "Groups"]) {
      const values = new RegExp(`^${key}:\\s*(.*)$`, "mu").exec(status)?.[1];
      if (values === undefined) throw refusal("resource_conflict");
      if (values.trim().split(/\s+/u).filter(Boolean).map(Number).some(id => id === reservation.uid || id === reservation.gid)) throw refusal("resource_conflict");
    }
  }
}

async function confirmAccount(reservation: FleetReservation, signal: AbortSignal): Promise<void> {
  const fields = (await command(signal, "/usr/bin/getent", ["passwd", reservation.unixUser])).trimEnd().split(":");
  const group = (await command(signal, "/usr/bin/getent", ["group", reservation.unixUser])).trimEnd().split(":");
  if (fields.length !== 7 || fields[0] !== reservation.unixUser || fields[2] !== String(reservation.uid) || fields[3] !== String(reservation.gid)
    || fields[5] !== reservation.home || fields[6] !== "/usr/sbin/nologin" || group.length !== 4 || group[0] !== reservation.unixUser || group[2] !== String(reservation.gid)
    || group[3] !== "") throw refusal("resource_conflict");
}

async function privateHome(reservation: FleetReservation, runtimeToken: string, healthConfiguration: string, check: () => void): Promise<void> {
  const paths = [reservation.home, reservation.dataDir, `${reservation.home}/.momo`];
  const held: { path: string; file: FileHandle; directory: boolean }[] = [];
  let failure: unknown;
  const cleanupFailures: unknown[] = [];
  try {
    for (const path of paths) {
      check();
      await mkdir(path, { mode: 0o700 });
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
      held.push({ path, file, directory: true });
      const state = await file.stat({ bigint: true });
      if (!state.isDirectory() || state.uid !== 0n || state.gid !== 0n || (state.mode & 0o7777n) !== 0o700n) throw refusal("resource_conflict");
      await confirmFleetProvisionHandle(path, file, state);
    }
    for (const [path, content] of [[`${reservation.home}/.momo/runtime-token`, runtimeToken], [`${reservation.dataDir}/config.json`, initialConfig({ admins: [], members: [] })], [`${reservation.home}/.momo/fleet-health.json`, healthConfiguration]]) {
      check();
      const file = await open(path!, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      held.push({ path: path!, file, directory: false });
      await file.chmod(0o600); await file.writeFile(content!); await file.sync();
      const state = await file.stat({ bigint: true });
      if (!state.isFile() || state.uid !== 0n || state.gid !== 0n || state.nlink !== 1n || (state.mode & 0o7777n) !== 0o600n
        || state.size !== BigInt(Buffer.byteLength(content!))) throw refusal("resource_conflict");
      await confirmFleetProvisionHandle(path!, file, state);
      const bytes = Buffer.alloc(Number(state.size));
      if ((await file.read(bytes, 0, bytes.length, 0)).bytesRead !== bytes.length || !bytes.equals(Buffer.from(content!))) throw refusal("resource_conflict");
    }
    for (const entry of [...held].reverse()) {
      check();
      // The still-root-owned home excludes the tenant until every child is finalized; no root path operation follows the final handoff.
      await entry.file.chown(reservation.uid, reservation.gid);
      await entry.file.sync();
      const state = await entry.file.stat({ bigint: true });
      if (state.uid !== BigInt(reservation.uid) || state.gid !== BigInt(reservation.gid)
        || (state.mode & 0o7777n) !== (entry.directory ? 0o700n : 0o600n)) throw refusal("resource_conflict");
    }
  } catch (error) { failure = error; }
  finally {
    for (const { file } of held.reverse()) { try { await file.close(); } catch (error) { cleanupFailures.push(error); } }
  }
  if (cleanupFailures.length) throw refusal("cleanup_unconfirmed");
  if (failure) throw failure;
  await syncDirectory(layout.homesDir);
}

type Prepared = { status: "prepared"; unitAssets: "staged"; activationAllowed: false; operationId: string; workspaceId: string };

function parseGrant(grantInput: unknown) {
  let grant: ReturnType<typeof fleetPlatformGrantSchema.parse>;
  try { grant = fleetPlatformGrantSchema.parse(owned(grantInput)); } catch { throw refusal("invalid_request"); }
  const registration = encodeFleetRegistration(grant.input);
  if (!registration || registration.input.action !== "provision" || registration.digest !== grant.inputDigest || grant.credentialRevision === undefined) throw refusal("invalid_request");
  if (expired(grant.expiresAt)) throw refusal("lease_expired");
  return { grant, registration };
}

/** Holds one admitted native owner until all preparation work and child commands have joined. */
export function openFleetProvisionExecutor() {
  if (arguments.length || process.platform !== "linux" || process.geteuid?.() !== 0 || process.getegid?.() !== 0) throw refusal("invalid_request");
  const admission = systemdRecord("/etc/openmausbot/fleet-parent.json");
  const session = openFleetSystemdWorkerSession(), lifetime = new AbortController();
  let active: Promise<unknown> | undefined, closing: Promise<void> | undefined, ended = false;
  let platform: ReturnType<typeof openFleetProvisionPlatform> | undefined;
  let configuration: Promise<Awaited<ReturnType<typeof readFleetProvisionPlatformConfiguration>>> | undefined;
  const check = () => {
    if (lifetime.signal.aborted) throw refusal("preparation_cancelled");
    try {
      const monitor = systemdProcess(Number(admission.helperPid)), parent = systemdProcess(Number(admission.pid));
      if (!process.connected || monitor.start !== admission.helperStart || monitor.parentPid !== parent.pid || monitor.executable !== systemdInstaller
        || parent.start !== admission.start || process.ppid !== parent.pid
        || !isDeepStrictEqual(systemdRecord("/etc/openmausbot/fleet-parent.json"), admission)) throw refusal("preparation_cancelled");
    } catch { lifetime.abort(); throw refusal("preparation_cancelled"); }
  };
  const step = async <T>(work: () => Promise<T>): Promise<T> => { check(); const result = await work(); check(); return result; };
  const configured = async () => {
    configuration ??= readFleetProvisionPlatformConfiguration();
    const selected = await step(() => configuration!);
    platform ??= openFleetProvisionPlatform(selected, lifetime.signal);
    return { selected, client: platform.client };
  };
  const run = <T>(work: () => Promise<T>): Promise<T> => {
    if (ended) return Promise.reject(refusal("executor_closed"));
    if (active) return Promise.reject(refusal("executor_busy"));
    const pending = Promise.resolve().then(work);
    active = pending;
    void pending.finally(() => { if (active === pending) active = undefined; }).catch(() => {});
    return pending;
  };
  const prepare = async (grantInput: unknown): Promise<Prepared> => {
    check();
    const { grant, registration } = parseGrant(grantInput);
    const identity = session.identity();
    if (identity.hostId !== registration.input.hostId || identity.generation !== grant.generation) throw refusal("host_conflict");
    if (session.read(grant.jobId) !== null) throw refusal("reconciliation_required");
    const workspaceId = registration.input.workspaceIds[0]!;
    const checkpoint = (outcome: "started" | "confirmed" | "unknown") => session.checkpoint(grant.jobId, {
      sequence: (session.read(grant.jobId)?.record.checkpoints.length ?? 0) + 1, phase: "provision_private_assets", workspaceId, outcome, at: new Date().toISOString(),
    });
    let started = false;
    try {
      const { selected, client } = await configured();
      const seed = await step(() => client.deliverSeed(grant.jobId, { claimId: grant.claimId, inputDigest: grant.inputDigest, workspaceId }));
      const provision = createFleetProvisionCommand(grant, seed, identity);
      const validLease = () => { check(); if (expired(grant.expiresAt) || expired(seed.expiresAt)) throw refusal("lease_expired"); };
      validLease();
      const sourceContext = createFleetProvisionSourceContext(grant, seed, identity, provision);
      await step(() => writeFleetProvisionSourceContext(sourceContext));
      validLease();
      await step(() => verifyFleetProvisionRelease(provision.release));
      validLease();
      session.claim(provision);
      const { reservation } = session.reservationFor(grant.jobId);
      const assets = renderFleetProvisionAssets({ command: provision, seed, reservation, platformOrigin: selected.platformOrigin });
      const staged = `/etc/openmausbot/prepared/${reservation.slug}`;
      await step(() => unusedIdentity(reservation, lifetime.signal));
      for (const path of [reservation.home, `${layout.instancesDir}/${reservation.slug}.env`, `${layout.instancesDir}/${reservation.slug}.health-token`, `${layout.caddyDir}/${reservation.slug}.caddy`, staged,
        `/etc/systemd/system/openmausbot@${reservation.slug}.service`, `/etc/systemd/system/openmausbot@${reservation.slug}.service.d`]) await step(() => absent(path));
      if (await step(() => readlink(layout.unitFile)) !== "/dev/null") throw refusal("resource_conflict");
      validLease();
      checkpoint("started"); started = true;
      for (const [path, mode] of [[layout.homesDir, 0o755], [layout.instancesDir, 0o700], ["/etc/caddy", 0o755], [layout.caddyDir, 0o755],
        ["/etc/openmausbot/prepared", 0o700], [staged, 0o700]] as const) await step(() => ensureRootDirectory(path, mode));
      await step(() => command(lifetime.signal, "/usr/sbin/groupadd", ["--gid", String(reservation.gid), reservation.unixUser]));
      await step(() => command(lifetime.signal, "/usr/sbin/useradd", ["--uid", String(reservation.uid), "--gid", String(reservation.gid), "--no-user-group", "--no-create-home", "--no-log-init",
        "--home-dir", reservation.home, "--shell", "/usr/sbin/nologin", "--password", "!", reservation.unixUser]));
      await step(() => confirmAccount(reservation, lifetime.signal));
      await step(() => writeRootFile(`${staged}/unit.service`, assets.unit, 0o400));
      await step(() => writeRootFile(`${staged}/90-momo-release.conf`, assets.selection, 0o400));
      await step(() => writeRootFile(`${layout.instancesDir}/${reservation.slug}.env`, assets.environment, 0o600));
      await step(() => writeRootFile(`${layout.caddyDir}/${reservation.slug}.caddy`, assets.site, 0o644));
      const healthToken = "momo_fleet_health_" + randomBytes(32).toString("base64url");
      await step(() => writeRootFile(`${layout.instancesDir}/${reservation.slug}.health-token`, healthToken + "\n", 0o400));
      await step(() => privateHome(reservation, assets.runtimeToken, JSON.stringify({ ...assets.healthIdentity, token: healthToken }) + "\n", check));
      validLease();
      checkpoint("confirmed"); started = false;
      return { status: "prepared", unitAssets: "staged", activationAllowed: false, operationId: grant.jobId, workspaceId };
    } catch (error) {
      if (started) {
        try { checkpoint("unknown"); } catch { }
        throw refusal("preparation_uncertain");
      }
      if (lifetime.signal.aborted) throw refusal("preparation_cancelled");
      if (error && typeof error === "object" && Object.hasOwn(error, "code") && ["invalid_request", "lease_expired", "host_conflict", "resource_conflict", "reconciliation_required", "cleanup_unconfirmed", "operator_required"].includes(String((error as { code: unknown }).code))) throw error;
      throw refusal("preparation_uncertain");
    }
  };
  return Object.freeze({
    prepare(grantInput: unknown): Promise<Prepared> {
      if (arguments.length !== 1) return Promise.reject(refusal("invalid_request"));
      try { const snapshot = owned(grantInput); return run(() => prepare(snapshot)); }
      catch { return Promise.reject(refusal("invalid_request")); }
    },
    prepareRequested(): Promise<Prepared | { status: "idle" }> {
      if (arguments.length) return Promise.reject(refusal("invalid_request"));
      return run(async () => {
        const requested = await step(() => readFleetProvisionRequest());
        if (!requested) return { status: "idle" as const };
        const { client } = await configured();
        const grant = await step(() => client.claim(requested.claimId));
        if (grant.status !== "claimed") throw refusal("reconciliation_required");
        return prepare(grant);
      });
    },
    close(): Promise<void> {
      if (arguments.length) return Promise.reject(refusal("invalid_request"));
      if (closing) return closing;
      ended = true; lifetime.abort();
      return closing = (async () => {
        try { await active; } catch { }
        await platform?.close();
        try { session.close(); } catch { throw refusal("cleanup_unconfirmed"); }
      })();
    },
  });
}

/** Produces private assets with staged unit files while the installed template remains masked. */
export async function executeFleetProvision(grantInput: unknown): Promise<Prepared> {
  if (arguments.length !== 1) throw refusal("invalid_request");
  parseGrant(grantInput);
  const executor = openFleetProvisionExecutor();
  try { return await executor.prepare(grantInput); }
  finally { await executor.close(); }
}
