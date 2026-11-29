import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { connectDatabase, transaction } from "../src/database.ts";
import { PlatformError } from "../src/errors.ts";

import { operatorDatabaseFile } from "../src/operator-database-file.ts";

async function run() {
  const command = process.argv[2];
  const { values, tokens } = parseArgs({ args: process.argv.slice(3), tokens: true, options: {
    "database-url-file": { type: "string" }, "user-id": { type: "string" },
  } });
  const userId = values["user-id"];
  const file = values["database-url-file"];
  if (command !== "grant" && command !== "revoke" || tokens.length !== 2 || !userId || !/^[a-zA-Z0-9_-]{1,256}$/u.test(userId) || !file) {
    throw new Error("Invalid options.");
  }
  const pool = connectDatabase(await operatorDatabaseFile(file));
  try {
    const changed = await transaction(pool, async client => {
      let rowsChanged: number | null;
      if (command === "grant") {
        const user = await client.query('SELECT 1 FROM "user" WHERE id=$1 AND "emailVerified" FOR SHARE', [userId]);
        if (user.rowCount !== 1) throw new PlatformError(404, "verified_account_required", "The user ID must belong to a verified account.");
        const result = await client.query(`INSERT INTO momo_platform_operators(user_id) VALUES ($1)
          ON CONFLICT(user_id) DO UPDATE SET revoked_at = NULL WHERE momo_platform_operators.revoked_at IS NOT NULL`, [userId]);
        rowsChanged = result.rowCount;
      } else {
        const result = await client.query("UPDATE momo_platform_operators SET revoked_at = clock_timestamp() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
        rowsChanged = result.rowCount;
      }
      if (rowsChanged !== 1) return false;
      await client.query("INSERT INTO momo_audit_events(id,operator_id,action,resource_id) VALUES ($1,$2,$3,$4)",
        [randomUUID(), `uid:${process.getuid?.() ?? "local"}`, command === "grant" ? "platform_operator.granted" : "platform_operator.revoked", userId]);
      return true;
    });
    process.stdout.write(`${JSON.stringify({ userId, changed })}\n`);
  } finally { await pool.end(); }
}

try { await run(); }
catch (error) {
  process.stderr.write(`${error instanceof PlatformError ? error.message : "Operator bootstrap failed. Use grant or revoke with --database-url-file and --user-id; check database access and migrations."}\n`);
  process.exitCode = 1;
}
