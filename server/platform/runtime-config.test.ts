import { describe, expect, it } from "vitest";
import { parseArgs } from "../cli.ts";
import { explicitPublicOrigin, hostedWorkspaceConfiguration, readRuntimeConfiguration, sharedWorkspaceFullAccessConfigured, workspaceMembership } from "./runtime-config.ts";

const hosted = {
  OMB_ADMIN_URL: "https://admin.example.test", OMB_ADMIN_WORKSPACE: "acme", OMB_ADMIN_MEMBERSHIP: "portal",
  OMB_PUBLIC_URL: "https://acme.example.test",
};
const cloud = {
  OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "test-home", OMB_CLOUD_ADMIN_URL: "https://cloud.example.test",
  OMB_CLOUD_BOOTSTRAP_SECRET: "x".repeat(43), MOMO_PUBLIC_ORIGIN: "https://home.example.test",
};

describe("Cloud enrollment configuration", () => {
  it("accepts team enrollment without enabling hosted mode, and rejects mixed runtime authority", () => {
    const env = { ...cloud, OMB_CLOUD_ROLE: "team", OMB_CLOUD_TEAM_ID: "fixture-team", OMB_CLOUD_TEAM_NAME: "Fixture team",
      MOMO_CLOUD_HOME_PLATFORM_ORIGIN: "https://platform.example.test", MOMO_CLOUD_HOME_MACHINE_TOKEN: `mch_${"a".repeat(42)}A` };
    expect(readRuntimeConfiguration(env)).toMatchObject({ mode: "cloudHome", cloud: { role: "team", team: { id: "fixture-team" }, enrollment: { ready: true } } });
    for (const mix of [{ MOMO_RUNTIME_BINDING_ID: "11111111-1111-4111-8111-111111111111" }, { MOMO_RUNTIME_TOKEN_FILE: "/fixture/runtime-token" },
      { MOMO_PLATFORM_ORIGIN: "https://platform.example.test" }, { OMB_ADMIN_URL: "https://platform.example.test" }, { OMB_ADMIN_WORKSPACE: "fixture" }]) {
      expect(readRuntimeConfiguration({ ...env, ...mix })).toMatchObject({ mode: "invalid", requestedMode: "cloudHome" });
    }
    expect(readRuntimeConfiguration({ ...env, MOMO_CLOUD_HOME_MACHINE_TOKEN: `omb_workspace_${"a".repeat(43)}` })).toMatchObject({ mode: "cloudHome", cloud: { enrollment: { ready: false } } });
    expect(readRuntimeConfiguration({ ...env, MOMO_CLOUD_HOME_MACHINE_TOKEN: `mchm_${"a".repeat(42)}A` })).toMatchObject({ mode: "cloudHome", cloud: { enrollment: { ready: false } } });
    expect(readRuntimeConfiguration({ ...env, MOMO_CLOUD_HOME_MACHINE_TOKEN: undefined })).toMatchObject({ mode: "cloudHome", cloud: { enrollment: { ready: false } } });
  });
  it("keeps incomplete enrollment fail-closed inside Cloud trust mode", () => {
    expect(readRuntimeConfiguration({ ...cloud, MOMO_CLOUD_HOME_PLATFORM_ORIGIN: "https://platform.example.test" })).toMatchObject({ mode: "cloudHome", cloud: { enrollment: { ready: false } } });
    expect(readRuntimeConfiguration({ ...cloud, MOMO_CLOUD_HOME_CONSOLE_ORIGIN: "https://console.example.test" })).toMatchObject({ mode: "cloudHome", cloud: { enrollment: { ready: false } } });
    expect(readRuntimeConfiguration({ MOMO_CLOUD_HOME_PLATFORM_ORIGIN: "https://platform.example.test" })).toEqual({ mode: "local" });
  });
  it("accepts exact TLS platform and console origins with a machine credential", () => {
    expect(readRuntimeConfiguration({ ...cloud, MOMO_CLOUD_HOME_PLATFORM_ORIGIN: "https://platform.example.test", MOMO_CLOUD_HOME_MACHINE_TOKEN: `mch_${"a".repeat(42)}A`, MOMO_CLOUD_HOME_CONSOLE_ORIGIN: "https://console.example.test" })).toMatchObject({ mode: "cloudHome", cloud: { enrollment: { ready: true, platformOrigin: "https://platform.example.test", consoleOrigin: "https://console.example.test" } } });
    for (const origin of ["http://platform.example.test", "https://platform.example.test/path", "https://platform.example.test?", "https://user@platform.example.test"]) {
      expect(readRuntimeConfiguration({ ...cloud, MOMO_CLOUD_HOME_PLATFORM_ORIGIN: origin, MOMO_CLOUD_HOME_MACHINE_TOKEN: `mch_${"a".repeat(42)}A` })).toMatchObject({ mode: "cloudHome", cloud: { enrollment: { ready: false } } });
    }
    for (const consoleOrigin of ["https://localhost", "https://127.0.0.1:8443", "https://[::1]"]) {
      expect(readRuntimeConfiguration({ ...cloud, MOMO_CLOUD_HOME_PLATFORM_ORIGIN: "https://platform.example.test", MOMO_CLOUD_HOME_MACHINE_TOKEN: `mch_${"a".repeat(42)}A`, MOMO_CLOUD_HOME_CONSOLE_ORIGIN: consoleOrigin })).toMatchObject({ mode: "cloudHome", cloud: { enrollment: { ready: false } } });
    }
  });
});

