import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

it("keeps the independent full-server adapter closed until current platform authority is wired", async () => {
  const port = await freePortBlock([0, 1]);
  const home = mkdtempSync(join(tmpdir(), "momo-hosted-runtime-"));
  const evidence = join(tmpdir(), "openmausbot-verification-evidence");
  mkdirSync(evidence, { recursive: true });
  const logPath = join(evidence, `independent-hosted-${port}-${process.pid}.log`);
  const absentLayer = join(home, "nonexistent-enterprise");
  let child: ChildProcess | undefined;
  try {
    const registry = new SessionRegistry({ file: join(home, "sessions.json"), portalMembership: true });
    const paired = registry.issue({ label: "old paired device", scopes: ["admin", "client"] });
    const portal = registry.issuePortal({ email: "fixture@example.test", grant: "A".repeat(43), scopes: ["admin", "client"] });
    registry.close();
    mkdirSync(join(home, "tmp"));
    const env = { ...verificationServerEnvironment({}, home, port),
      MOMO_PLATFORM_ORIGIN: "https://platform.example.test", MOMO_WORKSPACE_ID: "1fcfcf08-9399-4e6e-bf75-6bd373306ac1",
      MOMO_WORKSPACE_SLUG: "fixture", MOMO_WORKSPACE_MEMBERSHIP: "portal", MOMO_PUBLIC_ORIGIN: "https://workspace.example.test",
      OMB_ENTERPRISE_DIR: absentLayer, OMB_SHARED_WORKSPACE_FULL_ACCESS: "1",
    };
    writeFileSync(join(home, "brand.json"), JSON.stringify({ name: "Synthetic hosted brand" }));
    const fd = openSync(logPath, "a", 0o600);
    try { child = spawn(process.execPath, verificationServerArgs(env), { cwd: fileURLToPath(new URL("../", import.meta.url)), env, stdio: ["ignore", fd, fd] }); }
    finally { closeSync(fd); }
    const call = (path: string, options: { method?: string; bearer?: string; local?: boolean } = {}) => new Promise<{ status: number; body: string; cookie?: string[]; location?: string }>((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port, path, method: options.method ?? "GET", headers: {
        ...(options.local ? {} : { host: "workspace.example.test", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.20" }),
        ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
      } }, res => {
        let body = ""; res.setEncoding("utf8").on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode!, body, cookie: res.headers["set-cookie"], location: res.headers.location }));
      }); req.on("error", reject); req.end();
    });
    await expect.poll(async () => { try { return (await call("/api/health", { local: true })).status; } catch { return 0; } }, { timeout: 25_000 }).toBe(200);
    for (const path of ["/", "/pair", "/api/auth/hosted/start", "/api/auth/hosted/callback", "/api/health/hosted"]) {
      const response = await call(path);
      expect(response.status, path).toBe(503); expect(response.location).toBeUndefined(); expect(response.cookie).toBeUndefined();
    }
    for (const path of ["/api/auth/pair", "/api/auth/pairing", "/api/auth/email/start", "/api/auth/email/verify"]) expect((await call(path, { method: "POST" })).status).toBe(403);
    expect((await call("/api/auth/session", { bearer: paired.token })).status).toBe(401);
    expect((await call("/api/auth/session", { bearer: portal.token })).status).toBe(503);
    const service = JSON.parse((await call("/api/auth/session", { local: true })).body);
    expect(service).toMatchObject({ kind: "loopback", scopes: ["client"], trust: "service" });
    expect((await call("/api/config", { local: true })).status).toBe(403);
    const health = JSON.parse((await call("/api/health", { local: true })).body);
    expect(health.capabilities.sharedWorkspaceFullAccess).toBeUndefined();
    expect(existsSync(absentLayer)).toBe(false);
    expect(readFileSync(logPath, "utf8")).not.toContain("enterprise edition");
    console.info(JSON.stringify({ independentHostedServer: { port, pid: child.pid, logPath, authority: false, adapterConfigured: true, enterpriseDirectoryPresent: false } }));
  } finally {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    await removeTempDir(home);
    console.info(JSON.stringify({ logPath, homeRemoved: !existsSync(home), childExited: child?.exitCode !== null || child?.signalCode !== null }));
  }
}, 45_000);
