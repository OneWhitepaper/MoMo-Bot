import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createPlatformServer } from "../src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "../test/fixture.ts";

const controller = new AbortController();
let interrupted: (() => void) | undefined;
const interrupt = () => { controller.abort(); interrupted?.(); };
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
let directory: string | undefined;
let database: Awaited<ReturnType<typeof createFixtureDatabase>> | undefined;
let server: Server | undefined;
try {
  directory = await mkdtemp(join(tmpdir(), "momo-platform-mail-"));
  database = await createFixtureDatabase(controller.signal);
  controller.signal.throwIfAborted();
  const mailbox = createMailbox();
  const mailboxPath = join(directory, "mail.json");
  const config = createTestConfig("http://127.0.0.1:8802");
  server = createPlatformServer({ config, pool: database.pool, sendMail: async message => {
    await mailbox.sendMail(message);
    await writeFile(mailboxPath, JSON.stringify(mailbox.messages, null, 2), { mode: 0o600 });
  } });
  const readyServer = server;
  await new Promise<void>((resolve, reject) => { readyServer.once("error", reject); readyServer.listen(8802, "127.0.0.1", resolve); });
  controller.signal.throwIfAborted();
  process.stdout.write(`Fixture API: http://127.0.0.1:${(server.address() as AddressInfo).port}\nPrivate fixture mail: ${mailboxPath}\nCtrl-C stops only this fixture database and API.\n`);
  await new Promise<void>(resolve => { interrupted = resolve; if (controller.signal.aborted) resolve(); });
} catch (error) {
  if (!(controller.signal.aborted && error instanceof Error && error.name === "AbortError")) throw error;
} finally {
  try {
    if (server) {
      server.closeIdleConnections();
      const closing = server;
      await new Promise<void>(resolve => closing.close(() => resolve()));
    }
    await database?.close();
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}
