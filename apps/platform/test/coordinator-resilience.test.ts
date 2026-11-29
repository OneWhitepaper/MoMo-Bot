import assert from "node:assert/strict";
import { fork } from "node:child_process";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import type { PlatformConfig } from "../src/config.ts";
import type { PlatformMail } from "../src/mail.ts";
import { createPlatformServer } from "../src/server.ts";
import { createFixtureDatabase, createMailbox, createTestConfig } from "./fixture.ts";

function requester(url: string) {
  return (path: string, body: unknown) => fetch(`${url}/api/auth/${path}`, { method: "POST", headers: { origin: "http://127.0.0.1:3001", "content-type": "application/json" }, body: JSON.stringify(body) });
}
const otpFrom = (messages: PlatformMail[], email: string) => messages.filter(message => message.to === email).at(-1)!.text.match(/\b\d{8}\b/)![0];
async function close(server: Server) {
  server.closeIdleConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
async function waitFor(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await setTimeout(10);
  }
  assert.fail(description);
}

test("four slow OTP deliveries do not block an unrelated previously delivered login", { timeout: 20_000 }, async () => {
  const database = await createFixtureDatabase();
  const config = createTestConfig("http://127.0.0.1:3001");
  const mailbox = createMailbox();
  const waiting: (() => void)[] = [];
  const server = createPlatformServer({ config, pool: database.pool, sendMail: async message => {
    await mailbox.sendMail(message);
    if (message.to.startsWith("slow-")) await new Promise<void>(resolve => waiting.push(resolve));
  } });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const request = requester(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const sending: Promise<Response>[] = [];
  try {
    const email = "ready@example.test";
    assert.equal((await request("email-otp/send-verification-otp", { email, type: "sign-in" })).status, 200);
    const code = otpFrom(mailbox.messages, email);
    for (let index = 0; index < 4; index++) {
      sending.push(request("email-otp/send-verification-otp", { email: `slow-${index}@example.test`, type: "sign-in" }));
      await waitFor(async () => waiting.length === index + 1, "Synthetic delivery should be awaiting release");
    }
    const response = await request("sign-in/email-otp", { email, otp: code });
    assert.equal(response.status, 200, "Verification must retain capacity while SMTP deliveries are pending");
  } finally {
    waiting.forEach(release => release());
    await Promise.allSettled(sending);
    await close(server);
    await database.close();
  }
});

async function worker(databaseUrl: string, config: PlatformConfig) {
  const child = fork(fileURLToPath(new URL("./server-worker.ts", import.meta.url)), [], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = "";
  child.stderr!.on("data", chunk => { stderr += chunk; });
  const messages: PlatformMail[] = [];
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const url = await new Promise<string>((resolve, reject) => {
    child.on("message", (message: { type: string; url?: string; mail?: PlatformMail }) => {
      if (message.type === "ready") resolve(message.url!);
      if (message.type === "mail") messages.push(message.mail!);
    });
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`Fixture worker exited before readiness: ${code}`)));
    child.send({ config, databaseUrl });
  });
  return { child, url, messages, request: requester(url), stderr: () => stderr, async close() {
    if (child.connected) child.send({ stop: true });
    await exited;
  } };
}
async function blockedOtp(pool: Pool) {
  return (await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query ILIKE 'insert into \"verification\"%' ")).rowCount !== 0;
}

test("a lost OTP coordinator connection cannot crash the process or revive a superseded challenge", { timeout: 30_000 }, async () => {
  const database = await createFixtureDatabase();
  const config = createTestConfig("http://127.0.0.1:3001");
  const first = await worker(database.databaseUrl, config);
  const second = await worker(database.databaseUrl, config);
  const barrier = await database.pool.connect();
  try {
    const email = "disconnect@example.test";
    assert.equal((await first.request("email-otp/send-verification-otp", { email, type: "sign-in" })).status, 200);
    const old = otpFrom(first.messages, email);
    const wrong = `${old[0] === "0" ? "1" : "0"}${old.slice(1)}`;
    await database.pool.query("CREATE FUNCTION fixture_disconnect_barrier() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.identifier = 'sign-in-otp-disconnect@example.test' AND NEW.value LIKE '%:1' THEN PERFORM pg_advisory_xact_lock(84519723); END IF; RETURN NEW; END $$");
    await database.pool.query('CREATE TRIGGER fixture_disconnect_barrier BEFORE INSERT ON "verification" FOR EACH ROW EXECUTE FUNCTION fixture_disconnect_barrier()');
    await barrier.query("SELECT pg_advisory_lock(84519723)");
    const verifying = first.request("sign-in/email-otp", { email, otp: wrong }).then(response => response.status, () => 0);
    await waitFor(() => blockedOtp(database.pool), "The wrong OTP must reach the deterministic recreation barrier");
    const lockers = await database.pool.query<{ pid: number }>("SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND classid = 1949031022 AND granted");
    assert.equal(lockers.rowCount, 1);
    await database.pool.query("SELECT pg_terminate_backend($1)", [lockers.rows[0].pid]);
    const status = await verifying;
    assert.equal(first.child.exitCode, null, `Platform process must survive database connection loss: ${first.stderr()}`);
    assert.ok(status >= 500, "The interrupted operation must fail without returning a session");
    assert.equal((await fetch(`${first.url}/healthz`)).status, 200);
    assert.equal((await second.request("email-otp/send-verification-otp", { email, type: "sign-in" })).status, 200);
    const latest = otpFrom(second.messages, email);
    await barrier.query("SELECT pg_advisory_unlock(84519723)");
    assert.equal((await first.request("sign-in/email-otp", { email, otp: old })).status, 400);
    assert.equal((await second.request("sign-in/email-otp", { email, otp: latest })).status, 200);
    assert.equal((await database.pool.query('SELECT id FROM "verification" WHERE identifier = $1', [`sign-in-otp-${email}`])).rowCount, 0);
  } finally {
    await barrier.query("SELECT pg_advisory_unlock(84519723)");
    barrier.release();
    await Promise.all([first.close(), second.close()]);
    await database.close();
  }
});
