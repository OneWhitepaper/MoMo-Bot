import { readConfig } from "./config.ts";
import { connectDatabase, migrate } from "./database.ts";
import { smtpMailer } from "./mail.ts";
import { createPlatformServer } from "./server.ts";

async function main(): Promise<void> {
  const config = readConfig();
  const pool = connectDatabase(config.databaseUrl);
  try { await migrate(pool); } catch (error) { await pool.end(); throw error; }
  const server = createPlatformServer({ config, pool, sendMail: smtpMailer(config.smtpUrl, config.emailFrom) });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    server.closeIdleConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.end();
  };
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(config.port, config.host, resolve); });
  } catch (error) {
    await stop();
    throw error;
  }
  process.stdout.write(`MoMo platform listening on ${config.host}:${config.port}\n`);
}

main().catch(() => { process.stderr.write("MoMo platform could not start. Check database, mail and authentication configuration.\n"); process.exitCode = 1; });
