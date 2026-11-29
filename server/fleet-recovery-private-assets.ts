import { spawn } from "node:child_process";
import {systemdRead} from "./fleet-systemd/authority.ts";
import { createHash, randomBytes } from "node:crypto";
import { constants, type BigIntStats, closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fleetRecoverySeedDeliverySchema } from "../packages/platform-contracts/src/fleet-recovery-seed.ts";
import { fleetProvisionRootDirectory, sameFleetProvisionFile } from "./fleet-provision-assets.ts";
import { renderFleetRecoveryAssets, type FleetRecoveryAssetInput } from "./fleet-recovery-assets.ts";
import type { FleetReservation } from "./fleet-registry.ts";
import { hashFleetProvisionRuntimeToken } from "./fleet-source-context.ts";
import { assertSlug, fleetLayout, fleetUser, initialConfig, workspaceDataDir, workspaceHome } from "./fleet.ts";

const layout = fleetLayout(), directory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const own = { bigint: true } as const;
const block = (): never => { throw Object.assign(new Error("Fleet private recovery requires operator inspection"), { code: "operator_required" }); };
const errno = (error: unknown, code: string) => (error as NodeJS.ErrnoException)?.code === code;
function named(path: string) { try { return lstatSync(path, own); } catch (error) { if (errno(error, "ENOENT")) return undefined; throw error; } }
function exactOwner(s: BigIntStats, uid: number, gid = uid) { return s.uid === BigInt(uid) && s.gid === BigInt(gid); }
function exactMode(s: BigIntStats, mode: number) { return (s.mode & 0o7777n) === BigInt(mode); }
function checkNode(s: BigIntStats, dir: boolean, mode: number, allowed: number[]) {
  if (!(dir ? s.isDirectory() : s.isFile() && s.nlink === 1n && s.size <= 65536n) || !exactMode(s, mode) || !allowed.some(id => exactOwner(s, id))) block();
}
function verifyName(path: string, fd: number) {
  const state = fstatSync(fd, own);
  if (!sameFleetProvisionFile(state, lstatSync(path, own))) block();
  return state;
}
function bytesAt(fd: number, state: BigIntStats) {
  const bytes = Buffer.alloc(Number(state.size) + 1);
  if (readSync(fd, bytes, 0, bytes.length, 0) !== Number(state.size) || !sameFleetProvisionFile(state, fstatSync(fd, own))) block();
  return bytes.subarray(0, Number(state.size));
}

const commandFailure = () => Object.assign(new Error("Fleet private recovery command failed"), { code: "operator_required" });
function command(signal: AbortSignal, check: () => void, program: "/usr/bin/getent" | "/usr/bin/busctl" | "/usr/bin/python3" | "/usr/sbin/groupadd" | "/usr/sbin/useradd", args: string[], allowMissing = false): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const launch = () => spawn(program, args, { cwd: "/", env: { LANG: "C", PATH: "/usr/sbin:/usr/bin:/sbin:/bin" }, detached: true, stdio: ["ignore", "pipe", "ignore"] as const });
    let child: ReturnType<typeof launch>;
    try { child = launch(); } catch { reject(commandFailure()); return; }
    const chunks: Buffer[] = [];
    let stopping = false, exited = false, size = 0, failure: unknown;
    const stop = (reason: unknown) => {
      if (stopping) return;
      stopping = true; failure = reason;
      if (!exited && child.pid !== undefined) {
        try { child.kill("SIGKILL"); } catch { /* A failed signal cannot confirm termination; only close releases the command. */ }
      }
    };
    const abort = () => stop(signal.reason);
    const timeout = setTimeout(() => stop(commandFailure()), 10000);
    const monitor = setInterval(() => { if (!stopping) try { check(); } catch (error) { stop(error); } }, 100);
    child.once("close", (code, termSignal) => {
      clearTimeout(timeout); clearInterval(monitor); signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (stopping) reject(failure);
      else if (!termSignal && (code === 0 || (allowMissing && code === 2 && size === 0))) resolve(Buffer.concat(chunks).toString("utf8"));
      else reject(commandFailure());
    });
    child.once("exit", () => { exited = true; });
    child.on("error", () => stop(commandFailure()));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const { stdout } = child;
    if (!stdout) { stop(commandFailure()); return; }
    stdout.on("error", () => stop(commandFailure()));
    stdout.on("data", (chunk: Buffer) => {
      if (stopping) return;
      size += chunk.length; if (size > 16384) stop(commandFailure()); else chunks.push(chunk);
    });
  });
}

