import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runControlOmb, verificationServerArgs, verificationServerEnvironment } from "../../scripts/control-omb.ts";
import { HOSTED_CONTRACT_HEADER } from "../hosted-contract.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { launchRestartableServer } from "../testing/restartable-server.ts";
import { HOSTED_MODEL_SETUP_ERROR } from "../hosted-models.ts";
import { readUsage } from "../usage-ledger.ts";

const hostedEnv = {
  MOMO_PLATFORM_ORIGIN: "https://platform.example.test",
  OMB_ADMIN_URL: "https://platform.example.test/",
  MOMO_WORKSPACE_SLUG: "fixture",
  OMB_ADMIN_WORKSPACE: "fixture",
  MOMO_WORKSPACE_MEMBERSHIP: "portal",
  OMB_ADMIN_MEMBERSHIP: "portal",
  MOMO_PUBLIC_ORIGIN: "https://workspace.example.test",
  OMB_PUBLIC_URL: "https://workspace.example.test/",
};

it.each([
  { name: "complete aliases", overrides: hostedEnv, warning: false },
  { name: "partial identity", overrides: { MOMO_WORKSPACE_SLUG: "fixture" }, warning: true },
])("keeps $name closed without a workspace adapter or platform snapshot", async ({ name, overrides, warning }) => {
  const port = await freePortBlock([0, 1]);
  const dataDir = mkdtempSync(join(tmpdir(), "momo-hosted-closed-"));
  const url = `http://127.0.0.1:${port}`;
  const evidenceDir = join(tmpdir(), "openmausbot-verification-evidence");
  const logPath = join(evidenceDir, `hosted-closed-${port}-${process.pid}.log`);
  const loader = join(dataDir, "synthetic-layer");
  const marker = join(dataDir, "legacy-layer-imported");
  let child: ChildProcess | undefined;
  try {
    mkdirSync(evidenceDir, { recursive: true });
    mkdirSync(join(dataDir, "tmp"));
    mkdirSync(join(loader, "server"), { recursive: true });
    writeFileSync(join(loader, "server", "index.js"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "imported");\n`);
    const env = { ...verificationServerEnvironment({}, dataDir, port), ...overrides, OMB_ENTERPRISE_DIR: loader, OMB_LICENSE_KEY: "synthetic-unused-key" };
    const log = openSync(logPath, "a", 0o600);
    try {
      child = spawn(process.execPath, verificationServerArgs(env), {
        cwd: fileURLToPath(new URL("../../", import.meta.url)), env, stdio: ["ignore", log, log],
      });
    } finally { closeSync(log); }
    const local = (path: string) => fetch(url + path, { signal: AbortSignal.timeout(2_000) });
    await expect.poll(async () => {
      try { return await (await local("/api/health")).json(); } catch { return null; }
    }, { timeout: 30_000 }).toMatchObject({ app: "openmausbot" });
    const publicRequest = (path: string, method = "GET") => fetch(url + path, {
      method, redirect: "manual", signal: AbortSignal.timeout(5_000),
      headers: { "x-forwarded-host": "workspace.example.test", "x-forwarded-proto": "https", "content-type": "application/json" },
      ...(method === "POST" ? { body: "{}" } : {}),
    });
    const readiness = await local("/api/health/hosted");
    expect(readiness.status).toBe(503);
    expect(readiness.headers.get("cache-control")).toBe("no-store");
    expect(readiness.headers.get(HOSTED_CONTRACT_HEADER)).toBeNull();
    expect(await readiness.json()).toEqual({ error: "Hosted workspace readiness is unavailable." });
    const denied: Record<string, number> = {};
    for (const path of ["/", "/pair", "/api/auth/hosted/start", "/api/auth/hosted/callback"]) {
      const response = await publicRequest(path);
      expect(response.status).toBe(503);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.json()).toEqual({ error: "Workspace sign-in is unavailable." });
      denied[path] = response.status;
    }
    for (const path of ["/api/auth/pairing", "/api/auth/pair", "/api/pair", "/api/auth/email/start", "/api/auth/email/verify"]) {
      const response = await publicRequest(path, "POST");
      expect(response.status).toBe(403);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.json()).toEqual({ error: "Sign in through the workspace portal." });
      denied[path] = response.status;
    }
    expect((await publicRequest("/api/capabilities")).status).toBe(403);
    expect((await publicRequest("/api/fleet", "POST")).status).toBe(403);
    expect(readFileSync(logPath, "utf8").includes("Hosted workspace configuration is invalid:")).toBe(warning);
    expect(existsSync(marker)).toBe(false);
    console.info(JSON.stringify({ hostedEvidence: { name, url, readiness: readiness.status, denied, legacyLayerImported: false } }));
  } finally {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    await removeTempDir(dataDir);
    console.info(JSON.stringify({ url, logPath, fixtureRemoved: !existsSync(dataDir) }));
  }
}, 60_000);

it.each([
  { name: "complete identity", overrides: hostedEnv },
  { name: "partial identity", overrides: { MOMO_WORKSPACE_SLUG: "fixture" } },
])("refuses a saved scheduled turn after restart with $name", async ({ name, overrides }) => {
  const fixture = await launchRestartableServer();
  const { dataDir, logPath, port, url } = fixture;
  const startedAt = new Date();
  const providerMarker = join(dataDir, "fake-claude-dump.json");
  let child: ChildProcess | undefined;
  try {
    const { bot } = await runControlOmb(["new-bot", "--name", "Saved routine fixture", "--url", url]) as { bot: { id: string } };
    const created = await fetch(`${url}/api/routines`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Saved routine", prompt: "HOSTED_FALLBACK_SENTINEL", botId: bot.id, schedule: { type: "once", at: Date.now() + 120_000 } }),
    });
    expect(created.status).toBe(201);
    const { routine } = await created.json() as { routine: { id: string } };
    await fixture.stop();
    const routinesFile = join(dataDir, "routines.json");
    const saved = JSON.parse(readFileSync(routinesFile, "utf8"));
    const due = saved.routines.find((row: { id: string }) => row.id === routine.id);
    due.schedule.at = due.nextRunAt = Date.now() - 1_000;
    writeFileSync(routinesFile, JSON.stringify(saved));
    expect(existsSync(providerMarker)).toBe(false);
    const env = {
      ...verificationServerEnvironment({}, dataDir, port), ...overrides,
      OMB_HOSTED_MODEL_TOKEN: `omb_workspace_${"f".repeat(43)}`,
      OMB_HOSTED_MODELS: JSON.stringify({ anthropic: ["managed-fixture"], openai: [], openrouter: [] }),
    };
    const log = openSync(logPath, "a", 0o600);
    try {
      child = spawn(process.execPath, verificationServerArgs(env), {
        cwd: fileURLToPath(new URL("../../", import.meta.url)), env, stdio: ["ignore", log, log],
      });
    } finally { closeSync(log); }
    await expect.poll(async () => {
      try { return (await fetch(url + "/api/health", { signal: AbortSignal.timeout(2_000) })).status; } catch { return null; }
    }, { timeout: 25_000 }).toBe(200);
    const readiness = await fetch(url + "/api/health/hosted");
    expect(readiness.status).toBe(503);
    const engines = await (await fetch(url + "/api/health/engines")).json();
    const run = () => {
      try {
        return JSON.parse(readFileSync(routinesFile, "utf8")).runs.find((row: { routineId: string }) => row.routineId === routine.id);
      } catch { return undefined; }
    };
    await expect.poll(() => run()?.status, { timeout: 20_000 }).toMatch(/^(completed|failed)$/);
    const usage = readUsage(dataDir, { from: startedAt, to: new Date(Date.now() + 1_000) });
    const providerInvoked = existsSync(providerMarker);
    console.info(JSON.stringify({ modelAdmission: { name, url, readiness: readiness.status, engines, run: run(), providerInvoked, usage } }));
    expect(run()).toMatchObject({ triggerSource: "schedule", status: "failed", error: HOSTED_MODEL_SETUP_ERROR });
    expect(engines).toEqual({ app: "openmausbot", engines: 0 });
    expect(providerInvoked).toBe(false);
    expect(usage).toEqual([]);
  } finally {
    await waitForExit(child, { signal: "SIGTERM", graceMs: 15_000 });
    await fixture.close();
    console.info(JSON.stringify({ url, logPath, fixtureRemoved: !existsSync(dataDir) }));
  }
}, 75_000);
