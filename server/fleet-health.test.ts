import { randomBytes } from "node:crypto";
import { mkdtempSync, chmodSync, linkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFleetHealth, type FleetHealth } from "./fleet-health.ts";
import { HOSTED_CONTRACT_HEADER, HOSTED_CONTRACT_METADATA } from "./hosted-contract.ts";

const expected: FleetHealth = {
  workspaceId: "11111111-1111-4111-8111-111111111111",
  workspaceSlug: "alpha",
  bindingId: "22222222-2222-4222-8222-222222222222",
  release: { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "candidate-2", artifactSha256: "c".repeat(64) },
};

function fleet(overrides: Partial<FleetHealth> = {}) {
  return { app: "openmausbot", fleet: { ...expected, ...overrides } };
}
function hosted(overrides: Record<string, unknown> = {}) {
  return { ok: true, service: "openmausbot", membershipAuthority: "portal", workspace: expected.workspaceSlug,
    ...HOSTED_CONTRACT_METADATA, ...overrides };
}
function json(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

interface FixtureOptions {
  fleet?: (res: ServerResponse) => void;
  hosted?: (res: ServerResponse) => void;
}

async function withFixture(options: FixtureOptions, run: (fixture: { port: number; credential: string; directory: string; credentialFile: string;
  requests: { path: string; authorized: boolean; authorizationPresent: boolean; clientPort?: number }[] }) => Promise<void>) {
  const credential = `momo_fleet_health_${randomBytes(32).toString("base64url")}`;
  const directory = mkdtempSync(join(tmpdir(), "momo-fleet-health-"));
  const credentialFile = join(directory, "health");
  const requests: Parameters<typeof run>[0]["requests"] = [];
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    const authorizationPresent = req.headers.authorization !== undefined;
    const authorized = req.headers.authorization === `Bearer ${credential}`;
    requests.push({ path, authorizationPresent, authorized, clientPort: req.socket.remotePort });
    if (req.method !== "GET") return json(res, {}, 405);
    if (path === "/api/health") {
      if (!authorized) return json(res, { app: "openmausbot" });
      return options.fleet ? options.fleet(res) : json(res, fleet());
    }
    if (path === "/api/health/hosted") {
      res.setHeader(HOSTED_CONTRACT_HEADER, String(HOSTED_CONTRACT_METADATA.contractVersion));
      return options.hosted ? options.hosted(res) : json(res, hosted());
    }
    return json(res, {}, 404);
  });
  try {
    writeFileSync(credentialFile, `${credential}\n`, { flag: "wx", mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    await run({ directory, credentialFile, credential, port: address.port, requests });
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
}

function check(fixture: { port: number; credentialFile: string }, options: Partial<Parameters<typeof checkFleetHealth>[0]> = {}) {
  return checkFleetHealth({ port: fixture.port, credentialFile: fixture.credentialFile, expected, timeoutMs: 1_000, ...options });
}

describe("Fleet health verifier", () => {
  it("requires the exact identity and hosted readiness on one direct connection, sending the credential only to health", async () => {
    await withFixture({}, async (f) => {
      expect(await check(f)).toBe(true);
      expect(f.requests).toMatchObject([
        { path: "/api/health", authorized: true },
        { path: "/api/health/hosted", authorizationPresent: false },
      ]);
      expect(f.requests[0]?.clientPort).toBe(f.requests[1]?.clientPort);
    });
  });

  it.each([
    ["public reachability", { app: "openmausbot" }],
    ["workspace UUID", fleet({ workspaceId: expected.bindingId })],
    ["workspace slug", fleet({ workspaceSlug: "beta" })],
    ["binding UUID", fleet({ bindingId: expected.workspaceId })],
    ["release version", fleet({ release: { ...expected.release, version: "1.2.2" } })],
    ["release commit", fleet({ release: { ...expected.release, sourceCommit: "f".repeat(40) } })],
    ["release build", fleet({ release: { ...expected.release, buildId: "candidate-1" } })],
    ["release artifact", fleet({ release: { ...expected.release, artifactSha256: "e".repeat(64) } })],
  ])("rejects HTTP 200 with wrong %s before checking hosted readiness", async (_label, body) => {
    await withFixture({ fleet: (res) => json(res, body) }, async (f) => {
      expect(await check(f)).toBe(false);
      expect(f.requests.map(({ path }) => path)).toEqual(["/api/health"]);
    });
  });

  it.each([
    ["unavailable", (res: ServerResponse) => json(res, { ok: false }, 503)],
    ["wrong workspace", (res: ServerResponse) => json(res, hosted({ workspace: "beta" }))],
    ["local membership", (res: ServerResponse) => json(res, hosted({ membershipAuthority: "local" }))],
    ["wrong contract body", (res: ServerResponse) => json(res, hosted({ contractVersion: 2 }))],
    ["missing version header", (res: ServerResponse) => { res.removeHeader(HOSTED_CONTRACT_HEADER); json(res, hosted()); }],
    ["wrong version header", (res: ServerResponse) => { res.setHeader(HOSTED_CONTRACT_HEADER, "2"); json(res, hosted()); }],
  ] as const)("rejects hosted readiness: %s", async (_label, respond) => {
    await withFixture({ hosted: respond }, async (f) => {
      expect(await check(f)).toBe(false);
      expect(f.requests.map(({ path }) => path)).toEqual(["/api/health", "/api/health/hosted"]);
    });
  });

  it.each(["redirect", "wrong_type", "oversized", "invalid_json", "duplicate_keys", "unexpected_field"])("rejects an invalid Fleet response: %s", async (mode) => {
    await withFixture({ fleet: (res) => {
      if (mode === "redirect") return void res.writeHead(302, { location: "/api/health/hosted" }).end();
      if (mode === "wrong_type") return void res.writeHead(200, { "content-type": "text/plain" }).end(JSON.stringify(fleet()));
      if (mode === "oversized") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ n: "a".repeat(8192) }));
      if (mode === "duplicate_keys") return void res.writeHead(200, { "content-type": "application/json" })
        .end(`{"app":"other",${JSON.stringify(fleet()).slice(1)}`);
      if (mode === "unexpected_field") return json(res, { ...fleet(), extra: 1 });
      res.writeHead(200, { "content-type": "application/json" }).end("{");
    } }, async (f) => {
      expect(await check(f)).toBe(false);
      expect(f.requests.map(({ path }) => path)).toEqual(["/api/health"]);
    });
  });

  it("does not confirm hosted readiness over a replacement connection", async () => {
    await withFixture({ fleet: (res) => { res.setHeader("connection", "close"); json(res, fleet()); } }, async (f) => {
      expect(await check(f)).toBe(false);
    });
  });

  it("bounds a stalled hosted response body", async () => {
    await withFixture({ hosted: (res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"ok":');
    } }, async (f) => {
      expect(await check(f, { timeoutMs: 150 })).toBe(false);
      expect(f.requests.map(({ path }) => path)).toEqual(["/api/health", "/api/health/hosted"]);
    });
  });

  it("refuses malformed, shared, linked, or missing credentials before a request", async () => {
    await withFixture({}, async (f) => {
      const link = join(f.directory, "linked"), symbolic = join(f.directory, "symlink");
      linkSync(f.credentialFile, link);
      expect(await check(f)).toBe(false);
      rmSync(link);
      symlinkSync(f.credentialFile, symbolic);
      for (const path of [symbolic, join(f.directory, "missing"), f.directory, "health"]) expect(await check(f, { credentialFile: path })).toBe(false);
      chmodSync(f.credentialFile, 0o644);
      expect(await check(f)).toBe(false);
      chmodSync(f.credentialFile, 0o600);
      writeFileSync(f.credentialFile, f.credential.replace("momo_fleet_health_", "momo_runtime_"));
      expect(await check(f)).toBe(false);
      expect(await check(f, { port: 0 })).toBe(false);
      expect(await check(f, { timeoutMs: 0 })).toBe(false);
      expect(f.requests).toEqual([]);
    });
  });
});
