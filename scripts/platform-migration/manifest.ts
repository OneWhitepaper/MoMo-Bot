import { join } from "node:path";
import { z } from "zod";
import { brandSchema } from "../../server/brand.ts";
import { parseStoredConfig } from "../../server/config.ts";
import { parseFleetRegistryV2 } from "../../server/fleet-registry.ts";
import { readRuntimeConfiguration } from "../../server/platform/runtime-config.ts";
import { parseJson } from "../../server/schema.ts";
import { isUsageRow } from "../../server/usage-ledger.ts";
import { parseRuntimeSettings } from "../../packages/platform-contracts/src/runtime-settings.ts";
import { FileError, inspectFile, names, privateDirectory, readBoundFile, sha256, stable, verifyDirectory } from "./files.ts";

export const rootMarker = ".momo-migration-root.json";
const uuid = z.uuid().refine(value => value === value.toLowerCase());
const rootSchema = z.strictObject({ version: z.literal(1), id: uuid });
const aliasFields = ["MOMO_PLATFORM_ORIGIN", "OMB_ADMIN_URL", "MOMO_WORKSPACE_SLUG", "OMB_ADMIN_WORKSPACE", "MOMO_WORKSPACE_ID", "MOMO_WORKSPACE_MEMBERSHIP", "OMB_ADMIN_MEMBERSHIP", "MOMO_PUBLIC_ORIGIN", "OMB_PUBLIC_URL", "OMB_SHARED_WORKSPACE_FULL_ACCESS"] as const;
const mappingSchema = z.strictObject({
  version: z.literal(1), operationId: uuid, sourceId: uuid, targetId: uuid,
  mode: z.enum(["local", "selfHosted", "managedDesktop", "hostedWorkspace", "cloudHome"]),
  runtimeAliases: z.partialRecord(z.enum(aliasFields), z.string().max(300)).optional(),
  limits: z.strictObject({ maxFiles: z.int().positive().max(10_000), maxFileBytes: z.int().positive().max(512 * 1024 * 1024), maxTotalBytes: z.int().positive().max(8 * 1024 * 1024 * 1024) }),
}).refine(value => new Set([value.operationId, value.sourceId, value.targetId]).size === 3);

export type Mapping = z.output<typeof mappingSchema>;
type Action = "preserve" | "omit" | "requires_reenrollment";
type UsageConflict = "invalid_usage_row" | "usage_month_mismatch" | "unterminated_usage_row" | "limit_exceeded";
type ConflictCode = FileError["code"] | UsageConflict | "invalid_settings" | "unclassified_entry" | "invalid_runtime_aliases" | "fleet_import_required";
type Entry = { path: string; action: Action; digest: string | null };
type Conflict = { path: string; code: ConflictCode };
type RequiredAction = "desktop_reenrollment" | "runtime_binding" | "hosted_signin" | "verified_identity_mapping";

const recognized = new Map<string, Action>([
  ["config.json", "preserve"], ["brand.json", "preserve"], ["fleet.json", "preserve"], ["sessions.json", "omit"], [".env", "omit"],
  ["company-connection.bin", "requires_reenrollment"], ["company-library.bin", "requires_reenrollment"], ["company-backup-schedule.bin", "requires_reenrollment"],
]);
const usageMonth = /^([0-9]{4}-(?:0[1-9]|1[0-2]))\.jsonl$/;
const utcTime = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.[0-9]{1,3})?(?:Z|\+00:00)$/;
const maxUsageRowBytes = 8 * 1024 * 1024;
const structured = new Set(["config.json", "brand.json", "fleet.json", "usage/alerts.json"]);
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const json = (buffer: Buffer) => parseJson(utf8.decode(buffer));
const ordered = (left: { path: string }, right: { path: string }) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

export function readMapping(path: string): { value: Mapping; digest: string } {
  const { digest, data } = readBoundFile(path, 16_384, true);
  return { value: mappingSchema.parse(json(data)), digest };
}

export function readMigrationRoot(root: string): { id: string; digest: string } {
  const { digest, data } = readBoundFile(join(root, rootMarker), 1024, true);
  return { id: rootSchema.parse(json(data)).id, digest };
}

