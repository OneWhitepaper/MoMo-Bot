import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { parseRuntimeSettings, type RuntimeSettings } from "../../packages/platform-contracts/src/runtime-settings.ts";
import type { RuntimeSnapshot, SettingsApplied } from "../../packages/platform-contracts/src/runtime-snapshot.ts";
import { renameWithRetry, writeFileAtomic } from "../atomic.ts";
import { timeBlocking } from "../perf/loop-stalls.ts";

export const runtimeSettingsLimit = 512 * 1024;
export const runtimeTokenPattern = /^momo_runtime_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
export const workspaceUuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const featureNames = ["branding", "budgets", "pricing", "hostedAccess", "managedModels"] as const;
const exactHttpsOrigin = (input: string) => input.startsWith("https://") && URL.parse(input)?.origin === input;
const uuid = z.string().regex(workspaceUuidPattern);
const identityFields = {
  workspaceId: uuid, bindingId: uuid,
  workspaceSlug: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  publicOrigin: z.string().max(2048).refine(exactHttpsOrigin),
};
const bindingSchema = z.strictObject({ ...identityFields, platformOrigin: z.string().max(2048).refine(exactHttpsOrigin) });
export type RuntimeSnapshotBinding = z.output<typeof bindingSchema>;
const requiredValue = z.unknown().refine(value => value !== undefined);
const settingsFields = { brand: requiredValue, budgets: requiredValue, billing: requiredValue };
const modelName = z.string().min(1).refine(value => Buffer.byteLength(value) <= 255 && value === value.trim() && !/[\p{Cc},*]/u.test(value));
const modelList = z.array(modelName).max(50).refine(models => new Set(models).size === models.length).transform(models => models.sort());
const modelCatalog = z.strictObject({ anthropic: modelList, openai: modelList, openrouter: modelList })
  .refine(catalog => { const count = new Set(Object.values(catalog).flat()).size; return count > 0 && count <= 50; });
const deliveredMetadata = {
  version: z.literal(1),
  revision: z.number().int().positive(), settingsRevision: z.number().int().nonnegative(), issuedAt: z.number().int().positive(),
};
const snapshotSchema = z.strictObject({
  ...identityFields, ...settingsFields, ...deliveredMetadata,
  accessState: z.enum(["registered", "provisioning", "running"]),
  expiresAt: z.number().int().positive(), applyReceipt: z.string().regex(/^[1-9]\d{0,15}\.[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/),
  features: z.array(z.enum(featureNames)).max(featureNames.length).refine(values => new Set(values).size === values.length).transform(values => values.sort()),
  models: z.strictObject({ catalog: modelCatalog, token: z.string().regex(/^omb_workspace_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/) }).nullable(),
});
const cacheSchema = z.strictObject({
  ...deliveredMetadata, binding: bindingSchema,
  pricingSettingsRevision: z.number().int().nonnegative().nullable().optional(),
  settings: z.strictObject(settingsFields), contentHash: z.string().regex(/^[0-9a-f]{64}$/),
}).refine(value => value.pricingSettingsRevision == null || value.pricingSettingsRevision <= value.settingsRevision);

function sameIdentity(left: Pick<RuntimeSnapshot, keyof typeof identityFields>, right: Pick<RuntimeSnapshot, keyof typeof identityFields>): boolean {
  return left.bindingId === right.bindingId && left.workspaceId === right.workspaceId &&
    left.workspaceSlug === right.workspaceSlug && left.publicOrigin === right.publicOrigin;
}

export function acceptRuntimeSnapshot(binding: RuntimeSnapshotBinding, input: unknown, now: number): { ok: true; snapshot: RuntimeSnapshot } | { ok: false; reason: string } {
  const parsed = snapshotSchema.safeParse(input);
  if (!parsed.success || !bindingSchema.safeParse(binding).success || !Number.isFinite(now)) return { ok: false, reason: "invalid_snapshot" };
  const { brand, budgets, billing, ...data } = parsed.data;
  if (!sameIdentity(binding, data)) return { ok: false, reason: "binding_mismatch" };
  if (data.issuedAt > now + 5_000 || data.expiresAt <= now || data.expiresAt <= data.issuedAt ||
      data.expiresAt - data.issuedAt > 60_000 || !data.applyReceipt.startsWith(`${data.expiresAt}.`)) return { ok: false, reason: "invalid_lease" };
  try {
    const settings = parseRuntimeSettings({ brand, budgets, billing });
    if ((!data.features.includes("branding") && settings.brand !== null) ||
        (!data.features.includes("budgets") && Object.keys(settings.budgets).length > 0) ||
        (!data.features.includes("pricing") && Object.keys(settings.billing).length > 0) ||
        (!data.features.includes("managedModels") && data.models !== null)) return { ok: false, reason: "invalid_projection" };
    return { ok: true, snapshot: { ...data, ...settings } };
  } catch {
    return { ok: false, reason: "invalid_settings" };
  }
}

export function readPrivateRuntimeFile(path: string, limit: number): string | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > limit || (process.getuid && stat.uid !== process.getuid()) ||
        (process.platform !== "win32" && (stat.mode & 0o177) !== 0)) return undefined;
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    for (let read; size <= limit && (read = readSync(descriptor, bytes, size, bytes.length - size, null)) > 0;) size += read;
    if (size > limit) return undefined;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
  } catch { return undefined; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
}