describe("runtime configuration", () => {
  it("distinguishes local, self-hosted and the desktop parent without hosted identity", () => {
    expect(readRuntimeConfiguration({})).toEqual({ mode: "local" });
    expect(readRuntimeConfiguration({ MOMO_PUBLIC_ORIGIN: "https://self.example.test/" })).toEqual({ mode: "selfHosted", publicOrigin: "https://self.example.test" });
    expect(readRuntimeConfiguration({ OMB_LAN: "1" })).toEqual({ mode: "selfHosted" });
    expect(readRuntimeConfiguration({ OMB_DESKTOP_PARENT: "1", OMB_SHARED_WORKSPACE_FULL_ACCESS: "1" })).toEqual({ mode: "managedDesktop" });
    expect(workspaceMembership({ MOMO_PUBLIC_ORIGIN: "https://self.example.test" })).toEqual({ authority: "local", pairingCodes: true });
  });

  it("compares canonical standalone origin aliases while keeping hosted and cloud origins exact", () => {
    const origin = "https://DESK.example.test:443/";
    expect(readRuntimeConfiguration({ OMB_PUBLIC_URL: origin })).toEqual({ mode: "selfHosted", publicOrigin: "https://desk.example.test" });
    expect(readRuntimeConfiguration({ OMB_PUBLIC_URL: origin, MOMO_PUBLIC_ORIGIN: "https://desk.example.test" })).toEqual({ mode: "selfHosted", publicOrigin: "https://desk.example.test" });
    expect(readRuntimeConfiguration({ ...hosted, OMB_PUBLIC_URL: origin })).toMatchObject({ mode: "invalid", requestedMode: "hostedWorkspace" });
    expect(readRuntimeConfiguration({ ...cloud, MOMO_PUBLIC_ORIGIN: origin })).toMatchObject({ mode: "invalid", requestedMode: "cloudHome" });
  });

  it.each(["https://desk.example.test/path/..", "https://desk.example.test?", "https://desk.example.test#", "https://@desk.example.test", "https://desk.example.test\\"])("refuses non-origin standalone input %s", (origin) => {
    expect(readRuntimeConfiguration({ OMB_PUBLIC_URL: origin })).toMatchObject({ mode: "invalid", requestedMode: "selfHosted" });
  });

  it.each([{}, hosted, cloud])("keeps the explicit launcher origin spelling until runtime preflight %#", (env) => {
    const raw = " https://DESK.example.test:443/ ";
    expect(parseArgs(["serve", "--public-url", raw, "--data-dir", "."], env)).toMatchObject({ publicUrl: raw });
  });

  it.each([hosted, cloud])("accepts an exact explicit HTTPS origin for managed startup %#", (env) => {
    expect(explicitPublicOrigin("https://desk.example.test/", env)).toBe("https://desk.example.test");
    for (const raw of ["https://desk.example.test:443/", " https://desk.example.test/ ", "http://localhost"]) {
      expect(() => explicitPublicOrigin(raw, env)).toThrow("--public-url must be an exact https origin");
    }
  });

  it("resolves both hosted spellings and trailing slashes without changing portal membership", () => {
    const momo = {
      MOMO_PLATFORM_ORIGIN: "https://admin.example.test/", MOMO_WORKSPACE_SLUG: "acme", MOMO_WORKSPACE_MEMBERSHIP: "portal",
      MOMO_PUBLIC_ORIGIN: "https://acme.example.test/",
    };
    expect(readRuntimeConfiguration(momo)).toEqual(readRuntimeConfiguration(hosted));
    expect(readRuntimeConfiguration({ ...hosted, ...momo })).toMatchObject({ mode: "hostedWorkspace", hosted: { workspace: "acme", portalMembership: true } });
    expect(workspaceMembership(momo)).toEqual({ authority: "portal", pairingCodes: false, peopleUrl: "https://admin.example.test/people?workspace=acme" });
    expect(hostedWorkspaceConfiguration({ ...hosted, OMB_ADMIN_MEMBERSHIP: undefined })?.portalMembership).toBe(false);
    expect(sharedWorkspaceFullAccessConfigured({ ...momo, OMB_SHARED_WORKSPACE_FULL_ACCESS: "1" })).toBe(true);
  });

  it.each([
    { MOMO_PLATFORM_ORIGIN: "https://other.example.test" }, { MOMO_WORKSPACE_SLUG: "other" },
    { MOMO_WORKSPACE_MEMBERSHIP: "local" }, { MOMO_PUBLIC_ORIGIN: "https://other.example.test" },
    { OMB_ADMIN_MEMBERSHIP: "staff" }, { OMB_PUBLIC_URL: undefined }, { OMB_ADMIN_WORKSPACE: undefined },
    { OMB_ADMIN_URL: undefined }, { OMB_ADMIN_URL: "https://admin.example.test/hidden" },
    { OMB_ADMIN_URL: "https://admin.example.test?#" }, { OMB_DESKTOP_PARENT: "1" },
  ])("fails closed for invalid hosted configuration %j", (patch) => {
    const env = { ...hosted, OMB_SHARED_WORKSPACE_FULL_ACCESS: "1", ...patch };
    expect(readRuntimeConfiguration(env)).toMatchObject({ mode: "invalid", requestedMode: "hostedWorkspace" });
    expect(workspaceMembership(env).pairingCodes).toBe(false);
    expect(sharedWorkspaceFullAccessConfigured(env)).toBe(false);
  });

  it("never falls back to local on a single identity setting or an alias conflict", () => {
    expect(readRuntimeConfiguration({ MOMO_WORKSPACE_MEMBERSHIP: "portal" })).toMatchObject({ mode: "invalid", requestedMode: "hostedWorkspace" });
    expect(readRuntimeConfiguration({ OMB_PUBLIC_URL: "https://a.example.test", MOMO_PUBLIC_ORIGIN: "https://b.example.test" })).toMatchObject({ mode: "invalid", requestedMode: "selfHosted" });
  });

  it("preserves cloud home with a shared origin alias and ignores hosted model configuration", () => {
    expect(readRuntimeConfiguration({ ...cloud, OMB_PUBLIC_URL: "https://home.example.test/", OMB_HOSTED_MODELS: "broken", OMB_HOSTED_MODEL_TOKEN: "fixture-only" })).toMatchObject({
      mode: "cloudHome", cloud: { publicOrigin: "https://home.example.test", warnings: [expect.stringContaining("ignoring OMB_HOSTED_MODEL_TOKEN, OMB_HOSTED_MODELS")] },
    });
    for (const env of [{ ...cloud, MOMO_WORKSPACE_SLUG: "acme" }, { ...cloud, OMB_PUBLIC_URL: "https://other.example.test" }, { ...cloud, OMB_CLOUD_MACHINE_ID: undefined }]) {
      expect(readRuntimeConfiguration(env)).toMatchObject({ mode: "invalid", requestedMode: "cloudHome" });
    }
  });
});

