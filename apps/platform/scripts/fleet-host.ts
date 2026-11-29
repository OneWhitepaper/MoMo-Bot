import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, normalize } from "node:path";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { connectDatabase } from "../src/database.ts";
import { databaseConflict, PlatformError } from "../src/errors.ts";
import { operatorDatabaseFile } from "../src/operator-database-file.ts";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
const domain = z.string().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u);
const revision = z.string().regex(/^[1-9][0-9]{0,9}$/u).transform(Number).pipe(z.number().int().max(2147483647));
const common = { "database-url-file": z.string().min(1), "host-id": uuid, generation: uuid };
const tokenFile = z.string().min(1);
const schemas = {
  enroll: z.strictObject({ ...common, name: z.string().min(1).max(120).refine(value => value.trim() === value && !/\p{C}/u.test(value)), domain,
    architecture: z.enum(["arm64", "x64"]), "token-file": tokenFile }),
  rotate: z.strictObject({ ...common, "credential-revision": revision, "token-file": tokenFile }),
  revoke: z.strictObject({ ...common, "credential-revision": revision }),
};
type Request = { [K in keyof typeof schemas]: { command: K; input: z.output<typeof schemas[K]> } }[keyof typeof schemas];
interface Receipt { hostId: string; generation: string; credentialRevision: number; changed: boolean }
interface FileIdentity { readonly dev: bigint; readonly ino: bigint }

const invalid = () => new PlatformError(400, "fleet_host_arguments", "Invalid Fleet host arguments.");
const privateDirectory = () => new PlatformError(400, "fleet_host_output_directory", "Use a canonical private directory owned by the current OS account for the token file.");
const occupied = () => new PlatformError(409, "fleet_host_token_exists", "The token file already exists.");
const stale = () => new PlatformError(409, "fleet_host_stale", "The Fleet host generation or credential revision no longer matches.");
const fileCleanupUnconfirmed = () => new PlatformError(409, "fleet_host_file_cleanup_unconfirmed", "Fleet token file cleanup is unconfirmed. Keep any remaining file private and verify its ownership before removing it.");

function commitUnconfirmed(command: Request["command"], revision: number) {
  const identity = `The Fleet credential commit is unconfirmed. Match the host ID, generation, and expected credential revision (${revision}) in the database.`;
  const check = command === "revoke"
    ? " Confirm the revocation state before relying on it."
    : " Keep the token file private. Confirm the host is not revoked and the SHA-256 of the token without its trailing newline matches the stored credential hash.";
  return new PlatformError(409, "fleet_host_outcome_unknown", identity + check);
}

function parse(args: string[]): Request {
  const [command, ...entries] = args;
  if (command !== "enroll" && command !== "rotate" && command !== "revoke") throw invalid();
  const flags: Record<string, string> = Object.create(null);
  for (let index = 0; index < entries.length; index += 2) {
    const key = entries[index].match(/^--([a-z-]+)$/u)?.[1], value = entries[index + 1];
    if (!key || !value || Object.hasOwn(flags, key)) throw invalid();
    flags[key] = value;
  }
  if (command === "enroll") {
    const result = schemas.enroll.safeParse(flags);
    if (result.success) return { command, input: result.data };
  } else if (command === "rotate") {
    const result = schemas.rotate.safeParse(flags);
    if (result.success) return { command, input: result.data };
  } else {
    const result = schemas.revoke.safeParse(flags);
    if (result.success) return { command, input: result.data };
  }
  throw invalid();
}