type Installed = SettingsApplied["installed"];
type LiveSnapshot = Omit<RuntimeSnapshot, "applyReceipt" | keyof RuntimeSettings>;
type Cache = z.output<typeof cacheSchema> & { settings: RuntimeSettings };
type AppliedPricing = {
  prices: NonNullable<RuntimeSettings["billing"]["prices"]> | null;
  currency: string;
  appliedSettingsRevision: number | null;
  pricingSync: "fresh" | "retained" | "unset";
};
const emptySettings = (): RuntimeSettings => ({ brand: null, budgets: {}, billing: {} });
const hasPrices = (billing: RuntimeSettings["billing"]) => Object.keys(billing.prices ?? {}).length > 0;

function appliedSettings(snapshot: RuntimeSnapshot, prior: RuntimeSettings): { settings: RuntimeSettings; installed: Installed } {
  const features = new Set(snapshot.features);
  const keepBrand = !features.has("branding"), keepPrices = !features.has("pricing");
  const keepBudget = !features.has("budgets") || (snapshot.budgets.monthlyUsd === undefined && (prior.budgets.monthlyUsd ?? 0) > 0);
  const brand = keepBrand ? prior.brand : snapshot.brand;
  const budgets = keepBudget ? prior.budgets : snapshot.budgets;
  const billing = keepPrices ? prior.billing : snapshot.billing;
  return {
    settings: { brand, budgets, billing },
    installed: {
      branding: brand ? keepBrand ? "retained" : "configured" : "default",
      budget: (budgets.monthlyUsd ?? 0) > 0 ? keepBudget ? "retained" : "configured" : "off",
      pricing: hasPrices(billing) ? keepPrices ? "retained" : "configured" : "unset",
    },
  };
}

function readCache(path: string, binding: RuntimeSnapshotBinding, now: number): Cache | undefined {
  try {
    const raw = readPrivateRuntimeFile(path, runtimeSettingsLimit);
    if (!raw) return undefined;
    const { settings, ...cache } = cacheSchema.parse(JSON.parse(raw));
    return sameIdentity(cache.binding, binding) && cache.binding.platformOrigin === binding.platformOrigin && cache.issuedAt <= now + 5_000
      ? { ...cache, settings: parseRuntimeSettings(settings) } : undefined;
  } catch { return undefined; }
}

function contentHash(snapshot: RuntimeSnapshot): string {
  return createHash("sha256").update(JSON.stringify([snapshot.settingsRevision, snapshot.accessState, snapshot.features,
    snapshot.brand, snapshot.budgets, snapshot.billing, snapshot.models?.catalog ?? null])).digest("hex");
}

