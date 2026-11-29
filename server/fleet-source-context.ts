import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { link, lstat, mkdir, open, type FileHandle } from "node:fs/promises";
import { types } from "node:util";
import { z } from "zod";
import { canonicalFleetJSON } from "../packages/platform-contracts/src/fleet-command-fingerprint.ts";
import { encodeFleetRegistration, fleetJobInputSchema, fleetJobUuid } from "../packages/platform-contracts/src/fleet-registration.ts";
import { createFleetCommandIdentity } from "./fleet-journal.ts";
import { fleetPlatformGrantSchema, fleetPlatformSeedDeliverySchema } from "./fleet-platform-client.ts";
import { createFleetProvisionCommand, type FleetProvisionCommand } from "./fleet-provision-command.ts";
import { assertDomain } from "./fleet.ts";

const maximum = 32768;
const legacySchema = z.strictObject({ schemaVersion: z.literal(1), hostId: fleetJobUuid, generation: fleetJobUuid,
  domain: z.string().max(253), operationId: fleetJobUuid, claimId: z.uuid().refine(value => value === value.toLowerCase()),
  inputDigest: z.string().regex(/^[0-9a-f]{64}$/u), credentialRevision: z.number().int().min(1).max(2147483647),
  registration: fleetJobInputSchema, seedMetadata: fleetPlatformSeedDeliverySchema.shape.provision,
  commandDigest: z.string().regex(/^[0-9a-f]{64}$/u) });
const schema = z.discriminatedUnion("schemaVersion", [legacySchema,
  legacySchema.extend({ schemaVersion: z.literal(2), runtimeTokenSha256: z.string().regex(/^[0-9a-f]{64}$/u) })]);

/** Public original-grant bindings persist independently of the native store; they grant neither a lease nor OS authority. */
export type FleetProvisionSourceContext = z.infer<typeof schema>;
const unavailable = (code: "invalid_source_context" | "operator_required") => Object.assign(new Error("Fleet source context unavailable"), { code });

/** Commits to exact newline-terminated token file bytes without granting runtime authentication. */
export function hashFleetProvisionRuntimeToken(bytes: Buffer): string {
  if (types.isProxy(bytes) || !Buffer.isBuffer(bytes) || bytes.length !== 57
    || !/^momo_runtime_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]\n$/u.test(bytes.toString("utf8"))) throw unavailable("invalid_source_context");
  return createHash("sha256").update("momo.fleet.provisioning-token.v1\n").update(bytes).digest("hex");
}

function owned(input: unknown): unknown {
  const ancestors = new Set<object>();
  let count = 0;
  const copy = (value: unknown, depth: number): unknown => {
    if (++count > 10000 || depth > 12) throw unavailable("invalid_source_context");
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
    if (!value || typeof value !== "object" || types.isProxy(value) || ancestors.has(value)) throw unavailable("invalid_source_context");
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (prototype !== (array ? Array.prototype : Object.prototype) && (array || prototype !== null)) throw unavailable("invalid_source_context");
    ancestors.add(value);
    const result: unknown[] | Record<string, unknown> = array ? [] : Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === "length") continue;
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !field?.enumerable || !("value" in field)) throw unavailable("invalid_source_context");
      (result as Record<string, unknown>)[key] = copy(field.value, depth + 1);
    }
    if (array && ((result as unknown[]).length !== (value as unknown[]).length || Object.keys(result).length !== (value as unknown[]).length)) throw unavailable("invalid_source_context");
    ancestors.delete(value);
    return result;
  };
  return copy(input, 0);
}

function commandFor(context: FleetProvisionSourceContext): FleetProvisionCommand {
  const registration = encodeFleetRegistration(context.registration), metadata = context.seedMetadata;
  if (!registration || registration.input.action !== "provision" || registration.input.expectedRevision !== 1
    || registration.digest !== context.inputDigest || registration.input.hostId !== context.hostId
    || registration.input.workspaceIds[0] !== metadata.workspaceId || context.domain !== context.domain.toLowerCase()
    || metadata.publicOrigin !== `https://${metadata.workspaceSlug}.${context.domain}`) throw unavailable("invalid_source_context");
  assertDomain(context.domain);
  const publicMetadata = JSON.stringify({ bindingId: metadata.bindingId, workspaceId: metadata.workspaceId, workspaceSlug: metadata.workspaceSlug,
    publicOrigin: metadata.publicOrigin, credentialRef: metadata.credentialRef, revision: metadata.revision, createdAt: metadata.createdAt });
  const identity = createFleetCommandIdentity({ version: 1, kind: "remote", action: "provision", operationId: context.operationId,
    hostId: context.hostId, generation: context.generation, expectedRevision: 1, workspaceIds: registration.input.workspaceIds,
    release: registration.input.release, workspaceSlug: metadata.workspaceSlug, createdAt: metadata.createdAt,
    seedRef: metadata.credentialRef, seedSha256: createHash("sha256").update("momo.fleet.provisioning.v1\n").update(publicMetadata).digest("hex") });
  if (identity.inputSha256 !== context.commandDigest) throw unavailable("invalid_source_context");
  return identity.command as FleetProvisionCommand;
}