describe("stable hosted workspace identity", () => {
  const workspaceId = "1fcfcf08-9399-4e6e-bf75-6bd373306ac1";
  it("keeps the UUID separate from compatible slug aliases and people URLs", () => {
    const config = readRuntimeConfiguration({ ...hosted, MOMO_WORKSPACE_ID: workspaceId });
    expect(config).toMatchObject({ mode: "hostedWorkspace", hosted: { workspaceId, workspace: "acme" } });
    expect(workspaceMembership({ ...hosted, MOMO_WORKSPACE_ID: workspaceId }).peopleUrl).toBe("https://admin.example.test/people?workspace=acme");
    expect(readRuntimeConfiguration(hosted)).toMatchObject({ mode: "hostedWorkspace", hosted: { workspace: "acme" } });
  });
  it.each(["", "acme", "1fcfcf08-9399-4e6e-bf75-6bd373306acZ", "1FCFCF08-9399-4E6E-BF75-6BD373306AC1"])("rejects noncanonical UUID %s", MOMO_WORKSPACE_ID => {
    const env = { ...hosted, MOMO_WORKSPACE_ID };
    expect(readRuntimeConfiguration(env)).toMatchObject({ mode: "invalid", requestedMode: "hostedWorkspace" });
    expect(workspaceMembership(env).pairingCodes).toBe(false);
  });
  it("recognizes UUID-only configuration and prevents Cloud/desktop mode mixing", () => {
    expect(readRuntimeConfiguration({ MOMO_WORKSPACE_ID: workspaceId })).toMatchObject({ mode: "invalid", requestedMode: "hostedWorkspace" });
    expect(workspaceMembership({ MOMO_WORKSPACE_ID: workspaceId }).pairingCodes).toBe(false);
    expect(readRuntimeConfiguration({ ...cloud, MOMO_WORKSPACE_ID: workspaceId })).toMatchObject({ mode: "invalid", requestedMode: "cloudHome" });
    expect(readRuntimeConfiguration({ ...hosted, MOMO_WORKSPACE_ID: workspaceId, OMB_DESKTOP_PARENT: "1" })).toMatchObject({ mode: "invalid", requestedMode: "hostedWorkspace" });
  });
});
