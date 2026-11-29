import { type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { cloudHomeChildEnvironments, readCloudSecretsFile, spawnWithSecrets } from "../cloud-home-start.ts";
import { cloudHomeConfiguration, CLOUD_IGNORED_KEYS } from "./runtime-config.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { redactSecretsInText } from "../../shared/redact.ts";
import { excludedWorkspaceAuthPath } from "../workspace-backup-policy.ts";
import { stripControlPlaneEnv } from "../credential-env.ts";
import { boxEnvironment } from "../bot-box/env.ts";

const root = mkdtempSync(join(tmpdir(), "momo-cloud-launch-"));
const machine = `mch_${"a".repeat(42)}A`, model = `mchm_${"b".repeat(42)}A`, bootstrap = "c".repeat(43);
const env = { PATH: process.env.PATH, OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "fixture-cloud", OMB_CLOUD_ADMIN_URL: "https://admin.example.test",
  OMB_PUBLIC_URL: "https://home.example.test", OMB_CLOUD_BOOTSTRAP_SECRET: bootstrap,
  MOMO_CLOUD_HOME_PLATFORM_ORIGIN: "https://platform.example.test", MOMO_CLOUD_HOME_CONSOLE_ORIGIN: "https://console.example.test", MOMO_CLOUD_HOME_MACHINE_TOKEN: machine };
afterEach(async () => { await removeTempDir(root); });

async function captured(child: ChildProcess) {
  let out = "", err = "";
  child.stdout?.on("data", chunk => { out += chunk; }); child.stderr?.on("data", chunk => { err += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
  const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  clearTimeout(timer); return { code, out, err };
}

it("passes only the two nonsecret enrollment origins to the server and none to the edge", () => {
  const offered = { ...env, ...Object.fromEntries(CLOUD_IGNORED_KEYS.map(key => [key, "synthetic-ignore"])) };
  const { server, edge, secrets } = cloudHomeChildEnvironments(cloudHomeConfiguration(offered)!, offered, root);
  expect(server.MOMO_CLOUD_HOME_PLATFORM_ORIGIN).toBe(env.MOMO_CLOUD_HOME_PLATFORM_ORIGIN);
  expect(server.MOMO_CLOUD_HOME_CONSOLE_ORIGIN).toBe(env.MOMO_CLOUD_HOME_CONSOLE_ORIGIN);
  expect(secrets).toEqual({ MOMO_CLOUD_HOME_MACHINE_TOKEN: machine, OMB_CLOUD_BOOTSTRAP_SECRET: bootstrap });
  for (const result of [server, edge]) {
    expect(result.MOMO_CLOUD_HOME_MACHINE_TOKEN).toBeUndefined(); expect(result.OMB_CLOUD_BOOTSTRAP_SECRET).toBeUndefined();
    for (const name of CLOUD_IGNORED_KEYS) expect(result[name]).toBeUndefined();
  }
  expect(edge.MOMO_CLOUD_HOME_PLATFORM_ORIGIN).toBeUndefined(); expect(edge.MOMO_CLOUD_HOME_CONSOLE_ORIGIN).toBeUndefined();
});

it("reads the real inherited pipe once and closes it before an actual shell child starts", async () => {
  const { server, secrets } = cloudHomeChildEnvironments(cloudHomeConfiguration(env)!, env, root);
  const script = `
    import { execFileSync } from 'node:child_process';
    import { fstatSync } from 'node:fs';
    import { takeCloudSecrets } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../cloud-secrets.ts")).href)};
    const received = takeCloudSecrets();
    let closed = false; try { fstatSync(3); } catch { closed = true; }
    const child = execFileSync('/bin/sh', ['-c', 'env'], { encoding: 'utf8' });
    const own = execFileSync('ps', ['eww', '-p', String(process.pid), '-o', 'command='], { encoding: 'utf8' });
    const safe = [JSON.stringify(process.env), own, child].every(value => Object.values(received).every(secret => !value.includes(secret)));
    console.log(JSON.stringify({ names: Object.keys(received).sort(), closed, safe, repeated: Object.keys(takeCloudSecrets()).length, inherited: child.includes('OMB_CLOUD_SECRETS_FD') }));
  `;
  const result = await captured(spawnWithSecrets(process.execPath, ["--input-type=module", "-e", script], server, secrets, undefined, true));
  expect(result.code).toBe(0); expect(JSON.parse(result.out)).toEqual({ names: ["MOMO_CLOUD_HOME_MACHINE_TOKEN", "OMB_CLOUD_BOOTSTRAP_SECRET"], closed: true, safe: true, repeated: 0, inherited: false });
  for (const secret of [machine, model, bootstrap]) expect(result.out + result.err).not.toContain(secret);
});

it("bounds a broken startup and prints no bootstrap or machine credential", async () => {
  const { server, secrets } = cloudHomeChildEnvironments(cloudHomeConfiguration(env)!, env, root);
  const script = `import { takeCloudSecrets } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../cloud-secrets.ts")).href)}; process.env.OMB_CLOUD_SECRETS_FD = '1024'; takeCloudSecrets();`;
  const result = await captured(spawnWithSecrets(process.execPath, ["--input-type=module", "-e", script], server, secrets, undefined, true));
  expect(result.code).toBe(1); expect(result.err).toContain("secrets could not be read");
  for (const secret of [machine, bootstrap]) expect(result.out + result.err).not.toContain(secret);
});

it("admits the machine credential only from a root-owned non-symlink secret file", () => {
  const file = "/run/mausbot/secrets.json";
  const fs = { exists: () => true, lstat: () => ({ uid: 0, mode: 0o600, isFile: () => true, isSymbolicLink: () => false }),
    stat: () => ({ uid: 0, mode: 0o700 }), read: () => JSON.stringify({ MOMO_CLOUD_HOME_MACHINE_TOKEN: machine, ignored: model }) };
  expect(readCloudSecretsFile(root, file, fs)).toEqual({ MOMO_CLOUD_HOME_MACHINE_TOKEN: machine });
  expect(() => readCloudSecretsFile(root, file, { ...fs, lstat: () => ({ ...fs.lstat(), isSymbolicLink: () => true }) })).toThrow("not a plain file");
  expect(() => readCloudSecretsFile(root, file, { ...fs, stat: () => ({ uid: 501, mode: 0o700 }) })).toThrow("not root");
});

it("scrubs machine and model credentials from rendered text and excludes their isolated homes from backups", () => {
  for (const secret of [machine, model]) {
    const rendered = redactSecretsInText(`fixture ${secret} failed`);
    expect(rendered).not.toContain(secret); expect(rendered).toContain("redacted");
  }
  for (const provider of ["anthropic", "openai", "openrouter"]) expect(excludedWorkspaceAuthPath(`providers/cloud-supplied/11111111-1111-4111-8111-111111111111/${provider}/config.json`)).toBe(true);
});

it("removes Cloud enrollment secrets from every engine environment and explicit box allowlists", () => {
  const offered = { ...env }; stripControlPlaneEnv(offered);
  expect(offered.MOMO_CLOUD_HOME_MACHINE_TOKEN).toBeUndefined();
  const boxed = boxEnvironment(env, new Set(), new Set(Object.keys(env)));
  expect(boxed.MOMO_CLOUD_HOME_MACHINE_TOKEN).toBeUndefined();
});
