import { readConfig } from "./config.ts";
import { connectDatabase, migrate } from "./database.ts";

const pool = connectDatabase(readConfig().databaseUrl);
try { await migrate(pool); process.stdout.write("MoMo platform migrations applied.\n"); }
catch { process.stderr.write("MoMo platform migration failed.\n"); process.exitCode = 1; }
finally { await pool.end(); }