type Run = (program: Parameters<typeof command>[2], args: string[], allowMissing?: boolean) => Promise<string>;
async function account(r: FleetReservation, run: Run) {
  const uid = String(r.uid), name = r.unixUser;
  const group = await run("/usr/bin/getent", ["group", name], true), numericGroup = await run("/usr/bin/getent", ["group", uid], true);
  const user = await run("/usr/bin/getent", ["passwd", name], true), numericUser = await run("/usr/bin/getent", ["passwd", uid], true);
  if (group !== numericGroup || (group && group !== `${name}:x:${uid}:\n`) || user !== numericUser || (user && (!group || user !== `${name}:x:${uid}:${uid}::${r.home}:/usr/sbin/nologin\n`))) block();
  const rows = (file: string) => readFileSync(file, "utf8").trimEnd().split("\n").map(line => line.split(":"));
  if (rows("/etc/passwd").filter(row => row[0] === name || row[2] === uid || row[3] === uid).length !== Number(Boolean(user))
    || rows("/etc/group").filter(row => row[0] === name || row[2] === uid || row[3]?.split(",").includes(name)).length !== Number(Boolean(group))) block();
  if (group && (await run("/usr/bin/getent", ["gshadow", name])) !== `${name}:!::\n`) block();
  if (user) {
    const groups = (await run("/usr/bin/getent", ["initgroups", name])).trim().split(/\s+/u);
    const shadow = (await run("/usr/bin/getent", ["shadow", name])).trimEnd().split(":");
    if (groups[0] !== name || groups.slice(1).some(group => group !== uid) || shadow.length !== 9 || shadow[0] !== name || shadow[1] !== "!") block();
  }
  return { user: !!user, group: !!group };
}

function quiet(r: FleetReservation) {
  const id = String(r.uid), pidPattern = /^[1-9][0-9]*$/u;
  for (const pid of readdirSync("/proc").filter(pid => pidPattern.test(pid))) {
    try {
      for (const tid of readdirSync(`/proc/${pid}/task`)) {
        let status: string;
        try { status = readFileSync(`/proc/${pid}/task/${tid}/status`, "utf8"); } catch (error) { if (errno(error, "ENOENT") || errno(error, "ESRCH")) continue; throw error; }
        for (const key of ["Uid", "Gid", "Groups"]) {
          const values = new RegExp(`^${key}:[\\t ]*([^\\n]*)$`, "mu").exec(status)?.[1]?.trim().split(/\s+/u);
          if (!values || (key !== "Groups" && values.length !== 4) || values.includes(id)) block();
        }
      }
    } catch (error) { if (!errno(error, "ENOENT") && !errno(error, "ESRCH")) throw error; }
  }
  for (const name of ["tcp", "tcp6"]) {
    const table = readFileSync(`/proc/net/${name}`, "utf8").trim().split("\n");
    if (!table.shift()?.includes("local_address")) block();
    for (const row of table) {
      const fields = row.trim().split(/\s+/u), port = /:([0-9A-F]{4})$/u.exec(fields[1] ?? "");
      if (!port || !/^[0-9A-F]{2}$/u.test(fields[3] ?? "") || (fields[3] === "0A" && [r.port, r.webhookPort].includes(parseInt(port[1]!, 16)))) block();
    }
  }
}

// On systemd 255, Manager.GetUnit consults existing names, including aliases, without loading a unit.
const getExistingUnitError = `
import ctypes as c
import sys

class BusError(c.Structure):
    _fields_ = [("name", c.c_char_p), ("message", c.c_char_p), ("need_free", c.c_int)]

sd = c.CDLL("libsystemd.so.0")
bus, error = c.c_void_p(), BusError()
sd.sd_bus_call_method.argtypes = [c.c_void_p, c.c_char_p, c.c_char_p, c.c_char_p, c.c_char_p, c.POINTER(BusError), c.c_void_p, c.c_char_p]
if sd.sd_bus_new(c.byref(bus)) < 0 or sd.sd_bus_set_address(bus, b"unix:path=/run/systemd/private") < 0 or sd.sd_bus_start(bus) < 0:
    sys.exit(1)
result = sd.sd_bus_call_method(bus, b"org.freedesktop.systemd1", b"/org/freedesktop/systemd1", b"org.freedesktop.systemd1.Manager", b"GetUnit", c.byref(error), None, b"s", c.c_char_p(sys.argv[1].encode("ascii")))
if result < 0:
    if not error.name:
        sys.exit(1)
    print(error.name.decode("ascii"))
`;