function writeCache(path: string, data: Cache, prior: Cache | undefined, fresh: () => boolean): void {
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) > runtimeSettingsLimit) throw new Error("Runtime settings cache is too large");
  timeBlocking("saves", () => {
    const directory = process.platform !== "win32" ? openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY) : undefined;
    const staged = `${path}.${randomUUID()}.tmp`;
    let ownsStage = false;
    try {
      const file = openSync(staged, "wx", 0o600);
      ownsStage = true;
      try { writeFileSync(file, json); fsyncSync(file); } finally { closeSync(file); }
      renameWithRetry(staged, path, (from, to) => {
        // Only a fresh lease can publish a cache; every retry checks authorization immediately before rename.
        if (!fresh()) throw new Error("Runtime snapshot lease expired before installation");
        renameSync(from, to);
      });
      ownsStage = false;
      try {
        if (directory !== undefined) fsyncSync(directory);
        if (!fresh()) throw new Error("Runtime snapshot lease expired before installation");
      } catch (error) {
        if (prior) writeFileAtomic(path, JSON.stringify(prior), { mode: 0o600 });
        else unlinkSync(path);
        if (directory !== undefined) fsyncSync(directory);
        throw error;
      }
    } finally {
      if (ownsStage) try { unlinkSync(staged); } catch { /* ignore cleanup failure */ }
      if (directory !== undefined) closeSync(directory);
    }
  });
}

export function createRuntimeSettings(options: { binding: RuntimeSnapshotBinding; cachePath: string; now?: () => number }) {
  const { cachePath, now = Date.now } = options;
  const binding = bindingSchema.parse(options.binding);
  let last = readCache(cachePath, binding, now()), live: LiveSnapshot | null = null;
  let lastIssuanceModelToken: string | undefined;
  function accept(input: unknown): RuntimeSnapshot | null {
    const checked = acceptRuntimeSnapshot(binding, input, now());
    if (!checked.ok) return null;
    const snapshot = checked.snapshot, hash = contentHash(snapshot), modelToken = snapshot.models?.token;
    if (last && (snapshot.revision < last.revision || snapshot.settingsRevision < last.settingsRevision || snapshot.issuedAt <= last.issuedAt ||
        (snapshot.revision === last.revision && (hash !== last.contentHash || (lastIssuanceModelToken !== undefined && lastIssuanceModelToken !== modelToken))))) return null;
    return snapshot;
  }
  return {
    settings: (): RuntimeSettings => last?.settings ?? emptySettings(),
    appliedPricing(): AppliedPricing {
      const billing = last?.settings.billing ?? {}, currency = billing.currency ?? "USD";
      if (!hasPrices(billing)) return { prices: null, currency, appliedSettingsRevision: null, pricingSync: "unset" };
      return { prices: billing.prices!, currency, appliedSettingsRevision: last?.pricingSettingsRevision ?? null,
        pricingSync: live && live.expiresAt > now() && live.features.includes("pricing") ? "fresh" : "retained" };
    },
    live: () => live && live.expiresAt > now() ? live : null,
    leaseRemainingMs: () => live ? Math.max(0, live.expiresAt - now()) : 0,
    disconnected() { live = null; },
    accept,
    install(input: unknown): SettingsApplied | null {
      const checked = accept(input);
      if (!checked) return null;
      const { applyReceipt, brand: _, budgets: __, billing: ___, ...snapshot } = checked;
      const hash = contentHash(checked), modelToken = snapshot.models?.token;
      const { settings, installed } = appliedSettings(checked, last?.settings ?? emptySettings());
      const pricingSettingsRevision = installed.pricing === "configured" ? snapshot.settingsRevision
        : installed.pricing === "retained" ? last?.pricingSettingsRevision ?? null : null;
      const next: Cache = { version: 1, binding, revision: snapshot.revision, settingsRevision: snapshot.settingsRevision,
        issuedAt: snapshot.issuedAt, contentHash: hash, settings, pricingSettingsRevision };
      try { writeCache(cachePath, next, last, () => snapshot.expiresAt > now()); } catch { return null; }
      last = next;
      live = snapshot;
      lastIssuanceModelToken = modelToken;
      return { version: 1, snapshotRevision: next.revision, settingsRevision: next.settingsRevision,
        issuedAt: next.issuedAt, receipt: applyReceipt, installed };
    },
  };
}