function validateSettings(path: string, data: Buffer, mode: Mapping["mode"]): ConflictCode | null {
  try {
    const value = path === "config.json" ? json(data) : JSON.parse(utf8.decode(data)) as ReturnType<typeof parseJson>;
    if (path === "config.json") {
      if (!value || typeof value !== "object" || Array.isArray(value)) return "invalid_settings";
      parseStoredConfig(value);
      if (Object.hasOwn(value, "licenseKey") || Object.hasOwn(value, "issuerPrivateKey")) return "invalid_settings";
      if (mode === "hostedWorkspace") parseRuntimeSettings({ budgets: value.budgets, billing: value.billing });
    } else if (path === "brand.json") {
      brandSchema.parse(value);
      if (mode === "hostedWorkspace") parseRuntimeSettings({ brand: value });
    } else if (path === "fleet.json") {
      if (typeof value === "object" && value && "version" in value && value.version === 1) return "fleet_import_required";
      parseFleetRegistryV2(data.toString("utf8"));
      return "fleet_import_required";
    } else {
      z.object({ month: z.string().regex(/^[0-9]{4}-(?:0[1-9]|1[0-2])$/), monthlyUsd: z.number().nonnegative(), warn: z.literal(true).optional(), cap: z.literal(true).optional() }).parse(value);
    }
    return null;
  } catch { return "invalid_settings"; }
}

function validateUsageRow(line: Buffer, month: string): UsageConflict | null {
  if (line.length === 0 || (line.length === 1 && line[0] === 13)) return null;
  try {
    const value: unknown = JSON.parse(utf8.decode(line));
    if (!isUsageRow(value)) return "invalid_usage_row";
    const clock = utcTime.exec(value.at)?.[1];
    const timestamp = new Date(value.at);
    if (!clock || !Number.isFinite(timestamp.getTime()) || timestamp.toISOString().slice(0, 19) !== clock) return "invalid_usage_row";
    return clock.startsWith(month) ? null : "usage_month_mismatch";
  } catch { return "invalid_usage_row"; }
}

function inspectUsage(month: string) {
  let issue: UsageConflict | null = null;
  let length = 0;
  const parts: Buffer[] = [];
  return {
    onChunk(chunk: Buffer) {
      if (issue) return;
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
        length += part.length;
        if (length > maxUsageRowBytes) { issue = "limit_exceeded"; return; }
        if (newline === -1) { parts.push(Buffer.from(part)); break; }
        const line = parts.length === 0 ? part : Buffer.concat([...parts, part], length);
        parts.length = 0;
        length = 0;
        issue = validateUsageRow(line, month);
        if (issue) return;
        start = newline + 1;
      }
    },
    conflict: (): UsageConflict | null => issue ?? (length === 0 ? null : "unterminated_usage_row"),
  };
}

function checkRuntime(mapping: Mapping): boolean {
  const aliases = mapping.runtimeAliases ?? {};
  const inputs = { ...aliases, ...(mapping.mode === "managedDesktop" ? { OMB_DESKTOP_PARENT: "1" } : {}) };
  const config = readRuntimeConfiguration(inputs);
  if (config.mode === "invalid") return false;
  if (mapping.mode === "cloudHome") return config.mode === "local" || config.mode === "selfHosted";
  if (mapping.mode === "selfHosted" && config.mode === "local") return true;
  return config.mode === mapping.mode;
}

function requiredActions(mapping: Mapping, entries: Entry[]): RequiredAction[] {
  const actions: RequiredAction[] = [];
  if (mapping.mode === "managedDesktop" || entries.some(entry => entry.action === "requires_reenrollment")) actions.push("desktop_reenrollment");
  if (mapping.mode === "hostedWorkspace") actions.push("hosted_signin");
  if (mapping.mode === "hostedWorkspace" || mapping.mode === "cloudHome") actions.push("runtime_binding");
  if (mapping.mode === "hostedWorkspace" || mapping.mode === "cloudHome" || entries.some(entry => entry.path === "fleet.json")) actions.push("verified_identity_mapping");
  return actions;
}

export function planMigration(source: string, target: string, mapping: Mapping, mappingDigest: string): MigrationPlan {
  const sourceDirectory = privateDirectory(source), targetDirectory = privateDirectory(target);
  if (sourceDirectory.dev === targetDirectory.dev && sourceDirectory.ino === targetDirectory.ino) throw new FileError("unsafe_entry");
  const targetIdentity = readMigrationRoot(target);
  const targetNames = names(target, 2);
  if (targetNames.length !== 1 || targetNames[0] !== rootMarker) throw new FileError("unsafe_entry");
  const plan = planSource(source, sourceDirectory, targetIdentity, mapping, mappingDigest);
  try {
    verifyDirectory(target, targetDirectory);
    if (readMigrationRoot(target).digest !== targetIdentity.digest) throw new FileError("source_changed");
  } catch (error) {
    plan.conflicts.push({ path: "target", code: fileConflict(error) });
    plan.conflicts.sort(ordered);
  }
  return plan;
}