async function writeCredential(path: string, token: string, uid: bigint): Promise<FileIdentity> {
  if (!isAbsolute(path) || normalize(path) !== path || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(basename(path))) {
    throw new PlatformError(400, "fleet_host_token_file", "Provide an absolute token file path with a simple file name.");
  }
  const parentPath = dirname(path);
  async function verifyAncestors() {
    if (await realpath(parentPath) !== parentPath) throw privateDirectory();
    for (let path = dirname(parentPath); ; path = dirname(path)) {
      const directory = await lstat(path, { bigint: true });
      if (!directory.isDirectory() || (directory.uid !== 0n && directory.uid !== uid) ||
        ((directory.mode & 0o022n) !== 0n && (directory.mode & 0o1000n) === 0n)) throw privateDirectory();
      if (dirname(path) === path) break;
    }
  }
  let parent: FileHandle;
  try {
    await verifyAncestors();
    parent = await open(parentPath, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch { throw privateDirectory(); }
  let file: FileHandle | undefined;
  let identity: FileIdentity | undefined;
  try {
    try {
      const before = await parent.stat({ bigint: true });
      const verifyParent = async () => {
        await verifyAncestors();
        const current = await lstat(parentPath, { bigint: true });
        if (!current.isDirectory() || current.uid !== uid || (current.mode & 0o7777n) !== 0o700n || before.dev !== current.dev || before.ino !== current.ino) throw privateDirectory();
      };
      await verifyParent();
      try { file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
      catch (error) { if (errorCode(error) === "EEXIST") throw occupied(); throw error; }
      const metadata = await file.stat({ bigint: true });
      identity = { ino: metadata.ino, dev: metadata.dev };
      if (!metadata.isFile() || metadata.uid !== uid || metadata.nlink !== 1n) throw privateDirectory();
      await file.chmod(0o600);
      await file.writeFile(`${token}\n`);
      await file.sync();
      const syncedFile = file;
      file = undefined;
      await syncedFile.close();
      await parent.sync();
      await verifyParent();
      const current = await lstat(path, { bigint: true });
      if (!current.isFile() || current.uid !== uid || current.dev !== identity.dev || current.ino !== identity.ino || current.nlink !== 1n || (current.mode & 0o7777n) !== 0o600n) throw privateDirectory();
      return identity;
    } finally { await parent.close(); }
  } catch (error) {
    await file?.close().catch(() => undefined);
    if (identity) await discardFile(path, identity);
    else if (file) throw fileCleanupUnconfirmed();
    throw error;
  }
}

function errorCode(error: unknown): unknown {
  return error && typeof error === "object" && "code" in error ? error.code : undefined;
}

async function discardFile(path: string, identity: FileIdentity) {
  try {
    const current = await lstat(path, { bigint: true });
    if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino || current.nlink !== 1n) throw fileCleanupUnconfirmed();
    await unlink(path);
  } catch (error) { if (errorCode(error) !== "ENOENT") throw fileCleanupUnconfirmed(); }
}

async function enroll(db: PoolClient, input: z.output<typeof schemas.enroll>, hash: string) {
  try {
    await db.query(`INSERT INTO momo_fleet_hosts(id,generation,name,domain,architecture,credential_hash) VALUES($1,$2,$3,$4,$5,$6)`,
      [input["host-id"], input.generation, input.name, input.domain, input.architecture, hash]);
  } catch (error) {
    if (databaseConflict(error)) throw new PlatformError(409, "fleet_host_exists", "The Fleet host ID or domain is already enrolled.");
    throw error;
  }
  return 1;
}

async function changeHost(db: PoolClient, request: Extract<Request, { command: "rotate" | "revoke" }>, hash: string | undefined) {
  const input = request.input;
  const row = (await db.query<{ generation: string; credential_revision: number; revoked_at: Date | null }>(
    "SELECT generation,credential_revision,revoked_at FROM momo_fleet_hosts WHERE id=$1 FOR UPDATE", [input["host-id"]])).rows[0];
  if (!row || row.generation !== input.generation || row.credential_revision !== input["credential-revision"]) throw stale();
  if (request.command === "revoke") {
    if (row.revoked_at !== null) return { revision: row.credential_revision, changed: false };
    await db.query("UPDATE momo_fleet_hosts SET revoked_at=clock_timestamp() WHERE id=$1", [input["host-id"]]);
    return { revision: row.credential_revision, changed: true };
  }
  if (row.revoked_at !== null) throw new PlatformError(409, "fleet_host_revoked", "The Fleet host has been revoked.");
  if (!hash || row.credential_revision === 2147483647) throw new PlatformError(409, "fleet_host_revision_limit", "The Fleet host credential cannot be rotated.");
  await db.query("UPDATE momo_fleet_hosts SET credential_hash=$2,credential_revision=credential_revision+1 WHERE id=$1", [input["host-id"], hash]);
  return { revision: row.credential_revision + 1, changed: true };
}

async function apply(pool: Pool, request: Request, uid: number): Promise<Receipt> {
  const input = request.input, hostId = input["host-id"], generation = input.generation;
  const db = await pool.connect();
  let output: { path: string; identity: FileIdentity } | undefined;
  let committingRevision: number | undefined, discardConnection = false;
  try {
    await db.query("BEGIN");
    await db.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='8s'; SET LOCAL synchronous_commit=on");
    const token = request.command === "revoke" ? undefined : `momo_fleet_host_${randomBytes(32).toString("base64url")}`;
    const hash = token ? createHash("sha256").update(token).digest("hex") : undefined;
    const result = request.command === "enroll"
      ? { revision: await enroll(db, request.input, hash!), changed: true }
      : await changeHost(db, request, hash);
    if (result.changed) {
      const action = { enroll: "fleet.host_enrolled", rotate: "fleet.host_credential_rotated", revoke: "fleet.host_revoked" }[request.command];
      await db.query("INSERT INTO momo_audit_events(id,operator_id,action,resource_id) VALUES($1,$2,$3,$4)", [randomUUID(), `uid:${uid}`, action, hostId]);
    }
    if (request.command !== "revoke" && token) {
      const path = request.input["token-file"];
      output = { path, identity: await writeCredential(path, token, BigInt(uid)) };
    }
    committingRevision = result.revision;
    if ((await db.query("COMMIT")).command !== "COMMIT") throw commitUnconfirmed(request.command, committingRevision);
    return { hostId, generation, credentialRevision: result.revision, changed: result.changed };
  } catch (error) {
    if (committingRevision !== undefined) { discardConnection = true; throw commitUnconfirmed(request.command, committingRevision); }
    try { await db.query("ROLLBACK"); } catch { discardConnection = true; }
    if (output) await discardFile(output.path, output.identity);
    throw error;
  } finally { db.release(discardConnection); }
}

try {
  const request = parse(process.argv.slice(2));
  if (!process.getuid) throw invalid();
  const db = connectDatabase(await operatorDatabaseFile(request.input["database-url-file"]));
  try { process.stdout.write(`${JSON.stringify(await apply(db, request, process.getuid()))}\n`); }
  finally { await db.end(); }
} catch (error) {
  process.stderr.write(`${error instanceof PlatformError ? error.message : "Fleet host bootstrap failed. Check command arguments, database access, migrations and token file permissions."}\n`);
  process.exitCode = 1;
}
