import { linkSync, lstatSync, mkdirSync, renameSync, rmdirSync, unlinkSync, type BigIntStats } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { copyNewPrivate, inspectFile, matches, names, privateDirectory, readBoundFile, syncDirectory } from "./files.ts";
import { fileIdentity, lockMigration, openJournal, operationDirectory, reportLimit, type EntryStep, type Journal } from "./journal.ts";
import { planAgainstTargetIdentity, readMigrationRoot, rootMarker, type Mapping, type MigrationPlan } from "./manifest.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const usagePath = /^usage\/(?:alerts\.json|[0-9]{4}-(?:0[1-9]|1[0-2])\.jsonl)$/;
const storedFiles = new Set(["brand.json", "config.json"]);
const omittedFiles = new Set([".env", "sessions.json", "company-connection.bin", "company-library.bin", "company-backup-schedule.bin"]);
const isUsage = (path: string) => usagePath.test(path);
const planSchema = z.strictObject({
  version: z.literal(1), operationId: z.uuid(), sourceId: z.uuid(), targetId: z.uuid(), sourceFingerprint: digest,
  entries: z.array(z.strictObject({ path: z.string(), action: z.enum(["preserve", "omit", "requires_reenrollment"]), digest: digest.nullable() })).max(10_000),
  conflicts: z.tuple([]),
  requiredActions: z.array(z.enum(["desktop_reenrollment", "runtime_binding", "hosted_signin", "verified_identity_mapping"])).max(4),
});

type FileToInstall = { path: string; digest: string; index: number };
type ReviewedPlan = ReturnType<typeof planSchema.parse>;
type Paths = { source: string; target: string; state: string; stage: string };