export async function requireFleetRecoveryUnitUnloaded(slug: string, signal: AbortSignal, check: () => void): Promise<void> {
  assertSlug(slug);
  check();
  const result = await command(signal, check, "/usr/bin/python3", ["-I", "-B", "-S", "-c", getExistingUnitError, `openmausbot@${slug}.service`]);
  check();
  if (result !== "org.freedesktop.systemd1.NoSuchUnit\n") block();
}

async function masked(r: FleetReservation, run: Run, signal: AbortSignal, check: () => void) {
  const name = `openmausbot@${r.slug}.service`, template = "openmausbot@.service";
  const api = "org.freedesktop.systemd1";
  const result: unknown = JSON.parse(await run("/usr/bin/busctl", ["--system", "--json=short", "get-property", api, "/org/freedesktop/systemd1", api + ".Manager", "UnitPath"]));
  if (!result || typeof result !== "object" || !("type" in result) || result.type !== "as" || !("data" in result) || !Array.isArray(result.data)) return block();
  const paths: unknown[] = result.data;
  if (!paths.includes(dirname(layout.unitFile)) || paths.length > 64) block();
  const overrides = [name + ".d", template + ".d", "service.d"];
  for (const path of paths) {
    if (typeof path !== "string" || !/^\/(?:run|etc|usr(?:\/local)?\/lib)\/systemd\/[a-z]+(?:\.[a-z]+)?$/u.test(path)) return block();
    let parent = path;
    while (!named(parent)) parent = dirname(parent);
    await fleetProvisionRootDirectory(parent);
    if (parent !== path) continue;
    if (named(`${path}/${name}`) || overrides.some(entry => named(`${path}/${entry}`)) || (`${path}/${template}` !== layout.unitFile && named(`${path}/${template}`))) block();
  }
  const mask = lstatSync(layout.unitFile, own);
  if (!mask.isSymbolicLink() || !exactOwner(mask, 0) || mask.nlink !== 1n || readlinkSync(layout.unitFile) !== "/dev/null") block();
  await requireFleetRecoveryUnitUnloaded(r.slug, signal, check);
}

type Node = { path: string; mode: number; dir: boolean; tenant: boolean; fd?: number; bytes?: Buffer; next?: string };
const validHealthToken = (token: string) => token.length === 62 && /^momo_fleet_health_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\n$/u.test(token);
export function parseFleetDiagnosticHealthToken(bytes:Buffer){
  const token=bytes.toString('latin1');if(!validHealthToken(token))block();return token;
}
function healthFile(identity: ReturnType<typeof renderFleetRecoveryAssets>["next"]["healthIdentity"], secret: string) {
  return JSON.stringify({ ...identity, token: secret.slice(0, -1) }) + "\n";
}
function node(path: string, mode: number, dir = false, tenant = false): Node { return {path, mode, dir, tenant}; }

type HeldAssets = FleetRecoveryAssetInput & { signal: AbortSignal; check(): void };

/** Requires the admitted worker's held owner, durable material command and started checkpoint. */
export function reconcileFleetRecoveryPrivateAssets(input: HeldAssets): Promise<void> {
  return recoveryPrivateAssets(input, false);
}

export function verifyFleetRecoveryPrivateAssets(input: HeldAssets): Promise<void> {
  return recoveryPrivateAssets(input, true);
}

export function verifyDiagnosticActiveAssets(input:HeldAssets){
  return recoveryPrivateAssets(input,true,true);
}

