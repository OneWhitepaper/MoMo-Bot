import { beforeEach, describe, expect, it, vi } from "vitest";

const fleet = vi.hoisted(() => ({
  entitled: vi.fn(),
  available: vi.fn(),
  request: vi.fn(),
  edition: vi.fn(),
}));

vi.mock("../enterprise.ts", async (original) => ({
  ...await original<typeof import("../enterprise.ts")>(),
  entitled: fleet.entitled,
  editionStatus: fleet.edition,
}));
vi.mock("../fleet-client.ts", () => ({
  fleetAvailable: fleet.available,
  fleetSocketPath: () => "/fixture/fleet.sock",
  fleetRequest: fleet.request,
}));

import { createStatusRoutes } from "./status.ts";

const route = createStatusRoutes({
  store: {}, cfg: {}, staticDir: null,
  sharedWorkspaceFullAccessEnabled: () => false,
  runtimeCapabilities: { view: () => ({}) },
  adminActivityRecording: () => false,
  configStatus: () => ({}), broadcast() {},
  browserEngineInstall: { get: () => null, set() {} },
  browserEngineInstallError: { set() {} },
} as never);

async function call(path: string, method = "GET", body?: unknown, admin = true) {
  let answer: { status: number; body: unknown } | undefined;
  const headers: Record<string, string> = {};
  const readBody = vi.fn(async () => body);
  await route({
    req: { headers: { "content-type": "application/json" } },
    res: { setHeader: (name: string, value: string) => { headers[name] = value; } },
    url: new URL(path, "http://127.0.0.1"), path, method,
    auth: { kind: "loopback", scopes: admin ? ["admin", "client"] : ["client"] },
    json: (_res: unknown, status: number, value: unknown) => { answer = { status, body: value }; },
    readBody,
  } as never);
  return { answer, headers, readBody };
}

describe("enterprise Fleet route bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fleet.entitled.mockReturnValue(true);
    fleet.available.mockReturnValue(true);
    fleet.request.mockResolvedValue({ status: 200, body: { ok: true } });
    fleet.edition.mockReturnValue({ edition: "oss", features: [] });
  });

  it("requires both admin scope and the live admin entitlement before touching the agent", async () => {
    fleet.entitled.mockReturnValue(false);
    expect((await call("/api/fleet/workspaces", "POST", { slug: "alpha" })).answer?.status).toBe(403);
    fleet.entitled.mockReturnValue(true);
    expect((await call("/api/fleet", "GET", undefined, false)).answer?.status).toBe(403);
    expect(fleet.available).not.toHaveBeenCalled();
    expect(fleet.request).not.toHaveBeenCalled();
  });

  it("reports a missing local agent without forwarding a request", async () => {
    fleet.available.mockReturnValue(false);
    expect((await call("/api/fleet")).answer?.status).toBe(404);
    expect(fleet.request).not.toHaveBeenCalled();
  });

  it.each([
    ["/api/fleet", "GET", undefined, "/workspaces", undefined],
    ["/api/fleet/workspaces", "POST", { slug: "alpha" }, "/workspaces", 256 * 1024],
    ["/api/fleet/workspaces/alpha/users", "POST", { emails: [] }, "/workspaces/alpha/users", 8192],
    ["/api/fleet/workspaces/alpha/suspend", "POST", undefined, "/workspaces/alpha/suspend", undefined],
    ["/api/fleet/workspaces/alpha/resume", "POST", undefined, "/workspaces/alpha/resume", undefined],
    ["/api/fleet/workspaces/alpha", "DELETE", { keepData: true }, "/workspaces/alpha", 8192],
    ["/api/fleet/upgrade", "POST", undefined, "/upgrade", undefined],
  ])("forwards only the mapped %s operation", async (path, method, body, target, limit) => {
    const result = await call(path, method, body);
    expect(result.answer).toEqual({ status: 200, body: { ok: true } });
    expect(result.headers["cache-control"]).toBe("no-store");
    expect(fleet.request).toHaveBeenCalledExactlyOnceWith("/fixture/fleet.sock", method, target, body);
    if (limit) expect(result.readBody).toHaveBeenCalledWith(expect.anything(), limit);
    else expect(result.readBody).not.toHaveBeenCalled();
  });

  it("does not translate unsupported methods into a privileged operation", async () => {
    expect((await call("/api/fleet/workspaces/alpha", "PATCH", {})).answer?.status).toBe(405);
    expect(fleet.request).not.toHaveBeenCalled();
  });

  it("keeps transport failure separate from a successful agent response", async () => {
    fleet.request.mockRejectedValue(new Error("the fleet agent did not answer in time"));
    expect((await call("/api/fleet")).answer).toEqual({
      status: 502, body: { error: "the fleet agent did not answer in time" },
    });
  });

  it("exposes the original edition and keeps renewal notices for admins", async () => {
    const edition = { edition: "enterprise", features: ["admin"], customer: "Fixture", expiresAt: "2026-12-01", expiresInDays: 8, notice: "renew" };
    fleet.edition.mockReturnValue(edition);
    expect((await call("/api/edition")).answer?.body).toEqual(edition);
    expect((await call("/api/edition", "GET", undefined, false)).answer?.body).toEqual({
      edition: "enterprise", features: ["admin"], customer: "Fixture", expiresAt: "2026-12-01",
    });
  });
});
