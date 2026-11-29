import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeSnapshot, SettingsApplied } from "../../packages/platform-contracts/src/runtime-snapshot.ts";
import { assertWithinBudget, resetSpendCacheForTests } from "../spend.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { appendUsage } from "../usage-ledger.ts";
import { acceptRuntimeSnapshot, createRuntimeSettings, type RuntimeSnapshotBinding } from "./runtime-settings.ts";

const binding: RuntimeSnapshotBinding = {
  platformOrigin: "https://platform.example.test", publicOrigin: "https://workspace.example.test",
  workspaceSlug: "acme", workspaceId: "f9c06d2c-d93a-46e4-879c-c3bcb198b992", bindingId: "12ec68c8-3439-421e-b0a1-d04a2d0e13b1",
};
const model = { catalog: { anthropic: ["fixture-model"], openai: [], openrouter: ["test/model"] }, token: `omb_workspace_${"A".repeat(43)}` };
const start = Date.parse("2026-11-22T10:00:00Z");
function validRuntimeSnapshot(input: Partial<RuntimeSnapshot> = {}): RuntimeSnapshot {
  const { platformOrigin: _, ...identity } = binding;
  const expiresAt = input.expiresAt ?? start + 60_000;
  return {
    ...identity, version: 1, accessState: "running", settingsRevision: 3, revision: 4, issuedAt: start,
    expiresAt, applyReceipt: `${expiresAt}.${"B".repeat(42)}A`, features: ["branding", "budgets", "pricing", "hostedAccess", "managedModels"],
    brand: { name: "Fixture Workspace" }, budgets: { monthlyUsd: 1 }, billing: { currency: "CNY", prices: { "test/model": { inputPerMillion: 2, outputPerMillion: 8 } } },
    models: model, ...input,
  };
}

const directories: string[] = [];
afterEach(async () => { resetSpendCacheForTests(); for (const path of directories.splice(0)) await removeTempDir(path); });
const root = () => { const dir = mkdtempSync(join(tmpdir(), "momo-runtime-settings-")); directories.push(dir); return dir; };

it.each([
  { workspaceId: "114e1e49-acd1-47b8-b95e-441b3b1c58cd" }, { workspaceSlug: "other" }, { publicOrigin: `${binding.publicOrigin}/` },
  { bindingId: "79b29b93-31bc-4437-bc5e-dae1272c41ee" }, { issuedAt: start + 5_001 }, { expiresAt: start }, { expiresAt: start + 60_001 },
  { revision: Number.MAX_SAFE_INTEGER + 1 }, { applyReceipt: "wrong receipt" }, { accessState: "suspended" },
  { brand: { name: "Fixture", logo: "https://name:pass@example.test/logo" } }, { budgets: { monthlyUsd: -1 } },
  { billing: { prices: JSON.parse('{"__proto__":{"inputPerMillion":1,"outputPerMillion":2}}') } },
  { features: ["branding", "branding"] }, { features: ["branding", "fleet"] }, { features: ["budgets"] },
  { models: { ...model, token: `sk-${"A".repeat(43)}` } }, { models: { ...model, catalog: { ...model.catalog, openai: ["unassigned,*"] } } },
  { extra: true }, { billing: undefined },
])("rejects a malformed or mismatched response %#", patch => {
  expect(acceptRuntimeSnapshot(binding, { ...validRuntimeSnapshot(), ...patch }, start).ok).toBe(false);
});

it("accepts the exact bound snapshot and its slash-bearing assigned model IDs", () => {
  expect(acceptRuntimeSnapshot(binding, validRuntimeSnapshot(), start)).toMatchObject({ ok: true, snapshot: { workspaceId: binding.workspaceId, models: model } });
});