function present(path: string): BigIntStats | undefined {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function makePrivateDirectory(path: string): void {
  mkdirSync(path, { mode: 0o700 });
  syncDirectory(dirname(path));
}

function directory(path: string): void {
  if (!present(path)) makePrivateDirectory(path);
  privateDirectory(path);
}

function reviewedPlan(path: string, expected: string, mapping: Mapping) {
  const report = readBoundFile(path, reportLimit, true);
  if (report.digest !== expected) throw new Error("plan_digest");
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(report.data);
  const plan = planSchema.parse(JSON.parse(raw));
  if (plan.sourceId !== mapping.sourceId || plan.targetId !== mapping.targetId || plan.operationId !== mapping.operationId ||
      plan.entries.length > mapping.limits.maxFiles || new Set(plan.entries.map(item => item.path)).size !== plan.entries.length) throw new Error("plan_identity");
  const files: FileToInstall[] = [];
  for (const [index, entry] of plan.entries.entries()) {
    if (entry.action === "preserve" && entry.digest && (storedFiles.has(entry.path) || isUsage(entry.path))) {
      files.push({ path: entry.path, digest: entry.digest, index });
    } else if (entry.action === "preserve" || entry.digest !== null || !omittedFiles.has(entry.path)) {
      throw new Error("unsupported_plan_entry");
    }
  }
  return { plan, files };
}

function recheckSource(paths: Paths, actualTarget: ReturnType<typeof readMigrationRoot>, plan: ReviewedPlan, mapping: Mapping, mappingDigest: string): void {
  const source = privateDirectory(paths.source), target = privateDirectory(paths.target);
  if (source.dev === target.dev && source.ino === target.ino) throw new Error("overlapping_roots");
  const observed: MigrationPlan = planAgainstTargetIdentity(paths.source, actualTarget, mapping, mappingDigest);
  if (observed.conflicts.length || observed.sourceFingerprint !== plan.sourceFingerprint ||
      JSON.stringify(observed.entries) !== JSON.stringify(plan.entries) || JSON.stringify(observed.requiredActions) !== JSON.stringify(plan.requiredActions)) {
    throw new Error("source_changed");
  }
}

const stageFile = (paths: Paths, entry: FileToInstall) => join(paths.stage, `file-${entry.index}`);

function expectedFile(path: string, entry: FileToInstall, identity: string | null, maxBytes: number, staged?: string): BigIntStats {
  const stat = present(path);
  if (!stat || fileIdentity(stat) !== identity) throw new Error("changed_file_identity");
  const stagedLink = staged !== undefined && matches(stat, staged) && stat.nlink === 2n;
  if (readBoundFile(path, maxBytes, false, stat, { stagedLink }).digest !== entry.digest) throw new Error("changed_file_digest");
  return stat;
}

function verifyTarget(paths: Paths, files: FileToInstall[], journal: Journal, limit: number, beforeRollback = false): void {
  const usage = join(paths.target, "usage");
  const allowed = new Set([rootMarker, operationDirectory]);
  for (const file of files) if (!isUsage(file.path)) allowed.add(file.path);
  if (files.some(file => isUsage(file.path))) allowed.add("usage");
  if (names(paths.target, allowed.size).some(path => !allowed.has(path))) throw new Error("unexpected_target_entry");
  const usageInode = journal.usageIdentity();
  if (present(usage)) {
    if (fileIdentity(privateDirectory(usage)) !== usageInode) throw new Error("changed_usage_identity");
    const expected = new Set(files.filter(file => isUsage(file.path)).map(file => file.path.slice("usage/".length)));
    if (names(usage, expected.size).some(path => !expected.has(path))) throw new Error("unexpected_usage_entry");
  }
  for (const file of files) {
    const step = journal.entry(file.path);
    const installed = join(paths.target, file.path);
    if (!present(installed)) {
      if (step?.stage === "installed") throw new Error("missing_installed_file");
      if (!beforeRollback && step && ["removing", "removed"].includes(step.stage)) throw new Error("rollback_started");
      continue;
    }
    if (!step || step.stage === "staging" || step.stage === "removed" || (!beforeRollback && step.stage === "removing")) throw new Error("unexpected_installed_file");
    expectedFile(installed, file, step.identity, limit, stageFile(paths, file));
  }
}

function verifyStaging(paths: Paths, files: FileToInstall[], journal: Journal, limit: number): void {
  if (!present(paths.stage)) return;
  privateDirectory(paths.stage);
  const allowed = new Set<string>();
  for (const file of files) {
    const step = journal.entry(file.path), staged = stageFile(paths, file);
    if (!step || !["staging", "publishing", "removing"].includes(step.stage)) continue;
    allowed.add(`file-${file.index}`);
    if (!present(staged)) continue;
    if (step.stage === "staging") inspectFile(staged);
    else expectedFile(staged, file, step.identity, limit, join(paths.target, file.path));
  }
  const usageStaging = join(paths.stage, "usage-dir");
  if (present(usageStaging) && files.some(file => isUsage(file.path))) {
    const expected = journal.usageIdentity(), staged = privateDirectory(usageStaging);
    if (present(join(paths.target, "usage")) || names(usageStaging, 0).length ||
        (expected && fileIdentity(staged) !== expected)) throw new Error("changed_usage_staging");
    allowed.add("usage-dir");
  }
  if (names(paths.stage, allowed.size).some(path => !allowed.has(path))) throw new Error("unexpected_staged_file");
}

function verifyTerminal(paths: Paths, files: FileToInstall[], journal: Journal, limit: number, phase: "verified" | "rolled_back"): void {
  journal.assertTerminalSteps(phase);
  verifyTarget(paths, files, journal, limit, phase === "rolled_back");
  if (phase === "rolled_back" && present(join(paths.target, "usage"))) throw new Error("unexpected_usage_entry");
  if (present(paths.stage)) {
    privateDirectory(paths.stage);
    if (names(paths.stage, 0).length) throw new Error("unexpected_staged_file");
  }
}

function prepareUsage(paths: Paths, journal: Journal): void {
  const installed = join(paths.target, "usage"), staged = join(paths.stage, "usage-dir");
  if (!present(installed)) {
    directory(staged);
    const identity = fileIdentity(privateDirectory(staged));
    const previous = journal.usageIdentity();
    if (names(staged, 0).length || (previous !== null && previous !== identity)) throw new Error("changed_usage_staging");
    if (!previous) journal.setUsageIdentity(identity);
    if (present(installed)) throw new Error("unexpected_usage_entry");
    renameSync(staged, installed);
  }
  syncDirectory(paths.target);
  syncDirectory(paths.stage);
}

function unlinkPrivate(path: string): void {
  inspectFile(path);
  unlinkSync(path);
  syncDirectory(dirname(path));
}

function installFile(paths: Paths, journal: Journal, file: FileToInstall, maxBytes: number): void {
  const installed = join(paths.target, file.path), staged = stageFile(paths, file);
  let step = journal.entry(file.path);
  if (step?.stage === "installed") return;
  if (!step || step.stage === "staging") {
    journal.setEntry(file.path, "staging", null);
    if (present(staged)) {
      if (!step) throw new Error("unexpected_staged_file");
      unlinkPrivate(staged);
    }
    copyNewPrivate(join(paths.source, file.path), staged, maxBytes, file.digest);
    const identity = fileIdentity(inspectFile(staged));
    journal.setEntry(file.path, "publishing", identity);
    step = { stage: "publishing", identity };
  }
  if (step.stage !== "publishing") throw new Error("unexpected_step");
  if (!present(installed)) {
    expectedFile(staged, file, step.identity, maxBytes);
    linkSync(staged, installed);
  }
  const stagedStat = present(staged);
  const expected = expectedFile(installed, file, step.identity, maxBytes, staged);
  syncDirectory(dirname(installed));
  if (stagedStat) {
    if (expected.nlink !== 2n || !matches(expected, staged)) throw new Error("unexpected_staged_file");
    unlinkSync(staged);
  }
  syncDirectory(paths.stage);
  expectedFile(installed, file, step.identity, maxBytes);
  journal.setEntry(file.path, "installed", step.identity);
}

function removeFile(paths: Paths, journal: Journal, file: FileToInstall, maxBytes: number): void {
  const installed = join(paths.target, file.path), staged = stageFile(paths, file);
  const step: EntryStep | undefined = journal.entry(file.path);
  if (!step || step.stage === "removed") return;
  if (present(installed)) {
    expectedFile(installed, file, step.identity, maxBytes, staged);
    journal.setEntry(file.path, "removing", step.identity);
    unlinkSync(installed);
  }
  if (present(dirname(installed))) syncDirectory(dirname(installed));
  if (present(staged)) {
    if (step.identity !== null) expectedFile(staged, file, step.identity, maxBytes);
    unlinkPrivate(staged);
  } else {
    syncDirectory(paths.stage);
  }
  journal.setEntry(file.path, "removed", step.identity);
}

function rollbackFiles(paths: Paths, journal: Journal, files: FileToInstall[], limit: number): void {
  for (const file of [...files].reverse()) removeFile(paths, journal, file, limit);
  for (const dir of [join(paths.target, "usage"), join(paths.stage, "usage-dir")]) {
    if (!present(dir)) continue;
    const identity = fileIdentity(privateDirectory(dir));
    const expected = journal.usageIdentity();
    if ((dir === join(paths.target, "usage") || expected) && identity !== expected) throw new Error("changed_usage_identity");
    rmdirSync(dir);
  }
  syncDirectory(paths.target);
  syncDirectory(paths.stage);
}

export function runApplication({ action, source, target, report, expected, mapping, mappingDigest }: {
  action: "apply" | "rollback"; source: string; target: string; report: string; expected: string; mapping: Mapping; mappingDigest: string;
}): { phase: "verified" | "rolled_back" | "recovery_required"; digest: string } {
  const { plan, files } = reviewedPlan(report, expected, mapping);
  const paths: Paths = { source, target, state: join(target, operationDirectory), stage: join(target, operationDirectory, "staging") };
  const targetStat = privateDirectory(target), marker = readMigrationRoot(target);
  if (marker.id !== mapping.targetId) throw new Error("target_marker");
  if (!present(paths.state)) {
    if (action === "rollback" || names(target, 1)[0] !== rootMarker) throw new Error("unexpected_target_entry");
    recheckSource(paths, marker, plan, mapping, mappingDigest);
    try { makePrivateDirectory(paths.state); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  privateDirectory(paths.state);
  const unlock = lockMigration(paths.state);
  try {
    const identity = { version: 1 as const, operationId: plan.operationId, planDigest: expected, source, sourceId: plan.sourceId, target, targetId: plan.targetId,
      targetIdentity: fileIdentity(targetStat), markerDigest: marker.digest, mappingDigest };
    if (fileIdentity(privateDirectory(target)) !== identity.targetIdentity || readMigrationRoot(target).digest !== identity.markerDigest) throw new Error("changed_target");
    syncDirectory(target);
    const journal = openJournal(paths.state, identity, plan, action === "rollback");
    try {
      const phase = journal.phase();
      if (phase === "rolled_back" || phase === "rolling_back") {
        if (action === "apply") throw new Error("rollback_started");
      } else if (action === "apply" && phase !== "verified") {
        recheckSource(paths, marker, plan, mapping, mappingDigest);
      }
      const limit = mapping.limits.maxFileBytes;
      try {
        if (phase === "verified" || phase === "rolled_back") verifyTerminal(paths, files, journal, limit, phase);
        else {
          verifyTarget(paths, files, journal, limit, action === "rollback");
          verifyStaging(paths, files, journal, limit);
        }
        if (phase !== "prepared") journal.assertBackup();
        if (phase === "rolled_back") return { phase, digest: journal.receipt(phase) };
        if (action === "apply" && phase === "verified") return { phase, digest: journal.receipt(phase) };
        if (phase === "prepared") {
          journal.backupMarker(target);
          journal.transition("backed_up");
        }
        directory(paths.stage);
        if (action === "rollback") {
          journal.transition("rolling_back");
          rollbackFiles(paths, journal, files, limit);
          verifyTerminal(paths, files, journal, limit, "rolled_back");
          journal.transition("rolled_back");
          return { phase: "rolled_back", digest: journal.receipt("rolled_back") };
        }
        if (files.some(file => isUsage(file.path))) prepareUsage(paths, journal);
        for (const file of files) installFile(paths, journal, file, limit);
        journal.transition("installed");
        verifyTerminal(paths, files, journal, limit, "verified");
        recheckSource(paths, marker, plan, mapping, mappingDigest);
        journal.transition("verified");
        return { phase: "verified", digest: journal.receipt("verified") };
      } catch {
        return { phase: "recovery_required", digest: journal.receipt("recovery_required") };
      }
    } finally { journal.close(); }
  } finally { unlock(); }
}