function contextValue(input: unknown): FleetProvisionSourceContext {
  const value = schema.parse(owned(input));
  commandFor(value);
  if (Buffer.byteLength(canonicalFleetJSON(value) + "\n") > maximum) throw unavailable("invalid_source_context");
  return value;
}

export function createFleetProvisionSourceContext(grantInput: unknown, seedInput: unknown, hostInput: unknown, commandInput: unknown): FleetProvisionSourceContext {
  try {
    const grant = fleetPlatformGrantSchema.parse(owned(grantInput)), seed = fleetPlatformSeedDeliverySchema.parse(owned(seedInput));
    if (grant.credentialRevision === undefined) throw unavailable("invalid_source_context");
    const host = owned(hostInput) as Parameters<typeof createFleetProvisionCommand>[2];
    const command = createFleetProvisionCommand(grant, seed, host), supplied = createFleetCommandIdentity(owned(commandInput));
    if (canonicalFleetJSON(command) !== canonicalFleetJSON(supplied.command)) throw unavailable("invalid_source_context");
    return contextValue({ schemaVersion: 2, hostId: host.hostId, generation: host.generation, domain: host.domain,
      operationId: grant.jobId, claimId: grant.claimId, inputDigest: grant.inputDigest, credentialRevision: grant.credentialRevision,
      registration: grant.input, seedMetadata: seed.provision, commandDigest: supplied.inputSha256,
      runtimeTokenSha256: hashFleetProvisionRuntimeToken(Buffer.from(seed.token + "\n")) });
  } catch { throw unavailable("invalid_source_context"); }
}

export function reconstructFleetProvisionSourceCommand(input: unknown): FleetProvisionCommand {
  try { return commandFor(contextValue(input)); }
  catch { throw unavailable("invalid_source_context"); }
}

