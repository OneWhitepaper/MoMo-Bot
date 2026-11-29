import { open, readFile, unlink } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { workspaceSettingsBodyLimit } from "@momo/platform-contracts";
import { replaceDesiredSettings } from "../src/runtime-settings.ts";
import { exactOrigin } from "../src/config.ts";
import { connectDatabase, transaction } from "../src/database.ts";
import { PlatformError } from "../src/errors.ts";
import { bindWorkspaceRuntime, databaseTime, replaceWorkspaceEntitlementSource, setWorkspaceMember, softwareFeatures, workspaceUuidPattern } from "../src/workspace-access.ts";
import { lockWorkspaceAuthority } from "../src/workspace-locks.ts";

const common = { "database-url-file": z.string().refine(isAbsolute), workspace: z.string().regex(workspaceUuidPattern) };
const commands = {
  bind: z.strictObject({ ...common, origin: z.string().refine(value => { try { return exactOrigin(value) === value && value.startsWith("https://"); } catch { return false; } }), "token-file": z.string().refine(isAbsolute) }),
  member: z.strictObject({ ...common, user: z.string().min(1).max(256), role: z.enum(["admin", "member", "remove"]) }),
  grant: z.strictObject({ ...common, features: z.string().transform(value => value.split(",")).pipe(z.array(z.enum(softwareFeatures)).min(1).max(5)), "expires-at": z.iso.datetime({ offset: true }) }),
  revoke: z.strictObject(common),
  settings: z.strictObject({ ...common, file: z.string().refine(isAbsolute) }),
};

function flags(args: string[]) {
  const result: Record<string, string> = Object.create(null);
  for (let index = 0; index < args.length; index += 2) {
    const field = args[index].match(/^--([a-z-]+)$/)?.[1];
    const value = args[index + 1];
    if (!field || !value || Object.hasOwn(result, field)) throw new Error("Invalid arguments.");
    result[field] = value;
  }
  return result;
}

async function settingsInput(path: string) {
  const file = await open(path, "r");
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.size > workspaceSettingsBodyLimit) throw new Error("Settings file is too large.");
    const bytes = Buffer.alloc(workspaceSettingsBodyLimit + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > workspaceSettingsBodyLimit) throw new Error("Settings file is too large.");
    return z.strictObject({ expectedRevision: z.number().int().nonnegative(), value: z.unknown().refine(value => value !== undefined) })
      .parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))));
  } finally { await file.close(); }
}

async function run(command: string | undefined, values: string[]): Promise<void> {
  if (command !== "bind" && command !== "member" && command !== "grant" && command !== "revoke" && command !== "settings") throw new Error("Invalid command.");
  const args = flags(values);
  const parsed = commands[command].parse(args);
  const databaseUrl = (await readFile(parsed["database-url-file"], "utf8")).trim();
  if (!["postgres:", "postgresql:"].includes(new URL(databaseUrl).protocol)) throw new Error("Invalid database configuration.");
  const pool = connectDatabase(databaseUrl);
  const actor = { kind: "operator", id: `uid:${process.getuid?.() ?? "local"}` } as const;
  try {
    if (command === "bind") {
      const input = commands.bind.parse(args);
      const path = input["token-file"];
      const file = await open(path, "wx", 0o600);
      try {
        await file.chmod(0o600);
        await transaction(pool, async db => {
          const { token } = await bindWorkspaceRuntime(db, actor, input.workspace, input.origin);
          await file.writeFile(`${token}\n`);
          await file.sync();
        });
      } catch (error) {
        await file.close();
        await unlink(path);
        throw error;
      } finally { await file.close(); }
    } else if (command === "settings") {
      const input = commands.settings.parse(args);
      const settings = await settingsInput(input.file);
      const desired = await transaction(pool, db => replaceDesiredSettings(db, input.workspace, settings.expectedRevision, settings.value, actor));
      process.stdout.write(`${JSON.stringify({ workspaceId: input.workspace, settingsRevision: desired.revision })}\n`);
    } else if (command === "member") {
      const input = commands.member.parse(args);
      await transaction(pool, db => setWorkspaceMember(db, actor, input.workspace, input.user, input.role === "remove" ? null : input.role));
    } else {
      const input = command === "grant" ? commands.grant.parse(args) : null;
      await transaction(pool, async db => {
        if (!(await lockWorkspaceAuthority(db, parsed.workspace))) throw new Error("Unknown workspace.");
        const existing = await db.query("SELECT 1 FROM momo_product_entitlement_sources WHERE kind = 'direct_operator' AND id = $1 AND revoked_at IS NULL", [parsed.workspace]);
        await replaceWorkspaceEntitlementSource(db, { workspaceId: parsed.workspace, sourceKind: "direct_operator", previousSourceId: existing.rowCount ? parsed.workspace : null,
          nextSource: input ? { id: parsed.workspace, grants: input.features.map(feature => ({ feature, expiresAt: new Date(input["expires-at"]) })) } : null,
          actor, now: await databaseTime(db) });
      });
    }
  } finally { await pool.end(); }
}

try { await run(process.argv[2], process.argv.slice(3)); }
catch (error) {
  process.stderr.write(error instanceof PlatformError ? `Runtime access failed (${error.code}).\n` : "Runtime access failed. Check the command, explicit database file, and runtime token destination.\n");
  process.exitCode = 1;
}