describe("applied settings and authorization leases", () => {
  let now = start;
  function setup() {
    now = start;
    const dataDir = root(), cachePath = join(dataDir, "platform-runtime-settings.json");
    const settings = () => createRuntimeSettings({ binding, cachePath, now: () => now });
    return { cachePath, dataDir, settings, state: settings() };
  }

  it("installs only a newer issuance with matching same-generation content", () => {
    const { state, settings } = setup();
    expect(state.install(validRuntimeSnapshot())).toMatchObject({ snapshotRevision: 4 });
    expect(state.install(validRuntimeSnapshot({ revision: 3, issuedAt: start + 1 }))).toBeNull();
    expect(state.install(validRuntimeSnapshot({ issuedAt: start + 1, brand: { name: "Different" } }))).toBeNull();
    expect(state.install(validRuntimeSnapshot({ issuedAt: start + 1, models: { ...model, token: `omb_workspace_${"C".repeat(42)}A` } }))).toBeNull();
    expect(state.install(validRuntimeSnapshot())).toBeNull();
    state.disconnected();
    expect(state.live()).toBeNull();
    expect(state.install(validRuntimeSnapshot({ issuedAt: start + 1, features: [...validRuntimeSnapshot().features].reverse() }))).not.toBeNull();
    expect(state.live()?.issuedAt).toBe(start + 1);
    const restarted = settings();
    expect(restarted.live()).toBeNull();
    expect(restarted.install(validRuntimeSnapshot())).toBeNull();
    expect(restarted.install(validRuntimeSnapshot({ issuedAt: start + 2, brand: { name: "Other" } }))).toBeNull();
    expect(restarted.install(validRuntimeSnapshot({ issuedAt: start + 2 }))).not.toBeNull();
  });

  it("keeps enforcing an applied budget after live authorization expires and across restart", async () => {
    const { dataDir, cachePath, state, settings } = setup();
    const snapshot = validRuntimeSnapshot();
    expect(state.install(snapshot)?.installed).toEqual({ branding: "configured", budget: "configured", pricing: "configured" });
    expect(state.live()?.models).toEqual(model);
    await appendUsage(dataDir, { at: new Date(start).toISOString(), botId: "b", botName: "Fixture", threadId: "t", instanceId: "claude",
      driverKind: "claudeAgent", model: "fixture-model", input: 1, output: 1, costUsd: 1.5, trigger: { kind: "owner" } });
    now = snapshot.expiresAt;
    expect(state.live()).toBeNull();
    expect(settings().live()).toBeNull();
    for (const runtime of [state, settings()]) {
      expect(() => assertWithinBudget(runtime.settings(), dataDir, new Date(now), true)).toThrow(expect.objectContaining({ code: "spend_cap" }));
      expect(runtime.settings()).toMatchObject({ brand: snapshot.brand, billing: snapshot.billing });
    }
    expect(statSync(cachePath).mode & 0o777).toBe(0o600);
    const contents = readFileSync(cachePath, "utf8");
    expect(contents).not.toContain(model.token);
    expect(contents).not.toContain(snapshot.applyReceipt);
    expect(JSON.parse(contents)).not.toHaveProperty("features");
  });

  it("retains a restrictive cap when omitted or ungranted, and removes it only when set to zero", () => {
    const { state } = setup();
    state.install(validRuntimeSnapshot());
    const install = (revision: number, update: Partial<RuntimeSnapshot>) => {
      now += 10;
      return state.install(validRuntimeSnapshot({ revision, settingsRevision: revision, issuedAt: now, ...update }))?.installed;
    };
    expect(install(5, { features: [], budgets: {}, brand: null, billing: {}, models: null })).toEqual({ branding: "retained", budget: "retained", pricing: "retained" });
    expect(state.live()?.models).toBeNull();
    expect(install(6, { budgets: {}, models: null })?.budget).toBe("retained");
    expect(state.settings().budgets.monthlyUsd).toBe(1);
    expect(install(7, { budgets: { monthlyUsd: 0 }, models: null })?.budget).toBe("off");
    expect(state.settings().budgets.monthlyUsd).toBe(0);
  });

  it("never installs from a different workspace cache or through a symlink", () => {
    const { cachePath, state, dataDir } = setup();
    state.install(validRuntimeSnapshot());
    for (const wrong of [{ workspaceSlug: "other" }, { bindingId: "5304a5de-f179-46f5-8549-3d99e2004301" }, { platformOrigin: "https://different.example.test" }]) {
      expect(createRuntimeSettings({ binding: { ...binding, ...wrong }, cachePath, now: () => now }).settings().budgets).toEqual({});
    }
    const linked = join(dataDir, "link.json"); symlinkSync(cachePath, linked);
    expect(createRuntimeSettings({ binding, cachePath: linked, now: () => now }).settings().budgets).toEqual({});
    writeFileSync(cachePath, JSON.stringify({ ...JSON.parse(readFileSync(cachePath, "utf8")), applyReceipt: validRuntimeSnapshot().applyReceipt }), { mode: 0o600 });
    expect(createRuntimeSettings({ binding, cachePath, now: () => now }).settings().budgets).toEqual({});
  });

  it("preserves durable settings when a replacement expires before it can be published", () => {
    const dataDir = root(), cachePath = join(dataDir, "platform-runtime-settings.json");
    const issuedAt = start + 10, expiresAt = issuedAt + 1;
    let sawStagedReplacement = false;
    const state = createRuntimeSettings({ binding, cachePath, now: () => {
      if (readdirSync(dataDir).some(name => name.endsWith(".tmp") &&
          JSON.parse(readFileSync(join(dataDir, name), "utf8")).settings.budgets.monthlyUsd === 0)) {
        sawStagedReplacement = true;
        return expiresAt;
      }
      return issuedAt;
    } });
    expect(state.install(validRuntimeSnapshot({ budgets: { monthlyUsd: 2 } }))).not.toBeNull();
    const prior = readFileSync(cachePath, "utf8");
    const next = validRuntimeSnapshot({ revision: 5, settingsRevision: 4, issuedAt, expiresAt, budgets: { monthlyUsd: 0 } });
    expect(state.install(next)).toBeNull();
    expect(sawStagedReplacement).toBe(true);
    expect(state.settings().budgets.monthlyUsd).toBe(2);
    expect(readFileSync(cachePath, "utf8")).toBe(prior);
    const restarted = createRuntimeSettings({ binding, cachePath, now: () => expiresAt });
    expect(restarted.settings().budgets.monthlyUsd).toBe(2);
    expect(restarted.live()).toBeNull();
  });

  it("restores the previous settings if the lease expires while synchronizing the published file", () => {
    const dataDir = root(), cachePath = join(dataDir, "platform-runtime-settings.json");
    const issuedAt = start + 10, expiresAt = issuedAt + 1;
    const state = createRuntimeSettings({ binding, cachePath, now: () => {
      const cache = readdirSync(dataDir).includes("platform-runtime-settings.json") ? JSON.parse(readFileSync(cachePath, "utf8")) : null;
      return cache?.settings.budgets.monthlyUsd === 0 ? expiresAt : issuedAt;
    } });
    expect(state.install(validRuntimeSnapshot({ budgets: { monthlyUsd: 2 } }))).not.toBeNull();
    const prior = readFileSync(cachePath, "utf8");
    const next = validRuntimeSnapshot({ revision: 5, settingsRevision: 4, issuedAt, expiresAt, budgets: { monthlyUsd: 0 } });
    expect(state.install(next)).toBeNull();
    expect(state.settings().budgets.monthlyUsd).toBe(2);
    expect(readFileSync(cachePath, "utf8")).toBe(prior);
    expect(readdirSync(dataDir)).toEqual(["platform-runtime-settings.json"]);
    expect(createRuntimeSettings({ binding, cachePath, now: () => expiresAt }).settings().budgets.monthlyUsd).toBe(2);
  });

  it("reports the revision of the price table through expiry, a heartbeat, withdrawal, and restart", () => {
    const { state, settings } = setup();
    const original = validRuntimeSnapshot();
    const applied = { prices: original.billing.prices, currency: "CNY", appliedSettingsRevision: 3 };
    expect(state.appliedPricing()).toEqual({ prices: null, currency: "USD", appliedSettingsRevision: null, pricingSync: "unset" });
    expect(state.install(original)).not.toBeNull();
    expect(state.appliedPricing()).toEqual({ ...applied, pricingSync: "fresh" });
    now = original.expiresAt;
    expect(state.appliedPricing()).toEqual({ ...applied, pricingSync: "retained" });
    expect(settings().appliedPricing()).toEqual({ ...applied, pricingSync: "retained" });
    expect(state.install(validRuntimeSnapshot({ issuedAt: now, expiresAt: now + 30_000 }))).not.toBeNull();
    expect(state.appliedPricing()).toEqual({ ...applied, pricingSync: "fresh" });
    now++;
    const update = { revision: 5, settingsRevision: 4, issuedAt: now, expiresAt: now + 30_000 };
    expect(state.install(validRuntimeSnapshot({ ...update, features: original.features.filter(f => f !== "pricing"), billing: {} }))?.installed.pricing).toBe("retained");
    expect(state.appliedPricing()).toEqual({ ...applied, pricingSync: "retained" });
    expect(settings().appliedPricing()).toEqual({ ...applied, pricingSync: "retained" });
    now++;
    expect(state.install(validRuntimeSnapshot({ ...update, revision: 6, settingsRevision: 5, issuedAt: now, billing: { currency: "EUR", prices: {} } }))?.installed.pricing).toBe("unset");
    const withoutPrices = { prices: null, currency: "EUR", appliedSettingsRevision: null, pricingSync: "unset" };
    expect(state.appliedPricing()).toEqual(withoutPrices);
    expect(settings().appliedPricing()).toEqual(withoutPrices);
  });

  it("loads prices from an older cache without assigning them a source revision", () => {
    const { state, cachePath, settings } = setup();
    const original = validRuntimeSnapshot();
    expect(state.install(original)).not.toBeNull();
    const legacy = JSON.parse(readFileSync(cachePath, "utf8"));
    delete legacy.pricingSettingsRevision;
    writeFileSync(cachePath, JSON.stringify(legacy), { mode: 0o600 });
    const restarted = settings();
    const retained = { prices: original.billing.prices, currency: "CNY", appliedSettingsRevision: null, pricingSync: "retained" };
    expect(restarted.appliedPricing()).toEqual(retained);
    now++;
    expect(restarted.install(validRuntimeSnapshot({ issuedAt: now, revision: 5, settingsRevision: 4,
      features: original.features.filter(f => f !== "pricing"), billing: {} }))).not.toBeNull();
    expect(restarted.appliedPricing()).toEqual(retained);
    expect(settings().appliedPricing()).toEqual(retained);
  });

  it("does not publish settings or attest when the atomic cache write fails", () => {
    const { cachePath, state } = setup();
    mkdirSync(cachePath);
    expect(state.install(validRuntimeSnapshot())).toBeNull();
    expect(state.live()).toBeNull();
    expect(state.settings().budgets).toEqual({});
  });

  it("attests only the transient receipt and installed decisions", () => {
    const { state } = setup();
    const snapshot = validRuntimeSnapshot();
    const ack: SettingsApplied = {
      version: 1, snapshotRevision: snapshot.revision, settingsRevision: snapshot.settingsRevision, issuedAt: snapshot.issuedAt,
      receipt: snapshot.applyReceipt, installed: { branding: "configured", budget: "configured", pricing: "configured" },
    };
    expect(state.install(snapshot)).toEqual(ack);
  });
});
