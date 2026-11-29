import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { createRuntimeCapabilities, type PlatformCapabilitySnapshot, type RuntimeFeatureInputs, type RuntimeCapabilitiesOptions } from "./capabilities.ts";
import type { RuntimeConfiguration } from "./runtime-config.ts";

const settings = { validBrand: true, monthlyUsd: 20, hasPrices: true, desktopModelsReady: true, hostedAdapterReady: true, hostedModelsReady: false };
const platformSnapshot: PlatformCapabilitySnapshot = {
  bindingId: "binding-a", workspaceId: "workspace-a", publicOrigin: "https://acme.example.test", revision: 2, expiresAt: 1200,
  features: ["branding", "budgets", "pricing", "hostedAccess", "managedModels", "fleet"],
};
const hosted = {
  mode: "hostedWorkspace",
  hosted: { admin: new URL("https://admin.example.test"), tenant: new URL(platformSnapshot.publicOrigin), workspace: "acme", portalMembership: true },
  binding: { bindingId: platformSnapshot.bindingId, workspaceId: platformSnapshot.workspaceId },
} as const;
const evaluator = (configuration: RuntimeConfiguration, overrides: Partial<RuntimeFeatureInputs> = {}, snapshot: PlatformCapabilitySnapshot | null = null) =>
  createRuntimeCapabilities({ configuration, settings: () => ({ ...settings, ...overrides }), platformSnapshot: () => snapshot, now: () => 1000 });

describe("runtime capabilities", () => {
  it.each(["local", "selfHosted", "managedDesktop"] as const)("supports local product features in %s without granting shared access", (mode) => {
    const caps = evaluator({ mode }, {}, platformSnapshot);
    expect(caps.view()).toMatchObject({ mode, source: "local", revision: 0 });
    for (const feature of ["branding", "budgets", "pricing"] as const) expect(caps.enabled(feature)).toBe(true);
    expect(caps.enabled("managedModels")).toBe(mode === "managedDesktop");
    for (const feature of ["hostedAccess", "fleet"] as const) expect(caps.permits(feature)).toBe(false);
    expect(evaluator({ mode: "managedDesktop" }, { desktopModelsReady: false }).enabled("managedModels")).toBe(false);
  });

  it.each([0, NaN, Infinity, undefined])("keeps support independent from settings, including budget %s", (monthlyUsd) => {
    const readSettings = vi.fn(() => ({ ...settings, validBrand: false, monthlyUsd, hasPrices: false }));
    const caps = createRuntimeCapabilities({ configuration: { mode: "local" }, settings: readSettings, platformSnapshot: () => null, now: () => 1000 });
    expect(caps.permits("budgets")).toBe(true);
    expect(readSettings).not.toHaveBeenCalled();
    for (const feature of ["branding", "budgets", "pricing"] as const) expect(caps.view().features[feature]).toEqual({ available: true, active: false, reason: "unconfigured" });
    readSettings.mockReturnValue(settings);
    expect(caps.enabled("budgets")).toBe(true);
  });

  it("denies unbound, portal-disabled, missing, mismatched and expired snapshots", () => {
    expect(evaluator(hosted).permits("hostedAccess")).toBe(false);
    expect(evaluator({ ...hosted, binding: undefined }, {}, platformSnapshot).permits("hostedAccess")).toBe(false);
    expect(evaluator({ ...hosted, hosted: { ...hosted.hosted, portalMembership: false } }, {}, platformSnapshot).enabled("hostedAccess")).toBe(false);
    for (const patch of [{ bindingId: "other" }, { workspaceId: "other" }, { publicOrigin: "https://other.example.test" }, { revision: NaN }, { expiresAt: NaN }]) {
      expect(evaluator(hosted, {}, { ...platformSnapshot, ...patch }).permits("hostedAccess")).toBe(false);
    }
    expect(evaluator(hosted, {}, { ...platformSnapshot, expiresAt: 1000 }).view().features.hostedAccess).toEqual({ available: false, active: false, reason: "expired" });
  });

  it("requires hosted adapter readiness independently of a fresh grant, and never enables fleet", () => {
    const caps = evaluator(hosted, { hostedAdapterReady: false }, platformSnapshot);
    expect(caps.permits("hostedAccess")).toBe(true);
    expect(caps.enabled("hostedAccess")).toBe(false);
    expect(caps.view()).toMatchObject({ source: "platform", revision: 2, features: { hostedAccess: { reason: "unconfigured" } } });
    expect(evaluator(hosted, {}, platformSnapshot).enabled("hostedAccess")).toBe(true);
    expect(caps.enabled("fleet")).toBe(false);
    expect(evaluator(hosted, {}, { ...platformSnapshot, features: ["branding"] }).enabled("hostedAccess")).toBe(false);
    expect(evaluator({ mode: "invalid", requestedMode: "hostedWorkspace", error: "private configuration" }, {}, platformSnapshot).view()).toMatchObject({ mode: "hostedWorkspace", revision: 0, features: { branding: { available: false }, hostedAccess: { active: false } } });
  });
});

