import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { verificationServerArgs, verificationServerEnvironment } from "../../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";

it.each(["", "not-a-license"])("loads original hosted access and refuses license %j in an isolated server", async licenseKey => {
  const dataDir = mkdtempSync(join(tmpdir(), "momo-original-enterprise-"));
  const port = await freePortBlock([0, 1]);
  const url = `http://127.0.0.1:${port}`;
  const evidenceDir = join(tmpdir(), "openmausbot-verification-evidence");
  const logPath = join(evidenceDir, `original-enterprise-${port}-${process.pid}.log`);
  let child: ChildProcess | undefined;
  try {
    mkdirSync(join(dataDir, "tmp"));
    mkdirSync(evidenceDir, { recursive: true });
    const env = { ...verificationServerEnvironment({}, dataDir, port),
      OMB_ENTERPRISE_DIR: fileURLToPath(new URL("../../enterprise", import.meta.url)), OMB_LICENSE_KEY: licenseKey,
      OMB_ADMIN_URL: "https://admin.example.test", OMB_ADMIN_WORKSPACE: "acme", OMB_ADMIN_MEMBERSHIP: "portal",
      OMB_PUBLIC_URL: "https://acme.example.test", OMB_FLEET_SOCKET: join(dataDir, "absent-fleet.sock") };
    const log = openSync(logPath, "a", 0o600);
    try {
      child = spawn(process.execPath, verificationServerArgs(env), {
        cwd: fileURLToPath(new URL("../../", import.meta.url)), env, stdio: ["ignore", log, log],
      });
    } finally { closeSync(log); }
    await expect.poll(async () => {
      if (child?.exitCode !== null) throw new Error(readFileSync(logPath, "utf8").slice(-2_000));
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(1_000) })).status; } catch { return 0; }
    }, { timeout: 30_000 }).toBe(200);
    const headers = { "x-forwarded-host": "acme.example.test", "x-forwarded-proto": "https" };
    const response = await fetch(url + "/api/auth/hosted/start", { headers, redirect: "manual", signal: AbortSignal.timeout(5_000) });
    expect(response.status).toBe(503);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("Workspace sign-in could not finish.");
    expect((await fetch(url + "/api/health/hosted", { signal: AbortSignal.timeout(2_000) })).status).toBe(503);
    for (const path of ["/api/auth/pairing", "/api/auth/email/start"]) {
      const denied = await fetch(url + path, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
      expect(denied.status).toBe(403);
    }
    console.info(JSON.stringify({ originalEnterpriseRuntime: { url, logPath, license: licenseKey ? "malformed" : "missing", hostedStart: 503, readiness: 503 } }));
  } finally {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    await removeTempDir(dataDir);
    console.info(JSON.stringify({ originalEnterpriseRuntimeCleanup: { url, logPath, fixtureRemoved: !existsSync(dataDir), childExited: child?.exitCode !== null } }));
  }
}, 60_000);
