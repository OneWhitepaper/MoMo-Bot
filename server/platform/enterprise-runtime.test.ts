import { afterEach, describe, expect, it } from "vitest";
import { createRuntimeCapabilities, usesEnterpriseWorkspaceAccess } from "./capabilities.ts";
import { readRuntimeConfiguration, type RuntimeConfiguration } from "./runtime-config.ts";
import { entitled, loadEnterpriseLayer } from "../enterprise.ts";

const original = {
  OMB_ADMIN_URL: "https://admin.example.test",
  OMB_ADMIN_WORKSPACE: "acme",
  OMB_ADMIN_MEMBERSHIP: "portal",
  OMB_PUBLIC_URL: "https://acme.example.test",
};
const settings = () => ({ validBrand: true, monthlyUsd: 12, hasPrices: true, desktopModelsReady: true,
  hostedAdapterReady: true, hostedModelsReady: true, cloudModels: "ready" as const });

afterEach(async () => { await loadEnterpriseLayer({ dir: "/nonexistent-momo-enterprise-test", licenseKey: "" }); });

describe("original enterprise runtime source", () => {
  it("selects the original adapter only for complete original hosted identity", () => {
    expect(usesEnterpriseWorkspaceAccess(readRuntimeConfiguration(original), original)).toBe(true);
    for (const patch of [
      { OMB_ADMIN_URL: undefined }, { OMB_ADMIN_WORKSPACE: undefined }, { OMB_PUBLIC_URL: undefined },
      { MOMO_PLATFORM_ORIGIN: original.OMB_ADMIN_URL }, { MOMO_WORKSPACE_SLUG: "acme" },
      { MOMO_WORKSPACE_MEMBERSHIP: "portal" }, { MOMO_PUBLIC_ORIGIN: original.OMB_PUBLIC_URL },
      { MOMO_WORKSPACE_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      { MOMO_RUNTIME_BINDING_ID: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }, { MOMO_RUNTIME_TOKEN_FILE: "/tmp/token" },
    ]) {
      const env = { ...original, ...patch };
      expect(usesEnterpriseWorkspaceAccess(readRuntimeConfiguration(env), env)).toBe(false);
    }
    for (const configuration of [{ mode: "local" }, { mode: "managedDesktop" }, { mode: "cloudHome", cloud: {} }] as RuntimeConfiguration[]) {
      expect(usesEnterpriseWorkspaceAccess(configuration, original)).toBe(false);
    }
  });

  it("keeps absent and malformed real-layer license keys closed", async () => {
    const configuration = readRuntimeConfiguration(original);
    for (const licenseKey of ["", "not-a-license"]) {
      const edition = await loadEnterpriseLayer({ env: original, licenseKey });
      expect(edition.edition).toBe("oss");
      expect(entitled("admin")).toBe(false);
      const caps = createRuntimeCapabilities({ configuration, settings, platformSnapshot: () => null, now: Date.now,
        enterprise: { hostedWorkspace: true, entitled, fleetAvailable: () => true } });
      expect(caps.enabled("hostedAccess")).toBe(false);
      expect(caps.enabled("managedModels")).toBe(false);
      expect(caps.enabled("fleet")).toBe(false);
    }
  });

  it("maps the selected adapter and live admin entitlement without a MoMo snapshot", () => {
    let admin = true;
    const caps = createRuntimeCapabilities({ configuration: readRuntimeConfiguration(original), settings,
      platformSnapshot: () => { throw new Error("Original workspace must not consume MoMo authority"); }, now: Date.now,
      enterprise: { hostedWorkspace: true, entitled: () => admin, fleetAvailable: () => true } });
    expect(caps.enabled("hostedAccess")).toBe(true);
    expect(caps.enabled("managedModels")).toBe(true);
    for (const feature of ["branding", "budgets", "pricing"] as const) expect(caps.enabled(feature)).toBe(true);
    expect(caps.enabled("fleet")).toBe(false);
    admin = false;
    expect(caps.enabled("hostedAccess")).toBe(false);
    expect(caps.enabled("managedModels")).toBe(false);
    for (const feature of ["branding", "budgets", "pricing"] as const) expect(caps.enabled(feature)).toBe(true);
  });

  it("requires the admin entitlement and socket availability for a Fleet control server", () => {
    let admin = false, socket = true;
    for (const mode of ["local", "selfHosted"] as const) {
      const caps = createRuntimeCapabilities({ configuration: { mode }, settings, platformSnapshot: () => null, now: Date.now,
        enterprise: { hostedWorkspace: false, entitled: () => admin, fleetAvailable: () => socket } });
      expect(caps.enabled("fleet")).toBe(false);
      admin = true;
      expect(caps.enabled("fleet")).toBe(true);
      socket = false;
      expect(caps.enabled("fleet")).toBe(false);
      socket = true;
      admin = false;
    }
    for (const configuration of [{ mode: "managedDesktop" }, { mode: "cloudHome", cloud: {} }, readRuntimeConfiguration(original),
      { mode: "invalid", requestedMode: "hostedWorkspace", error: "invalid" }] as RuntimeConfiguration[]) {
      const caps = createRuntimeCapabilities({ configuration, settings, platformSnapshot: () => null, now: Date.now,
        enterprise: { hostedWorkspace: false, entitled: () => true, fleetAvailable: () => true } });
      expect(caps.enabled("fleet")).toBe(false);
      expect(caps.enabled("hostedAccess")).toBe(false);
    }
  });
});
