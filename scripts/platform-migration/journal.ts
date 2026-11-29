import { DatabaseSync } from "node:sqlite";
import { linkSync, lstatSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { inspectFile, matches, names, privateDirectory, readBoundFile, readHeader, sha256, syncDirectory, syncPrivateFile, writeNewReport } from "./files.ts";
import { rootMarker, type MigrationPlan } from "./manifest.ts";

export const operationDirectory = ".momo-migration";
export const reportLimit = 2 * 1024 * 1024;
const stateFile = "state.sqlite";
const lockFile = "lock.sqlite";
const backupFile = "target-marker.json";
const sqliteMagic = Buffer.from("SQLite format 3\0");
const journalApplicationId = 0x4d4f4d4f;
const receiptName = /^receipt-([a-f0-9]{64})\.json$/;
const stage = z.enum(["prepared", "backed_up", "installed", "verified", "rolling_back", "rolled_back", "recovery_required"]);
export type Stage = z.infer<typeof stage>;
const entryState = z.enum(["staging", "publishing", "installed", "removing", "removed"]);
export type EntryState = z.infer<typeof entryState>;
export type EntryStep = { stage: EntryState; identity: string | null };
export type MigrationReceipt = {
  version: 1; operationId: string; planDigest: string; phase: Stage; sourceId: string; targetId: string; completedPaths: string[];
};
export type JournalIdentity = {
  version: 1; operationId: string; planDigest: string; source: string; sourceId: string;
  target: string; targetId: string; targetIdentity: string; markerDigest: string; mappingDigest: string;
};

export function fileIdentity(stat: { dev: bigint; ino: bigint; mode: bigint }): string {
  return `${stat.dev}:${stat.ino}:${stat.mode & 0o7777n}`;
}

function journalFile(path: string): "empty" | "owned" {
  const stat = inspectFile(path);
  if (stat.size === 0n) return "empty";
  const header = readHeader(path, 72, stat);
  if (header.length !== 72 || !header.subarray(0, 16).equals(sqliteMagic) || header[18] !== 1 || header[19] !== 1 ||
      header.readUInt32BE(68) !== journalApplicationId) throw new Error("unowned_database");
  return "owned";
}

function checkSidecars(root: string, name: string, allowRollback: boolean): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const path = join(root, name + suffix);
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    if (suffix !== "-journal" || !allowRollback) throw new Error("unexpected_database_sidecar");
    inspectFile(path);
  }
}

