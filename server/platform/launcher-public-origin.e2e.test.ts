import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { verificationServerEnvironment } from "../../scripts/control-omb.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";

const noncanonicalHttps = (port: number) => ["--public-url", `https://LOCALHOST:${port}/`];
const exactOriginProblem = "--public-url must be an exact https origin";

it.each([
  { name: "noncanonical HTTPS override in standalone", origins: () => ({}), route: noncanonicalHttps, scheme: "https" },
  { name: "noncanonical HTTPS override in hosted", route: noncanonicalHttps, problem: exactOriginProblem, origins: (port: number) => ({
    MOMO_PLATFORM_ORIGIN: `https://127.0.0.1:${port}`, MOMO_WORKSPACE_SLUG: "fixture", MOMO_WORKSPACE_MEMBERSHIP: "portal",
  }) },
  { name: "noncanonical HTTPS override in Cloud home", route: noncanonicalHttps, problem: exactOriginProblem, origins: (port: number) => ({
    OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "fixture-home", OMB_CLOUD_ADMIN_URL: `https://127.0.0.1:${port}`,
    OMB_CLOUD_BOOTSTRAP_SECRET: "x".repeat(43),
  }) },
  { name: "conflict with explicit route", origins: () => ({ MOMO_PUBLIC_ORIGIN: "https://new.example.test", OMB_PUBLIC_URL: "https://old.example.test" }),
    route: (port: number) => ["--public-url", `http://127.0.0.1:${port}`], problem: "MOMO_PUBLIC_ORIGIN conflicts with OMB_PUBLIC_URL" },
  { name: "equivalent aliases", origins: (port: number) => ({ MOMO_PUBLIC_ORIGIN: `http://LOCALHOST:${port}/`, OMB_PUBLIC_URL: `http://localhost:${port}` }),
    route: () => [] },
  { name: "canonical explicit override", origins: () => ({ MOMO_PUBLIC_ORIGIN: "https://desk.example.test" }),
    route: (port: number) => ["--public-url", `http://LOCALHOST:${port}/`] },
])("launches in an isolated home with $name", async ({ name, origins, route, problem, scheme = "http" }) => {
  const port = await freePortBlock([0, 1]);
  const dataDir = mkdtempSync(join(tmpdir(), "momo-public-origin-"));
  const evidenceDir = join(tmpdir(), "openmausbot-verification-evidence");
  const logPath = join(evidenceDir, `public-origin-${port}-${process.pid}.log`);
  const url = `http://127.0.0.1:${port}`;
  let child: ChildProcess | undefined;
  try {
    mkdirSync(evidenceDir, { recursive: true });
    mkdirSync(join(dataDir, "tmp"));
    const entry = fileURLToPath(new URL("../openmausbot.ts", import.meta.url));
    const log = openSync(logPath, "a", 0o600);
    try {
      child = spawn(process.execPath, ["--experimental-strip-types", entry, "serve", "--no-pair", "--data-dir", dataDir, "--port", String(port), ...route(port)], {
        env: { ...verificationServerEnvironment({}, dataDir, port), ...origins(port) }, stdio: ["ignore", log, log],
      });
    } finally { closeSync(log); }
    const health = async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).status; } catch { return null; }
    };
    await expect.poll(async () => child?.exitCode ?? await health(), { timeout: 20_000 }).not.toBeNull();
    const evidence = { name, url, status: await health(), exitCode: child.exitCode, initialized: existsSync(join(dataDir, "environment-id")) };
    console.info(JSON.stringify(evidence));
    if (problem) {
      expect(evidence).toMatchObject({ status: null, exitCode: 1, initialized: false });
      expect(readFileSync(logPath, "utf8")).toContain(problem);
      return;
    }
    expect(evidence).toMatchObject({ status: 200, exitCode: null, initialized: true });
    const { publicUrl } = await (await fetch(`${url}/api/auth/pairing`)).json() as { publicUrl: string };
    expect(publicUrl).toBe(`${scheme}://localhost:${port}`);
  } finally {
    await waitForExit(child, { signal: "SIGINT", graceMs: 15_000 });
    await removeTempDir(dataDir);
    console.info(JSON.stringify({ url, logPath, fixtureRemoved: !existsSync(dataDir) }));
  }
}, 50_000);