async function recoveryPrivateAssets(input: HeldAssets, verifyOnly: boolean, activeReadback = false): Promise<void> {
  const { signal } = input;
  const check = () => { signal.throwIfAborted(); input.check(); };
  check();
  if (process.platform !== "linux" || process.geteuid?.() !== 0 || process.getegid?.() !== 0) block();
  if(activeReadback && !verifyOnly)block();
  const r = {...input.reservation}, source = structuredClone(input.source), seed = fleetRecoverySeedDeliverySchema.parse(input.seed);
  assertSlug(r.slug);
  if (r.home !== workspaceHome(layout, r.slug) || r.dataDir !== workspaceDataDir(layout, r.slug) || r.unixUser !== fleetUser(r.slug)
    || !Number.isSafeInteger(r.uid) || r.uid < 1000 || r.uid > 4294967294 || r.gid !== r.uid || !Number.isSafeInteger(r.port) || r.port < 1024 || r.port > 65534 || r.webhookPort !== r.port + 1
    || r.workspaceId !== source.seedMetadata.workspaceId || r.slug !== source.seedMetadata.workspaceSlug || new URL(input.platformOrigin).origin !== input.platformOrigin || !input.platformOrigin.startsWith("https://")) block();
  const { previous, next } = renderFleetRecoveryAssets({ ...input, reservation: r, source, seed });
  if (source.schemaVersion === 2 && hashFleetProvisionRuntimeToken(Buffer.from(next.runtimeToken)) === source.runtimeTokenSha256) block();
  const step = async <T>(action: () => Promise<T>) => { check(); const value = await action(); check(); return value; };
  const run: Run = (program, args, absent) => step(() => command(signal, check, program, args, absent));
  const staged = `/etc/openmausbot/prepared/${r.slug}`, prefix = `${layout.instancesDir}/${r.slug}`;
  const roots = [node(layout.homesDir, 0o755, true), node(layout.instancesDir, 0o700, true), node("/etc/caddy", 0o755, true), node(layout.caddyDir, 0o755, true), node(dirname(staged), 0o700, true), node(staged, 0o700, true)];
  const unit = node(staged + "/unit.service", 0o400), selection = node(staged + "/90-momo-release.conf", 0o400), env = node(prefix + ".env", 0o600), site = node(`${layout.caddyDir}/${r.slug}.caddy`, 0o644), healthToken = node(prefix + ".health-token", 0o400);
  const home = node(r.home, 0o700, true, true), data = node(r.dataDir, 0o700, true, true), secrets = node(r.home + "/.momo", 0o700, true, true);
  const runtime = node(secrets.path + "/runtime-token", 0o600, false, true), config = node(data.path + "/config.json", 0o600, false, true), health = node(secrets.path + "/fleet-health.json", 0o600, false, true);
  const assets = [unit, selection, env, site, healthToken, home, data, secrets, runtime, config, health], held: number[] = [];
  const mounted = readFileSync("/proc/self/mountinfo", "utf8").split("\n").map(line => line.split(" ")[4]);
  if ([...roots, ...assets].some(n => mounted.includes(n.path))) block();
  // On a 0700 home, root ownership excludes the tenant; retaining its reserved GID records an unvalidated takeover across crashes.
  const inspectingHome = (s: BigIntStats) => exactOwner(s, 0, r.gid);
  const checkOpenNode = (n: Node, state: BigIntStats) => {
    if (n === home && inspectingHome(state)) { if (!state.isDirectory() || !exactMode(state, home.mode)) block(); }
    else checkNode(state, n.dir, n.mode, n.tenant ? [0, r.uid] : [0]);
  };
  const openNode = (n: Node, create: boolean) => {
    check(); const state = named(n.path);
    if (!state && !create) return;
    if (state && create) block();
    if (state) checkOpenNode(n, state);
    if (!state && n.dir) mkdirSync(n.path, { mode: n.mode });
    const fd = openSync(n.path, n.dir ? directory : constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK | (state ? 0 : constants.O_CREAT | constants.O_EXCL), n.mode);
    held.push(fd); n.fd = fd;
    if (!state) { fchmodSync(fd, n.mode); fsyncSync(fd); const parent = openSync(dirname(n.path), directory); try { fsyncSync(parent); } finally { closeSync(parent); } }
    const opened = verifyName(n.path, fd);
    if (state && !sameFleetProvisionFile(state, opened)) block();
    checkOpenNode(n, opened);
    if (!n.dir) n.bytes = bytesAt(fd, opened);
  };
  let handback = false, cleanRefusal = true;
  try {
    for (const path of ["/var/lib", layout.etcDir, "/etc"]) await step(() => fleetProvisionRootDirectory(path));
    if(!activeReadback){await step(() => masked(r, run, signal, check));quiet(r);}
    const identity = await step(() => account(r, run));
    if (verifyOnly) {
      if (!identity.group || !identity.user) block();
      const nodes = [...roots, ...assets];
      const states = nodes.map(n => {
        check(); const before = lstatSync(n.path, own);
        checkNode(before, n.dir, n.mode, [n.tenant ? r.uid : 0]);
        const fd = openSync(n.path, n.dir ? directory : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        held.push(fd); n.fd = fd;
        if (!sameFleetProvisionFile(before, verifyName(n.path, fd))) block();
        if (!n.dir) n.bytes = bytesAt(fd, before);
        return before;
      });
      if (readdirSync(staged).some(s => s !== "unit.service" && s !== "90-momo-release.conf")) block();
      const token = healthToken.bytes!.toString("utf8");
      if (!validHealthToken(token)) block();
      const files: [Node, string][] = [[unit, next.unit], [selection, next.selection], [env, next.environment], [site, next.site],
        [runtime, next.runtimeToken], [config, initialConfig({admins: [], members: []})], [health, healthFile(next.healthIdentity, token)]];
      for (const [n, expected] of files) if (!n.bytes!.equals(Buffer.from(expected))) block();
      if(!activeReadback){await step(() => masked(r, run, signal, check)); quiet(r);}
      for (const [i, n] of nodes.entries()) if (!sameFleetProvisionFile(states[i]!, verifyName(n.path, n.fd!))) block();
      check(); return;
    }
    for (const n of roots) openNode(n, false);
    if (identity.group && roots.some(n => n.fd === undefined)) block();
    if (roots.at(-1)?.fd !== undefined && readdirSync(staged).some(s => s !== "unit.service" && s !== "90-momo-release.conf")) block();
    for (const n of assets) {
      openNode(n, false);
      if (n.fd === undefined) continue;
      if (!identity.user) block();
      if (n === home) {
        const state = fstatSync(n.fd, own);
        if (exactOwner(state, r.uid)) { quiet(r); check(); fchownSync(n.fd, 0, r.gid); fsyncSync(n.fd); }
        handback = inspectingHome(verifyName(n.path, n.fd));
        if (handback) quiet(r);
      }
    }
    let missing = false;
    for (const n of assets) {
      if (n.fd === undefined) missing = true;
      else if (missing || (handback && n.tenant && n !== home && !exactOwner(fstatSync(n.fd, own), r.uid))) block();
    }
    if (handback && missing) block();
    let reachedRootOwned = false;
    for (const n of [health, config, runtime, secrets, data]) {
      if (n.fd === undefined || exactOwner(fstatSync(n.fd, own), 0)) reachedRootOwned = true;
      else if (missing || reachedRootOwned) block();
    }
    const bind = (n: Node, value: string, old?: string) => { if (n.bytes && !n.bytes.equals(Buffer.from(value)) && !(old !== undefined && n.bytes.equals(Buffer.from(old)))) block(); n.next = value; };
    bind(unit, next.unit); bind(selection, next.selection); bind(env, next.environment, previous.environment); bind(site, next.site);
    const secret = healthToken.bytes ? healthToken.bytes.toString("utf8") : "momo_fleet_health_" + randomBytes(32).toString("base64url") + "\n";
    if (!validHealthToken(secret)) block();
    bind(healthToken, secret);
    if (runtime.bytes && !runtime.bytes.equals(Buffer.from(next.runtimeToken))) {
      if (source.schemaVersion !== 2) return block();
      let digest: string;
      try { digest = hashFleetProvisionRuntimeToken(runtime.bytes); } catch { return block(); }
      if (digest !== source.runtimeTokenSha256) block();
    }
    runtime.next = next.runtimeToken;
    bind(config, initialConfig({admins: [], members: []}));
    bind(health, healthFile(next.healthIdentity, secret), healthFile(previous.healthIdentity, secret));
    const installed = (n: Node) => n.bytes?.equals(Buffer.from(n.next!));
    if ((installed(runtime) && !installed(env)) || (installed(health) && !installed(runtime))
      || (handback && installed(env) !== installed(health))) block();
    if (handback) {
      check(); if (!inspectingHome(verifyName(home.path, home.fd!))) block();
      fchownSync(home.fd!, 0, 0); fsyncSync(home.fd!);
    }
    cleanRefusal = false;
    for (const n of roots) if (n.fd === undefined) openNode(n, true);
    if (!identity.group) await run("/usr/sbin/groupadd", ["--gid", String(r.gid), r.unixUser]);
    if (!identity.user) await run("/usr/sbin/useradd", ["--uid", String(r.uid), "--gid", String(r.gid), "--no-user-group", "--no-create-home", "--no-log-init", "--home-dir", r.home, "--shell", "/usr/sbin/nologin", "--password", "!", r.unixUser]);
    if (!(await step(() => account(r, run))).user) block();
    for (const n of assets) {
      await step(() => setImmediate());
      if (n.fd === undefined) openNode(n, true);
      const fd = n.fd!, state = verifyName(n.path, fd);
      checkNode(state, n.dir, n.mode, n.tenant ? [0, r.uid] : [0]);
      if (n.dir) continue;
      if (!bytesAt(fd, state).equals(n.bytes!)) block();
      const target = Buffer.from(n.next!);
      if (!target.equals(n.bytes!)) {
        check(); if (writeSync(fd, target, 0, target.length, 0) !== target.length) block(); ftruncateSync(fd, target.length); fsyncSync(fd);
      }
      if (!bytesAt(fd, verifyName(n.path, fd)).equals(target)) block();
    }
    await step(() => masked(r, run, signal, check)); quiet(r);
    for (const n of [health, config, runtime, secrets, data, home]) {
      check(); const fd = n.fd!, state = verifyName(n.path, fd);
      checkNode(state, n.dir, n.mode, [0, r.uid]);
      if (!exactOwner(state, r.uid)) { fchownSync(fd, r.uid, r.gid); fsyncSync(fd); }
      checkNode(fstatSync(fd, own), n.dir, n.mode, [r.uid]);
    }
    check();
  } catch (error) {
    if (handback && cleanRefusal) { check(); fchownSync(home.fd!, r.uid, r.gid); fsyncSync(home.fd!); }
    throw error;
  } finally {
    let failed = false;
    for (const fd of held.reverse()) { try { closeSync(fd); } catch { failed = true; } }
    if (failed) block();
  }
}

export function measureDiagnosticPrivateMaterial(r:FleetReservation,health:Parameters<typeof healthFile>[0],runtimeDigest:string){
  const inputs=[{path:r.home,dir:true,mode:0o700},{path:r.dataDir,dir:true,mode:0o700},{path:r.home+'/.momo',dir:true,mode:0o700},{path:r.dataDir+'/config.json',dir:false,mode:0o600},{path:r.home+'/.momo/runtime-token',dir:false,mode:0o600},{path:r.home+'/.momo/fleet-health.json',dir:false,mode:0o600}];
  const held:number[]=[];try{const original=inputs.map(n=>{const fd=openSync(n.path,n.dir?directory:constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK);held.push(fd);const s=verifyName(n.path,fd);checkNode(s,n.dir,n.mode,[r.uid]);return s;});
    const mounts=readFileSync('/proc/self/mountinfo','utf8').split('\n').map(l=>l.split(' ')[4]);if(inputs.some(n=>mounts.includes(n.path)))block();
    const raw=systemdRead(`/etc/openmausbot/instances/${r.slug}.health-token`,'private',62),token=parseFleetDiagnosticHealthToken(raw);
    if(!bytesAt(held[3]!,original[3]!).equals(Buffer.from(initialConfig({admins:[],members:[]})))||createHash('sha256').update(bytesAt(held[4]!,original[4]!)).digest('hex')!==runtimeDigest||!bytesAt(held[5]!,original[5]!).equals(Buffer.from(healthFile(health,token))))block();
    for(const [i,n] of inputs.entries())if(!sameFleetProvisionFile(original[i]!,verifyName(n.path,held[i]!)))block();
  }finally{for(const fd of held.reverse())closeSync(fd);}
}
