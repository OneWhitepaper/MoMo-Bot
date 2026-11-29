import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { connectDatabase } from "../src/database.ts";
import { PlatformError } from "../src/errors.ts";
import { setModelAssignment, validateModelAssignment } from "../src/model-access.ts";

const usage = "Usage: model-access.ts set (--organization <uuid> | --workspace <uuid>) --file <absolute-json> --database-url-file <absolute-file>";

async function readInput(path: string, limit: number): Promise<string> {
  const file = await open(path, "r");
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.size > limit) throw new Error("Invalid input file.");
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error("Invalid input file.");
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally { await file.close(); }
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    organization: { type: "string" }, workspace: { type: "string" }, file: { type: "string" }, "database-url-file": { type: "string" },
  } });
  const { organization, workspace, file, "database-url-file": databaseFile } = values;
  if (positionals.length !== 1 || positionals[0] !== "set" || (organization === undefined) === (workspace === undefined) ||
    !z.uuid().safeParse(organization ?? workspace).success || !file || !databaseFile || !isAbsolute(file) || !isAbsolute(databaseFile)) {
    throw new Error(usage);
  }
  const input = validateModelAssignment(JSON.parse(await readInput(file, 65_536)));
  const databaseUrl = (await readInput(databaseFile, 8_192)).trim();
  if (!["postgres:", "postgresql:"].includes(new URL(databaseUrl).protocol)) throw new Error("Invalid database URL file.");
  const pool = connectDatabase(databaseUrl);
  try {
    const target = organization ? { organizationId: organization } : { workspaceId: workspace! };
    const { revision } = await setModelAssignment(pool, target, input);
    process.stdout.write(`${JSON.stringify({ ...target, revision })}\n`);
  } finally { await pool.end(); }
}

main().catch(error => {
  process.stderr.write(`${error instanceof PlatformError ? error.message : `Could not set model assignment. Check the input files, PostgreSQL connection and migrations.\n${usage}`}\n`);
  process.exitCode = 1;
});
