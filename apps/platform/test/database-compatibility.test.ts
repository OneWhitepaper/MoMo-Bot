import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { migrate } from "../src/database.ts";
import { createFixtureDatabase } from "./fixture.ts";

test("platform migration refuses incompatible restore schemas before serving or changing data", { timeout: 60_000 }, async t => {
  const database = await createFixtureDatabase(t.signal, { startupTimeoutMs: 30_000 });
  t.after(() => database.close());
  const home = await mkdtemp(join(tmpdir(), "momo-schema-compatibility-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const { pool } = database;
  const ledger = () => pool.query<{ version: string; checksum: string; applied_at: Date }>("SELECT version,checksum,applied_at FROM momo_schema_migrations ORDER BY version").then(result => result.rows);
  const original = await ledger();
  await pool.query("CREATE TABLE fixture_restore_data (id integer PRIMARY KEY, value text NOT NULL)");
  await pool.query("INSERT INTO fixture_restore_data VALUES (1,'preserve-restored-data')");

  await t.test("current schemas restart without changing migration receipts", async () => {
    await Promise.all([migrate(pool), migrate(pool)]);
    assert.deepEqual(await ledger(), original);
  });

  await t.test("a newer unknown schema is refused by migration and the actual process entry point", async () => {
    const listener = createServer();
    await new Promise<void>((resolve, reject) => { listener.once("error", reject); listener.listen(0, "127.0.0.1", resolve); });
    const port = (listener.address() as { port: number }).port;
    await new Promise<void>(resolve => listener.close(() => resolve()));
    const origin = `http://127.0.0.1:${port}`;
    const args = ["--experimental-strip-types", fileURLToPath(new URL("../src/main.ts", import.meta.url))];
    const env = { HOME: home, USERPROFILE: home, TMPDIR: home,
      MOMO_PLATFORM_HOST: "127.0.0.1", MOMO_PLATFORM_PORT: String(port), MOMO_PLATFORM_ORIGIN: origin,
      MOMO_PLATFORM_DATABASE_URL: database.databaseUrl, MOMO_PLATFORM_AUTH_SECRET: randomBytes(48).toString("base64url"),
      MOMO_PLATFORM_SMTP_URL: "smtp://127.0.0.1:1", MOMO_PLATFORM_EMAIL_FROM: "fixture@example.test" };
    const child = spawn(process.execPath, args, { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "", diagnostic = "", spawnError: Error | undefined;
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
    child.once("error", error => { spawnError = error; });
    child.stdout.on("data", bytes => { output += bytes; });
    child.stderr.on("data", bytes => { diagnostic += bytes; });
    try {
      const deadline = Date.now() + 10_000;
      while (!output.includes(`MoMo platform listening on 127.0.0.1:${port}\n`)) {
        assert.ifError(spawnError);
        assert.equal(child.exitCode, null, "Clean schema child exited before readiness");
        assert.equal(child.signalCode, null);
        assert.ok(output.length + diagnostic.length < 16_384);
        assert.ok(Date.now() < deadline, "Clean schema child did not start");
        await delay(50);
      }
      const health = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(1000) });
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { status: "ok" });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5000);
      try {
        const exit = await Promise.race([closed, delay(7000, undefined, { ref: false }).then(() => { throw new Error("Clean schema child close not observed"); })]);
        assert.equal(exit.code, 0); assert.equal(exit.signal, null);
      } finally { clearTimeout(force); }
    }
    await pool.query("INSERT INTO momo_schema_migrations(version,checksum) VALUES ('9999_fixture_future.sql',$1)", ["f".repeat(64)]);
    const before = await ledger();
    try {
      await assert.rejects(migrate(pool), /incompatible/);
      assert.deepEqual(await ledger(), before);
      const result = await new Promise<{ code: number | string | undefined; killed: boolean; stdout: string; stderr: string }>(resolve => {
        execFile(process.execPath, args, {
          cwd: home, timeout: 15_000, maxBuffer: 16_384, env,
        }, (error, stdout, stderr) => resolve({ code: error?.code, killed: error?.killed ?? false, stdout, stderr }));
      });
      assert.equal(result.code, 1);
      assert.equal(result.killed, false);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /MoMo platform could not start/);
      assert.ok(!result.stderr.includes(database.databaseUrl));
      assert.deepEqual(await ledger(), before);
      t.diagnostic("Incompatible actual platform entry point exited 1 before opening HTTP");
    } finally { await pool.query("DELETE FROM momo_schema_migrations WHERE version='9999_fixture_future.sql'"); }
  });

  await t.test("a missing historical receipt cannot cause old schema operations to be replayed", async () => {
    const first = original[0]!;
    await pool.query("DELETE FROM momo_schema_migrations WHERE version=$1", [first.version]);
    const before = await ledger();
    try {
      await assert.rejects(migrate(pool), /incompatible/);
      assert.deepEqual(await ledger(), before);
    } finally { await pool.query("INSERT INTO momo_schema_migrations(version,checksum,applied_at) VALUES ($1,$2,$3)", [first.version, first.checksum, first.applied_at]); }
  });

  await t.test("changed migration bytes cannot be accepted as compatible", async () => {
    const first = original[0]!;
    await pool.query("UPDATE momo_schema_migrations SET checksum=$2 WHERE version=$1", [first.version, "0".repeat(64)]);
    const before = await ledger();
    try {
      await assert.rejects(migrate(pool), /checksum changed/);
      assert.deepEqual(await ledger(), before);
    } finally { await pool.query("UPDATE momo_schema_migrations SET checksum=$2 WHERE version=$1", [first.version, first.checksum]); }
  });

  assert.deepEqual((await pool.query("SELECT * FROM fixture_restore_data")).rows, [{ id: 1, value: "preserve-restored-data" }]);
  assert.deepEqual(await ledger(), original);
  t.diagnostic(`Owned PostgreSQL ${database.containerId}; ${original.length} original migration receipts`);
});