it("does not infer model readiness from a working hosted login adapter", () => {
  expect(evaluator(hosted, { hostedAdapterReady: true }, platformSnapshot).enabled("managedModels")).toBe(false);
  expect(evaluator(hosted, { hostedAdapterReady: false, hostedModelsReady: true }, platformSnapshot).enabled("managedModels")).toBe(true);
});

it("publishes only sanitized Cloud availability without hosted access or fleet", () => {
  const cloud = { mode: "cloudHome", cloud: {} } as RuntimeConfiguration;
  for (const cloudModels of ["connecting", "ready", "expired", "wallet_inactive"] as const) {
    const view = evaluator(cloud, { cloudModels }).view();
    expect(view.cloudModels).toBe(cloudModels);
    expect(view.features.managedModels.active).toBe(cloudModels === "ready");
    expect(view.features.hostedAccess.available).toBe(false); expect(view.features.fleet.available).toBe(false);
    expect(Object.keys(view)).toEqual(["mode", "source", "revision", "cloudModels", "features"]);
  }
});

describe("Cloud budget restriction", () => {
  type Configuration = RuntimeCapabilitiesOptions["configuration"];
  const cloud = { mode: "cloudHome", cloud: {} } as Configuration;
  const settings: RuntimeFeatureInputs = {
    validBrand: true, monthlyUsd: 0.01, hasPrices: true,
    desktopModelsReady: true, hostedAdapterReady: true, hostedModelsReady: true, cloudModels: "ready",
  };
  const grant: PlatformCapabilitySnapshot = {
    bindingId: "budget-binding", workspaceId: "budget-workspace", publicOrigin: "https://budget.example.test",
    revision: 2, expiresAt: 2000, features: ["budgets", "managedModels", "hostedAccess"],
  };
  const hosted: Configuration = {
    mode: "hostedWorkspace", binding: { bindingId: grant.bindingId, workspaceId: grant.workspaceId },
    hosted: { admin: new URL("https://platform.example.test"), tenant: new URL(grant.publicOrigin), workspace: "budget", portalMembership: true },
  };
  const make = (configuration: Configuration, overrides: Partial<RuntimeFeatureInputs> = {}, snapshot: PlatformCapabilitySnapshot | null = null) =>
    createRuntimeCapabilities({ configuration, settings: () => ({ ...settings, ...overrides }), platformSnapshot: () => snapshot, now: () => 1000 });
  const active = { available: true, active: true, reason: "available" };
  const unconfigured = { available: true, active: false, reason: "unconfigured" };
  const unavailable = { available: false, active: false, reason: "unavailable" };

  it("Cloud home activates a configured positive finite monthly restriction", () => {
    for (const monthlyUsd of [0.01, 1, 250]) {
      const caps = make(cloud, { monthlyUsd });
      assert.equal(caps.permits("budgets"), true);
      assert.equal(caps.enabled("budgets"), true);
      assert.deepEqual(caps.view().features.budgets, active);
    }
  });

  it("Cloud home leaves absent and invalid monthly restrictions inactive", () => {
    for (const monthlyUsd of [undefined, 0, -1, NaN, Infinity, -Infinity]) {
      const caps = make(cloud, { monthlyUsd });
      assert.equal(caps.permits("budgets"), true);
      assert.equal(caps.enabled("budgets"), false);
      assert.deepEqual(caps.view().features.budgets, unconfigured);
    }
  });

  it("Cloud budget support does not read settings or platform entitlement", () => {
    const caps = createRuntimeCapabilities({ configuration: cloud,
      settings: () => { throw new Error("Support must not depend on settings"); },
      platformSnapshot: () => { throw new Error("Cloud local cap must not require a hosted grant"); },
      now: () => 1000,
    });
    assert.equal(caps.permits("budgets"), true);
  });

  it("Cloud model readiness and expiry cannot lift its configured spend restriction", () => {
    for (const cloudModels of ["unconfigured", "connecting", "ready", "expired", "wallet_inactive", "pending", "unavailable"] as const) {
      const caps = make(cloud, { cloudModels });
      assert.equal(caps.enabled("budgets"), true);
      assert.deepEqual(caps.view().features.budgets, active);
      assert.equal(caps.permits("managedModels"), cloudModels === "ready");
      assert.equal(caps.enabled("managedModels"), cloudModels === "ready");
      assert.equal(caps.view().features.managedModels.reason, cloudModels === "ready" ? "available" : cloudModels === "expired" ? "expired" : "unavailable");
    }
  });

  it("A Cloud budget grants no branding, pricing, hosted access or Fleet access", () => {
    for (const monthlyUsd of [undefined, 0.01]) {
      const caps = make(cloud, { monthlyUsd }, grant);
      for (const feature of ["branding", "pricing", "hostedAccess", "fleet"] as const) {
        assert.equal(caps.permits(feature), false);
        assert.equal(caps.enabled(feature), false);
        assert.deepEqual(caps.view().features[feature], unavailable);
      }
      assert.equal(caps.view().mode, "cloudHome");
      assert.equal(caps.view().source, "local");
      assert.equal(caps.view().revision, 0);
    }
  });

  it("Standalone and managed desktop capability decisions remain unchanged", () => {
    for (const mode of ["local", "selfHosted", "managedDesktop"] as const) {
      const caps = make({ mode }, {}, grant);
      for (const feature of ["branding", "budgets", "pricing"] as const) assert.deepEqual(caps.view().features[feature], active);
      assert.deepEqual(caps.view().features.managedModels, mode === "managedDesktop" ? active : unavailable);
      for (const feature of ["hostedAccess", "fleet"] as const) assert.deepEqual(caps.view().features[feature], unavailable);
    }
  });

  it("Hosted budgets still require a matching unexpired grant and a configured amount", () => {
    assert.deepEqual(make(hosted).view().features.budgets, unavailable);
    assert.deepEqual(make(hosted, {}, grant).view().features.budgets, active);
    assert.deepEqual(make(hosted, { monthlyUsd: 0 }, grant).view().features.budgets, unconfigured);
    assert.deepEqual(make(hosted, {}, { ...grant, features: ["managedModels", "hostedAccess"] }).view().features.budgets,
      { available: false, active: false, reason: "disabled" });
    assert.deepEqual(make(hosted, {}, { ...grant, expiresAt: 1000 }).view().features.budgets,
      { available: false, active: false, reason: "expired" });
    assert.deepEqual(make(hosted, {}, { ...grant, bindingId: "different" }).view().features.budgets, unavailable);
    assert.deepEqual(make(hosted, {}, { ...grant, workspaceId: "different" }).view().features.budgets, unavailable);
    assert.deepEqual(make(hosted, {}, { ...grant, publicOrigin: "https://other.example.test" }).view().features.budgets, unavailable);
    const view = make(hosted, {}, grant).view();
    assert.deepEqual(view.features.managedModels, active);
    assert.deepEqual(view.features.hostedAccess, active);
    assert.deepEqual(view.features.fleet, unavailable);
  });

  it("Invalid runtime configuration never enables a saved budget", () => {
    const view = make({ mode: "invalid", requestedMode: "cloudHome", error: "Invalid identity" }, {}, grant).view();
    for (const feature of Object.values(view.features)) assert.deepEqual(feature, unavailable);
  });
});
