import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import type { PlatformConfig } from "../src/config.ts";
import { connectDatabase, migrate } from "../src/database.ts";
import type { PlatformMail, SendMail } from "../src/mail.ts";

const execute = promisify(execFile);

export function createTestConfig(origin: string): PlatformConfig {
  return { host: "127.0.0.1", port: 0, origin, allowedOrigins: [origin], databaseUrl: "postgresql://fixture.invalid/unused", authSecret: randomBytes(48).toString("base64url"), smtpUrl: "smtp://127.0.0.1:1", emailFrom: "MoMo fixture <noreply@example.test>", trustedProxyPeers: [], proxySecret: null };
}

export function createMailbox(): { messages: PlatformMail[]; sendMail: SendMail } {
  const messages: PlatformMail[] = [];
  return { messages, async sendMail(message) { messages.push(structuredClone(message)); } };
}

export async function createFixtureDatabase(signal?: AbortSignal, options: { startupTimeoutMs?: number } = {}) {
  const container = `momo-platform-fixture-${randomUUID()}`;
  const owner = randomUUID();
  const password = randomBytes(32).toString("hex");
  const startupTimeout = options.startupTimeoutMs ?? 120_000;
  if (!Number.isInteger(startupTimeout) || startupTimeout < 1 || startupTimeout > 120_000) throw new Error("Invalid fixture startup timeout.");
  let containerId: string | undefined;
  const absent = (error: unknown) => typeof error === "object" && error !== null && "stderr" in error && /No such (object|container):/i.test(String(error.stderr));
  const inspect = async (target: string) => {
    try {
      const result = await execute("docker", ["inspect", "--format", '{"id":{{json .Id}},"name":{{json .Name}},"labels":{{json .Config.Labels}}}', target], { timeout: 10_000 });
      if (result.stdout.trim() === "[]") return null;
      return JSON.parse(result.stdout.trim()) as { id: string; name: string; labels: Record<string, string> };
    } catch (error) {
      if (absent(error)) return null;
      throw new Error(`Could not inspect fixture container ${container}.`, { cause: error });
    }
  };
  const remove = async (waitForStartup = false) => {
    const deadline = waitForStartup ? Date.now() + 5_000 : Date.now();
    let identity = await inspect(containerId ?? container);
    while (!identity && Date.now() < deadline) {
      await setTimeout(50);
      identity = await inspect(containerId ?? container);
    }
    if (!identity) return;
    if (identity.name !== `/${container}` || identity.labels["momo.fixture"] !== "platform" || identity.labels["momo.fixture.owner"] !== owner) throw new Error(`Refusing to remove unverified fixture container ${container}.`);
    try { await execute("docker", ["rm", "--force", identity.id], { timeout: 30_000 }); }
    catch (error) {
      if (!await inspect(identity.id)) return;
      throw new Error(`Fixture cleanup unconfirmed for ${container} (${identity.id}).`, { cause: error });
    }
    if (await inspect(identity.id)) throw new Error(`Fixture cleanup unconfirmed for ${container} (${identity.id}).`);
  };
  let pool: ReturnType<typeof connectDatabase> | undefined;
  try {
    signal?.throwIfAborted();
    const result = await execute("docker", ["run", "--detach", "--rm", "--name", container, "--label", "momo.fixture=platform", "--label", `momo.fixture.owner=${owner}`, "--publish", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql/data:rw,nosuid,nodev,size=256m", "--env", "POSTGRES_USER=momo_fixture", "--env", `POSTGRES_PASSWORD=${password}`, "--env", "POSTGRES_DB=momo_fixture", "postgres:16-alpine"], { timeout: startupTimeout, signal });
    const returnedId = result.stdout.trim();
    if (!/^[a-f0-9]{64}$/.test(returnedId)) throw new Error("Fixture container did not return an ID.");
    containerId = returnedId;
    const identity = await inspect(containerId);
    if (!identity || identity.name !== `/${container}` || identity.labels["momo.fixture.owner"] !== owner) throw new Error(`Fixture database ownership could not be confirmed for ${container}.`);
    signal?.throwIfAborted();
    const portResult = await execute("docker", ["port", containerId, "5432/tcp"], { timeout: 10_000, signal });
    const port = portResult.stdout.trim().match(/^127\.0\.0\.1:(\d+)$/)?.[1];
    if (!port) throw new Error("Fixture database did not bind to loopback.");
    const databaseUrl = `postgresql://momo_fixture:${password}@127.0.0.1:${port}/momo_fixture`;
    pool = connectDatabase(databaseUrl);
    const deadline = Date.now() + 30_000;
    while (true) {
      signal?.throwIfAborted();
      try { await pool.query("SELECT 1"); break; }
      catch (error) { if (Date.now() >= deadline) throw error; await setTimeout(200, undefined, { signal }); }
    }
    signal?.throwIfAborted();
    await migrate(pool);
    signal?.throwIfAborted();
    const connectedPool = pool;
    let closed = false;
    let ending: Promise<void> | undefined;
    return {
      pool: connectedPool,
      databaseUrl,
      containerId,
      async close() {
        if (closed) return;
        try { await (ending ??= connectedPool.end()); } finally { await remove(); }
        closed = true;
      },
    };
  } catch (error) {
    try { try { await pool?.end(); } finally { await remove(!containerId); } }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], `Fixture startup failed and cleanup is unconfirmed for ${container}.`); }
    throw error;
  }
}
