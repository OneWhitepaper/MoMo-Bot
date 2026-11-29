import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { verificationServerArgs, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { checkFleetHealth, type FleetHealth } from "./fleet-health.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const identity: FleetHealth = { workspaceId: "11111111-1111-4111-8111-111111111111", workspaceSlug: "alpha",
  bindingId: "22222222-2222-4222-8222-222222222222",
  release: { version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "fixture-2", artifactSha256: "c".repeat(64) } };

function portClosed(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(port, "127.0.0.1");
    socket.setTimeout(1_000);
    socket.once("connect", () => { socket.destroy(); resolve(false); });
    socket.once("timeout", () => { socket.destroy(); reject(new Error("Fixture cleanup connection timed out")); });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve(true);
      else reject(error);
    });
  });
}

it("serves exact diagnostic identity without granting hosted readiness or another API capability", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "momo-fleet-runtime-health-process-"));
  const evidence = join(tmpdir(), "openmausbot-verification-evidence");
  mkdirSync(evidence, { recursive: true });
  mkdirSync(join(home, "tmp"));
  const logPath = join(evidence, `fleet-runtime-health-${Date.now()}-${process.pid}.log`);
  const port = await freePortBlock([0, 1]), url = `http://127.0.0.1:${port}`;
  const token = `momo_fleet_health_${randomBytes(32).toString("base64url")}`;
  const runtimeFile = join(home, "runtime.token"), diagnosticFile = join(home, "health.json"), credentialFile = join(home, "health.token");
  writeFileSync(runtimeFile, `momo_runtime_${randomBytes(32).toString("base64url")}\n`, { mode: 0o600 });
  writeFileSync(credentialFile, token + "\n", { mode: 0o600 });
  writeFileSync(diagnosticFile, JSON.stringify({ version: 1, ...identity, token }), { mode: 0o400 });
  writeFileSync(join(home, "config.json"), JSON.stringify({ language: "en", instances: { claude: { driver: "claudeAgent",
    config: { cli: join(root, "server/testing/fake-claude-cli.ts") } } } }), { mode: 0o600 });
  const env = { ...verificationServerEnvironment({}, home, port),
    MOMO_PLATFORM_ORIGIN: "https://127.0.0.1:9", MOMO_PUBLIC_ORIGIN: "https://alpha.example.test", MOMO_WORKSPACE_SLUG: identity.workspaceSlug,
    MOMO_WORKSPACE_MEMBERSHIP: "portal", MOMO_WORKSPACE_ID: identity.workspaceId, MOMO_RUNTIME_BINDING_ID: identity.bindingId,
    MOMO_RUNTIME_TOKEN_FILE: runtimeFile, MOMO_FLEET_HEALTH_FILE: diagnosticFile, OMB_ENTERPRISE_DIR: join(home, "absent-extensions") };
  let child: ReturnType<typeof spawn> | undefined;
  const observations: Array<{ path: string; status: number; body: unknown }> = [];
  const request = async (path: string, authorization?: string, remote = false) => {
    const response = await fetch(url + path, { signal: AbortSignal.timeout(5_000), headers: {
      ...(authorization ? { authorization } : {}), ...(remote ? { "x-forwarded-for": "198.51.100.5" } : {}) } });
    const body: unknown = await response.json();
    observations.push({ path, status: response.status, body });
    return { response, body };
  };
  const cleanup: Record<string, unknown> = {};
  const failures: unknown[] = [];
  try {
    const fd = openSync(logPath, "a", 0o600);
    try { child = spawn(process.execPath, verificationServerArgs(env), { cwd: root, env, stdio: ["ignore", fd, fd] }); }
    finally { closeSync(fd); }
    await expect.poll(async () => {
      if (child?.exitCode !== null) throw new Error("Fixture process exited before ready");
      return request("/api/health").then(result => result.response.status).catch(() => null);
    }, { timeout: 25_000, interval: 150 }).toBe(200);
    const granted = await request("/api/health", `Bearer ${token}`);
    expect(granted.response.status).toBe(200);
    expect(granted.response.headers.get("cache-control")).toBe("no-store");
    expect(granted.body).toEqual({ app: "openmausbot", fleet: identity });
    const wrong = await request("/api/health", `Bearer ${token.slice(0, -1)}${token.endsWith("A") ? "E" : "A"}`);
    expect(wrong.response.status).toBe(401);
    expect(wrong.body).not.toHaveProperty("fleet");
    const publicHealth = await request("/api/health", undefined, true);
    expect(publicHealth.body).toEqual({ app: "openmausbot" });
    expect((await request("/api/config", `Bearer ${token}`)).response.status).toBe(403);
    expect((await request("/api/health/hosted")).response.status).toBe(503);
    expect(await checkFleetHealth({ port, credentialFile, expected: identity, timeoutMs: 2_000 })).toBe(false);
    const log = readFileSync(logPath, "utf8");
    expect(log).not.toContain(token);
    expect(log).not.toContain(readFileSync(runtimeFile, "utf8").trim());
  } catch (error) {
    failures.push(error);
  } finally {
    try { await waitForExit(child, { signal: "SIGTERM", graceMs: 10_000 }); cleanup.processExited = child?.exitCode !== null || child?.signalCode !== null; }
    catch (error) { failures.push(error); }
    try { rmSync(home, { recursive: true }); cleanup.homeAbsent = !existsSync(home); } catch (error) { failures.push(error); }
    try { cleanup.portsClosed = [await portClosed(port), await portClosed(port + 1)]; } catch (error) { failures.push(error); }
    writeFileSync(logPath + ".json", JSON.stringify({ home, logPath, pid: child?.pid, port, webhookPort: port + 1, observations, cleanup,
      cleanupErrors: failures.map(error => error instanceof Error ? error.message : "unknown") }, null, 2));
  }
  if (failures.length) throw new AggregateError(failures, "Fleet health fixture failed");
  expect(cleanup).toEqual({ processExited: true, homeAbsent: true, portsClosed: [true, true] });
}, 45_000);