function durableDatabase(root: string, key: string, existingOnly: boolean): DatabaseSync {
  const path = join(root, stateFile);
  const ownerFile = `journal-owner-${sha256(key)}`;
  const owner = join(root, ownerFile);
  privateDirectory(root);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  const bootstrap = !lstatSync(owner, { throwIfNoEntry: false });
  if (bootstrap) {
    if (stat || existingOnly || names(root, 1)[0] !== lockFile) throw new Error("unowned_operation_state");
    writeNewReport(owner, Buffer.alloc(0));
  }
  if (inspectFile(owner).size !== 0n) throw new Error("wrong_operation");
  const kind = stat ? journalFile(path) : "missing";
  const initializing = kind !== "owned";
  if (initializing && existingOnly) throw new Error("unowned_operation_state");
  if (initializing) {
    const allowed = new Set([lockFile, ownerFile, stateFile, ...(kind === "empty" ? [`${stateFile}-journal`] : [])]);
    if (names(root, allowed.size).some(name => !allowed.has(name))) throw new Error("unowned_operation_state");
    syncPrivateFile(owner);
    syncDirectory(root);
  }
  checkSidecars(root, stateFile, kind !== "missing");
  if (kind === "missing") writeNewReport(path, Buffer.alloc(0));
  else if (kind === "empty") { syncPrivateFile(path); syncDirectory(root); }
  const db = new DatabaseSync(path, { timeout: 0, enableDoubleQuotedStringLiterals: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=EXTRA;");
    if (initializing) {
      db.exec(`BEGIN IMMEDIATE; PRAGMA application_id=${journalApplicationId};
        CREATE TABLE metadata (id INTEGER PRIMARY KEY CHECK(id = 1), identity TEXT NOT NULL, phase TEXT NOT NULL, usage_inode TEXT) STRICT;
        CREATE TABLE steps (path TEXT PRIMARY KEY, stage TEXT NOT NULL, identity TEXT) STRICT;
        CREATE TABLE publishing (name TEXT PRIMARY KEY) STRICT;`);
      db.prepare("INSERT INTO metadata(id,identity,phase) VALUES (1,?,'prepared')").run(key);
      db.exec("COMMIT");
    }
    if (db.prepare("SELECT identity FROM metadata WHERE id=1").get()?.identity !== key) throw new Error("wrong_operation");
    syncDirectory(root);
    return db;
  } catch (error) { db.close(); throw error; }
}

export function openJournal(root: string, identity: JournalIdentity, plan: MigrationPlan, existingOnly: boolean) {
  const db = durableDatabase(root, JSON.stringify(identity), existingOnly);
  const atomic = <T>(action: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try { const result = action(); db.exec("COMMIT"); return result; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  };
  try {
    const reviewedPaths = plan.entries.filter(entry => entry.action === "preserve").map(entry => entry.path);
    const phase = () => stage.parse(db.prepare("SELECT phase FROM metadata WHERE id=1").get()?.phase);
    const transition = (next: Stage) => atomic(() => { db.prepare("UPDATE metadata SET phase=? WHERE id=1").run(next); });
    function entry(path: string): EntryStep | undefined {
      const row = db.prepare("SELECT stage,identity FROM steps WHERE path=?").get(path);
      if (row) return { stage: entryState.parse(row.stage), identity: z.string().nullable().parse(row.identity) };
      return undefined;
    }
    function setEntry(path: string, next: EntryState, file: string | null): void {
      atomic(() => { db.prepare("INSERT INTO steps(path,stage,identity) VALUES (?,?,?) ON CONFLICT(path) DO UPDATE SET stage=excluded.stage,identity=excluded.identity").run(path, next, file); });
    }
    function assertTerminalSteps(next: "verified" | "rolled_back"): void {
      const allowed = new Set(reviewedPaths);
      let count = 0;
      for (const row of db.prepare("SELECT path,stage,identity FROM steps").iterate()) {
        if (++count > allowed.size || typeof row.path !== "string" || !allowed.has(row.path) ||
          (next === "verified" ? row.stage !== "installed" || typeof row.identity !== "string" : row.stage !== "removed")) {
          throw new Error("invalid_terminal_step");
        }
      }
      if (next === "verified" && count !== allowed.size) throw new Error("incomplete_manifest");
    }
    function clearPublication(name: string, staged: string, remove: boolean): void {
      if (remove) { syncDirectory(root); unlinkSync(staged); }
      syncDirectory(root);
      atomic(() => { db.prepare("DELETE FROM publishing WHERE name=?").run(name); });
    }
    function publish(name: string, contents: Buffer | string, digest: string, limit: number): void {
      const path = join(root, name), staged = join(root, `.publish-${name}`);
      let installed = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      let pending = lstatSync(staged, { bigint: true, throwIfNoEntry: false });
      const claimed = Boolean(db.prepare("SELECT 1 FROM publishing WHERE name=?").get(name));
      if (pending && !claimed) throw new Error("unexpected_artifact_staging");
      if (!installed) {
        if (!claimed) atomic(() => { db.prepare("INSERT INTO publishing(name) VALUES (?)").run(name); });
        if (pending) {
          const partial = readBoundFile(staged, limit, false).digest !== digest;
          if (partial) { unlinkSync(staged); syncDirectory(root); pending = undefined; }
        }
        if (pending) syncPrivateFile(staged);
        else writeNewReport(staged, contents);
        linkSync(staged, path);
        installed = lstatSync(path, { bigint: true });
        pending = lstatSync(staged, { bigint: true });
      }
      const stagedLink = Boolean(pending && installed.nlink === 2n && matches(installed, staged));
      if ((pending && !stagedLink) || readBoundFile(path, limit, false, installed, { stagedLink }).digest !== digest) {
        throw new Error("artifact_mismatch");
      }
      if (claimed || stagedLink) clearPublication(name, staged, stagedLink);
    }
    function backupMarker(target: string): void {
      const marker = readBoundFile(join(target, rootMarker), 1024, true);
      if (marker.digest !== identity.markerDigest) throw new Error("backup_mismatch");
      publish(backupFile, marker.data, marker.digest, 1024);
    }
    function assertBackup(): void {
      if (readBoundFile(join(root, backupFile), 1024, false).digest !== identity.markerDigest) throw new Error("backup_mismatch");
    }
    function reconcileReceipts(keep: string): void {
      const pending = db.prepare("SELECT name FROM publishing WHERE name!=? AND name!=? LIMIT 4").all(keep, backupFile);
      if (pending.length >= 4) throw new Error("unexpected_publication_count");
      for (const row of pending) {
        if (typeof row.name !== "string") throw new Error("unexpected_publication");
        const match = receiptName.exec(row.name);
        if (!match) throw new Error("unexpected_publication");
        const path = join(root, row.name), staged = join(root, `.publish-${row.name}`);
        const installed = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        const exists = lstatSync(staged, { throwIfNoEntry: false }) !== undefined;
        if (installed) {
          const stagedLink = exists && installed.nlink === 2n && matches(installed, staged);
          if (exists && !stagedLink) throw new Error("artifact_mismatch");
          const record = readBoundFile(path, reportLimit, true, installed, { stagedLink });
          if (record.digest !== match[1]) throw new Error("artifact_mismatch");
          const value = JSON.parse(record.data.toString("utf8")) as Partial<MigrationReceipt>;
          if (value.version !== 1 || value.operationId !== plan.operationId || value.planDigest !== identity.planDigest ||
            value.sourceId !== plan.sourceId || value.targetId !== plan.targetId) throw new Error("wrong_operation");
        } else if (exists) {
          readBoundFile(staged, reportLimit, false);
        }
        clearPublication(row.name, staged, exists);
      }
    }
    function receipt(next: Stage): string {
      if (next === "verified" || next === "rolled_back") assertTerminalSteps(next);
      const paths = reviewedPaths.filter(path => entry(path)?.stage === "installed");
      const record: MigrationReceipt = {
        version: 1, operationId: plan.operationId, planDigest: identity.planDigest, phase: next,
        sourceId: plan.sourceId, targetId: plan.targetId, completedPaths: paths,
      };
      const text = `${JSON.stringify(record, null, 2)}\n`;
      const digest = sha256(text);
      const name = `receipt-${digest}.json`;
      reconcileReceipts(name);
      publish(name, text, digest, reportLimit);
      return digest;
    }
    const usageIdentity = () => z.string().nullable().parse(db.prepare("SELECT usage_inode FROM metadata WHERE id=1").get()?.usage_inode);
    const setUsageIdentity = (file: string) => atomic(() => { db.prepare("UPDATE metadata SET usage_inode=? WHERE id=1").run(file); });
    return { phase, transition, entry, setEntry, assertTerminalSteps, backupMarker, assertBackup, receipt, usageIdentity, setUsageIdentity, close: () => db.close() };
  } catch (error) { db.close(); throw error; }
}

export type Journal = ReturnType<typeof openJournal>;

export function lockMigration(root: string): () => void {
  const file = join(root, lockFile);
  checkSidecars(root, lockFile, false);
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    try { writeNewReport(file, Buffer.alloc(0)); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  if (inspectFile(file).size !== 0n) throw new Error("unowned_database");
  const db = new DatabaseSync(file, { timeout: 0 });
  try { db.exec("PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE;"); }
  catch (e) { db.close(); throw e; }
  return () => db.close();
}
