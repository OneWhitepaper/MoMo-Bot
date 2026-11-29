import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/platform-operator.ts", import.meta.url));

export async function runFixturePlatformOperator(home: string, databaseFile: string, command: "grant" | "revoke", userId: string) {
  const { stdout } = await exec(process.execPath, ["--experimental-strip-types", cli, command, "--database-url-file", databaseFile, "--user-id", userId],
    { env: { PATH: process.env.PATH, HOME: home }, timeout: 10_000 });
  return JSON.parse(stdout) as { userId: string; changed: boolean };
}
