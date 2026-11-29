import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigStatus } from "@/state/store";
import { WorkspacesSection, WorkspacesTable, workspacesAvailable, type FleetView } from "./WorkspacesSection";

const fixture = vi.hoisted(() => ({ config: null as ConfigStatus | null }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: fixture.config }, dispatch: () => {} }),
}));
afterEach(() => vi.unstubAllGlobals());

function config(active: boolean, fleet: boolean): ConfigStatus {
  const unavailable = { available: false, active: false, reason: "unavailable" } as const;
  return {
    composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
    rooms: { turnTimeoutMinutes: 30 }, localVm: { mode: "shared", maxInstances: 1 },
    edition: { edition: "oss", features: [] }, fleet: { available: fleet },
    runtimeCapabilities: { mode: "selfHosted", source: "local", revision: 0, features: {
      branding: unavailable, budgets: unavailable, pricing: unavailable, managedModels: unavailable, hostedAccess: unavailable,
      fleet: active ? { available: true, active: true, reason: "available" } : unavailable,
    } },
  } as ConfigStatus;
}

const fleet: FleetView = {
  domain: "agentada.cc",
  operator: "maus",
  workspaces: [
    { slug: "acme", host: "acme.agentada.cc", port: 8810, status: "running", createdAt: "", live: "active", usage: { month: "2026-09", turns: 12, costUsd: 3.5, billableUsd: 7 } },
    { slug: "globex", host: "globex.agentada.cc", port: 8820, status: "suspended", createdAt: "", live: "inactive", usage: { month: "2026-09", turns: 0, costUsd: null, billableUsd: null } },
  ],
};

describe("workspaces section", () => {
  it.each(["provisioning", "error", "retained"] as const)("does not offer normal lifecycle actions for %s workspaces", status => {
    const html = renderToStaticMarkup(createElement(WorkspacesTable, {
      fleet: { ...fleet, workspaces: [{ ...fleet.workspaces[0]!, status }] }, onAct: () => {}, busy: null,
    }));
    expect(html).toContain("Contact the server operator");
    expect(html).not.toContain("<button");
    expect(html).not.toContain(">Running<");
  });
  it("appears only when fleet is active and its agent is ready", () => {
    expect(workspacesAvailable(config(false, true))).toBe(false);
    expect(workspacesAvailable(config(true, false))).toBe(false);
    expect(workspacesAvailable(config(true, true))).toBe(true);
    fixture.config = config(true, false);
    expect(renderToStaticMarkup(createElement(WorkspacesSection, { load: async () => fleet }))).toBe("");
  });

  it("lists workspaces with their state, this month's cost and billable, and the actions that fit", () => {
    const html = renderToStaticMarkup(createElement(WorkspacesTable, { fleet, onAct: () => {}, busy: null }));
    expect(html).toContain("acme.agentada.cc");
    expect(html).toContain("Running");
    expect(html).toContain("$3.50");
    expect(html).toContain("$7.00");
    expect(html).toContain("Suspended");
    expect(html).toContain(">Suspend<");
    expect(html).toContain(">Resume<");
    expect(html).toContain(">Delete<");
    expect(html).toContain('href="https://globex.agentada.cc"');
    expect(renderToStaticMarkup(createElement(WorkspacesTable, { fleet: { ...fleet, workspaces: [] }, onAct: () => {}, busy: null }))).toContain("No installations on agentada.cc yet");
  });
});
