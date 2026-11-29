import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { connectDatabase, transaction } from "../src/database.ts";
import { PlatformError } from "../src/errors.ts";
import { requirePlatformOperator } from "../src/fleet-authorization.ts";
import { operatorDatabaseFile } from "../src/operator-database-file.ts";

async function run() {
  const command = process.argv[2];
  const { values, tokens } = parseArgs({ args: process.argv.slice(3), tokens: true, options: { "database-url-file": { type: "string" }, user: { type: "string" } } });
  if (command !== "grant" && command !== "revoke" || tokens.length !== 2 || !values.user || !/^[A-Za-z0-9_-]{1,128}$/u.test(values.user) || !values["database-url-file"]) throw new Error("Invalid options.");
  const userId = values.user, pool = connectDatabase(await operatorDatabaseFile(values["database-url-file"]));
  try {
    const changed = await transaction(pool, async db => {
      await db.query("SET LOCAL lock_timeout='3s'");
      if (command === "grant") await requirePlatformOperator(db, userId);
      const result = command === "grant"
        ? await db.query("INSERT INTO momo_recharge_operators(user_id) VALUES($1) ON CONFLICT(user_id) DO UPDATE SET revoked_at=NULL,granted_at=clock_timestamp() WHERE momo_recharge_operators.revoked_at IS NOT NULL", [userId])
        : await db.query("UPDATE momo_recharge_operators SET revoked_at=clock_timestamp() WHERE user_id=$1 AND revoked_at IS NULL", [userId]);
      if (result.rowCount !== 1) return false;
      await db.query("INSERT INTO momo_audit_events(id,operator_id,action,resource_id) VALUES($1,$2,$3,$4)", [randomUUID(), `uid:${process.getuid?.() ?? "local"}`, `recharge_operator.${command === "grant" ? "granted" : "revoked"}`, userId]);
      return true;
    });
    process.stdout.write(`${JSON.stringify({ userId, changed })}\n`);
  } finally { await pool.end(); }
}
try { await run(); }
catch (error) {
  process.stderr.write(`${error instanceof PlatformError ? error.message : "Recharge operator bootstrap failed. Use grant or revoke with --database-url-file and --user; check database access and migrations."}\n`);
  process.exitCode = 1;
}