export function parseFleetProvisionSourceContext(bytes: Buffer): FleetProvisionSourceContext {
  try {
    if (types.isProxy(bytes) || !Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > maximum) throw unavailable("invalid_source_context");
    const value = contextValue(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (!bytes.equals(Buffer.from(canonicalFleetJSON(value) + "\n"))) throw unavailable("invalid_source_context");
    return value;
  } catch { throw unavailable("invalid_source_context"); }
}

type Directory = { file: FileHandle; parent: Directory | null; name: string; dev: bigint; ino: bigint };
const at = (directory: Directory, name: string) => `/proc/self/fd/${directory.file.fd}/${name}`;
function sameFile(a: BigIntStats, b: BigIntStats, changed: ("mode" | "nlink" | "ctimeNs")[] = []): boolean {
  const keys = ["dev", "ino", "uid", "gid", "mode", "nlink", "size", "mtimeNs", "ctimeNs"] as const;
  return keys.every(key => changed.some(field => field === key) || a[key] === b[key]);
}
async function confirmDirectories(directories: Directory[]): Promise<void> {
  for (const directory of directories) {
    const opened = await directory.file.stat({ bigint: true });
    const named = await lstat(directory.parent ? at(directory.parent, directory.name) : "/", { bigint: true });
    if (!opened.isDirectory() || opened.uid !== 0n || opened.gid !== 0n || (opened.mode & 0o022n) !== 0n
      || opened.dev !== directory.dev || opened.ino !== directory.ino || !sameFile(opened, named)
      || (directory.name === "source-contexts" && (opened.mode & 0o7777n) !== 0o700n)) throw unavailable("operator_required");
  }
}

async function withDirectory<T>(create: boolean, work: (directory: Directory, confirm: () => Promise<void>) => Promise<T>): Promise<T> {
  const held: Directory[] = [];
  let result!: T, failed = false;
  try {
    if (process.platform !== "linux" || process.geteuid?.() !== 0 || process.getegid?.() !== 0) throw unavailable("operator_required");
    for (const name of ["/", "etc", "momo-fleet-bootstrap", "source-contexts"]) {
      const parent = held.at(-1) ?? null;
      if (parent) await confirmDirectories(held);
      const path = parent ? at(parent, name) : "/";
      if (create && name === "source-contexts") {
        try { await mkdir(path, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        await parent!.file.sync();
      }
      const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat({ bigint: true });
        held.push({ file, parent, name, dev: stat.dev, ino: stat.ino });
      } catch (error) { await file.close(); throw error; }
      await confirmDirectories(held);
    }
    result = await work(held.at(-1)!, () => confirmDirectories(held));
  } catch { failed = true; }
  for (const directory of held.reverse()) { try { await directory.file.close(); } catch { failed = true; } }
  if (failed) throw unavailable("operator_required");
  return result;
}

async function withNamedFile<T>(directory: Directory, name: string, work: (file: FileHandle | null) => Promise<T>): Promise<T> {
  let file: FileHandle | null = null;
  try { file = await open(at(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (file === null) return work(null);
  try { return await work(file); }
  finally { await file.close(); }
}

async function confirmFile(file: FileHandle, before: BigIntStats, directory: Directory, name: string, links = 1n, mode = 0o400n): Promise<void> {
  if (!before.isFile() || before.uid !== 0n || before.gid !== 0n || before.nlink !== links || (before.mode & 0o7777n) !== mode
    || before.size < 1n || before.size > BigInt(maximum) || !sameFile(before, await file.stat({ bigint: true }))
    || !sameFile(before, await lstat(at(directory, name), { bigint: true }))) throw unavailable("operator_required");
}

async function readHeld(file: FileHandle, before: BigIntStats, directory: Directory, name: string, mode = 0o400n, links = 1n): Promise<Buffer> {
  await confirmFile(file, before, directory, name, links, mode);
  const bytes = Buffer.alloc(Number(before.size) + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const result = await file.read(bytes, offset, bytes.length - offset, offset);
    if (!result.bytesRead) break;
    offset += result.bytesRead;
  }
  if (offset !== Number(before.size)) throw unavailable("operator_required");
  await confirmFile(file, before, directory, name, links, mode);
  return bytes.subarray(0, offset);
}

async function absentNamed(directory: Directory, name: string): Promise<void> {
  try { await lstat(at(directory, name)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  throw unavailable("operator_required");
}

async function confirmWitness(file: FileHandle, before: BigIntStats, directory: Directory, staged: string): Promise<void> {
  if (before.nlink === 1n) await absentNamed(directory, staged);
  else if (before.nlink === 2n) await confirmFile(file, before, directory, staged, 2n);
  else throw unavailable("operator_required");
}

async function finalRead(file: FileHandle, before: BigIntStats, directory: Directory, name: string, staged: string, confirm: () => Promise<void>): Promise<Buffer> {
  await confirmWitness(file, before, directory, staged);
  const bytes = await readHeld(file, before, directory, name, 0o400n, before.nlink);
  await confirm();
  await confirmWitness(file, before, directory, staged);
  await confirmFile(file, before, directory, name, before.nlink);
  return bytes;
}

/** Reads one fixed root-private context; its public bindings do not authorize recovery. */
export async function readFleetProvisionSourceContext(operationId: string): Promise<FleetProvisionSourceContext> {
  if (arguments.length !== 1 || !fleetJobUuid.safeParse(operationId).success) throw unavailable("invalid_source_context");
  return withDirectory(false, async (directory, confirm) => withNamedFile(directory, operationId + ".json", async file => {
    if (file === null) throw unavailable("operator_required");
    const bytes = await finalRead(file, await file.stat({ bigint: true }), directory, operationId + ".json", "." + operationId + ".pending", confirm);
    const value = parseFleetProvisionSourceContext(bytes);
    if (value.operationId !== operationId) throw unavailable("operator_required");
    return value;
  }));
}

/** The admitted executor keeps its native owner held until this immutable public context is synchronized and read back. */
export async function writeFleetProvisionSourceContext(input: unknown): Promise<FleetProvisionSourceContext> {
  let value: FleetProvisionSourceContext;
  try { if (arguments.length !== 1) throw unavailable("invalid_source_context"); value = contextValue(input); }
  catch { throw unavailable("invalid_source_context"); }
  const bytes = Buffer.from(canonicalFleetJSON(value) + "\n"), name = value.operationId + ".json", staged = "." + value.operationId + ".pending";
  return withDirectory(true, async (directory, confirm) => withNamedFile(directory, name, async existing => {
    const finish = async (file: FileHandle, before: BigIntStats) => {
      const result = await finalRead(file, before, directory, name, staged, confirm);
      if (!result.equals(bytes)) throw unavailable("operator_required");
      return parseFleetProvisionSourceContext(result);
    };
    if (existing !== null) {
      const before = await existing.stat({ bigint: true });
      if (!(await finalRead(existing, before, directory, name, staged, confirm)).equals(bytes)) throw unavailable("operator_required");
      await existing.sync(); await directory.file.sync();
      return finish(existing, before);
    }
    const publish = async (file: FileHandle, before: BigIntStats) => {
      if (!(await readHeld(file, before, directory, staged)).equals(bytes)) throw unavailable("operator_required");
      await file.sync(); await confirmFile(file, before, directory, staged); await confirm();
      await link(at(directory, staged), at(directory, name));
      const linked = await file.stat({ bigint: true });
      if (!sameFile(before, linked, ["nlink", "ctimeNs"])) throw unavailable("operator_required");
      await confirmFile(file, linked, directory, staged, 2n);
      await confirmFile(file, linked, directory, name, 2n);
      await confirm(); await directory.file.sync();
      return finish(file, linked);
    };
    return withNamedFile(directory, staged, async pending => {
      if (pending !== null) return publish(pending, await pending.stat({ bigint: true }));
      const file = await open(at(directory, staged), constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        await file.chmod(0o600); await file.writeFile(bytes); await file.sync();
        const before = await file.stat({ bigint: true });
        if (!(await readHeld(file, before, directory, staged, 0o600n)).equals(bytes)) throw unavailable("operator_required");
        await file.chmod(0o400); await file.sync();
        const ready = await file.stat({ bigint: true });
        if (!sameFile(before, ready, ["mode", "ctimeNs"])) throw unavailable("operator_required");
        return await publish(file, ready);
      } finally { await file.close(); }
    });
  }));
}
