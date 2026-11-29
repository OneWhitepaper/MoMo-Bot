import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import type { PoolClient } from "pg";

export function connectDatabase(databaseUrl: string): Pool {
  const pool = new Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 30_000 });
  pool.on("error", () => { process.stderr.write("Platform database connection interrupted.\n"); });
  return pool;
}

export async function transaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function migrate(pool: Pool): Promise<void> {
  const directory = fileURLToPath(new URL("../migrations/", import.meta.url));
  const files = (await readdir(directory)).filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).sort();
  await transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(1949031021)");
    await client.query("CREATE TABLE IF NOT EXISTS momo_schema_migrations (version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const installed = (await client.query<{ version: string; checksum: string }>('SELECT version,checksum FROM momo_schema_migrations ORDER BY version COLLATE "C"')).rows;
    if (installed.some((row, index) => row.version !== files[index])) throw new Error("Platform database schema is incompatible with this build.");
    const checksums = new Map(installed.map(row => [row.version, row.checksum]));
    for (const file of files) {
      const sql = await readFile(`${directory}/${file}`, "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      if (checksums.has(file)) {
        if (checksums.get(file) !== checksum) throw new Error(`Migration checksum changed: ${file}`);
        continue;
      }
      await client.query(sql);
      await client.query("INSERT INTO momo_schema_migrations(version, checksum) VALUES ($1, $2)", [file, checksum]);
    }
  });
}