type RootIdentity = ReturnType<typeof readMigrationRoot>;

export function planAgainstTargetIdentity(source: string, targetIdentity: RootIdentity, mapping: Mapping, mappingDigest: string) {
  return planSource(source, privateDirectory(source), targetIdentity, mapping, mappingDigest);
}

export type MigrationPlan = ReturnType<typeof planAgainstTargetIdentity>;
const fileConflict = (error: unknown) => error instanceof FileError ? error.code : "unsafe_entry";

function planSource(source: string, sourceDirectory: ReturnType<typeof privateDirectory>, targetIdentity: RootIdentity, mapping: Mapping, mappingDigest: string) {
  const from = readMigrationRoot(source);
  if (from.id !== mapping.sourceId || targetIdentity.id !== mapping.targetId) throw new FileError("unsafe_entry");
  const entries: Entry[] = [], conflicts: Conflict[] = [];
  const observed: Array<{ path: string; stat: ReturnType<typeof inspectFile>; digest: string | null }> = [];
  const directories = new Map([[source, sourceDirectory]]);
  let remainingFiles = mapping.limits.maxFiles, remainingBytes = mapping.limits.maxTotalBytes;
  const conflict = (path: string, code: ConflictCode) => {
    if (!conflicts.some(item => item.path === path && item.code === code)) conflicts.push({ path, code });
  };
  const guarded = (path: string, action: () => void) => {
    try { action(); }
    catch (error) { conflict(path, fileConflict(error)); }
  };
  function files(directory: string, scope: string, extra: number): string[] {
    let result: string[] = [];
    guarded(scope, () => { result = names(directory, remainingFiles + extra); });
    return result;
  }
  function collect(path: string, action: Action, month?: string) {
    guarded(path, () => {
      const file = join(source, path);
      const stat = inspectFile(file);
      const byteLimit = Math.min(remainingBytes, mapping.limits.maxFileBytes, structured.has(path) ? 8 * 1024 * 1024 : Number.MAX_SAFE_INTEGER);
      if (stat.size > BigInt(byteLimit)) throw new FileError("limit_exceeded");
      remainingBytes -= Number(stat.size);
      if (action !== "preserve") {
        entries.push({ path, action, digest: null });
        observed.push({ path, stat, digest: null });
        return;
      }
      const usage = month === undefined ? null : inspectUsage(month);
      const { digest, data } = readBoundFile(file, byteLimit, structured.has(path), stat, { onChunk: usage?.onChunk });
      entries.push({ path, action, digest });
      observed.push({ path, stat, digest });
      const issue = usage ? usage.conflict() : validateSettings(path, data, mapping.mode);
      if (issue) conflict(path, issue);
    });
  }
  const sourceNames = files(source, ".", 2);
  for (const path of sourceNames) {
    if (path === rootMarker || path === "usage") continue;
    if (remainingFiles-- <= 0) { conflict(".", "limit_exceeded"); break; }
    const action = recognized.get(path);
    if (action) collect(path, action);
    else conflict(".", "unclassified_entry");
  }
  if (sourceNames.includes("usage") && remainingFiles >= 0) {
    const directory = join(source, "usage");
    guarded("usage", () => {
      directories.set(directory, privateDirectory(directory));
      for (const file of files(directory, "usage", 0)) {
        remainingFiles--;
        const month = usageMonth.exec(file)?.[1];
        if (month || file === "alerts.json") collect(`usage/${file}`, "preserve", month);
        else conflict("usage", "unclassified_entry");
      }
    });
  }
  for (const { path, stat, digest } of observed) guarded(path, () => {
    const file = join(source, path);
    if (!stable(stat, inspectFile(file))) throw new FileError("source_changed");
    if (digest !== null && digest !== readBoundFile(file, Number(stat.size), false, stat).digest) throw new FileError("source_changed");
  });
  for (const [path, stat] of directories) guarded(path === source ? "." : "usage", () => verifyDirectory(path, stat));
  guarded(".", () => { if (readMigrationRoot(source).digest !== from.digest) throw new FileError("source_changed"); });
  if (!checkRuntime(mapping)) conflict("runtime", "invalid_runtime_aliases");

  entries.sort(ordered);
  conflicts.sort(ordered);
  const sourceFingerprint = sha256(JSON.stringify([mappingDigest, from.digest, targetIdentity.digest, entries]));
  return { version: 1 as const, operationId: mapping.operationId, sourceId: mapping.sourceId, sourceFingerprint, targetId: mapping.targetId, entries, conflicts, requiredActions: requiredActions(mapping, entries) };
}
