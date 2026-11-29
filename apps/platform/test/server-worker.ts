import type { AddressInfo } from "node:net";
import type { PlatformConfig } from "../src/config.ts";
import { connectDatabase } from "../src/database.ts";
import { createPlatformServer } from "../src/server.ts";

process.once("message", async ({ config, databaseUrl, oidcTransport }: { config: PlatformConfig; databaseUrl: string; oidcTransport?: { loopbackOrigin: string } }) => {
  const pool = connectDatabase(databaseUrl);
  pool.options.max = 2;
  const server = createPlatformServer({ config, pool, oidcTransport, sendMail: async mail => { process.send!({ type: "mail", mail }); } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  process.send!({ type: "ready", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  process.once("message", async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.end();
    process.disconnect!();
  });
});
