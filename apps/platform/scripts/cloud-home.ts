import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { clearCloudHomeAssignment, cloudHomeInputs, cloudHomeStatus, registerCloudHome, revokeCloudHome, rotateCloudHome, setCloudHomeAssignment } from "../src/cloud-home-machines.ts";
import { connectDatabase } from "../src/database.ts";
import { PlatformError } from "../src/errors.ts";
import { createNewApiGateway } from "../src/new-api-gateway.ts";
import { exactOrigin } from "../src/config.ts";

async function privateFile(path: string | undefined, limit: number): Promise<string> {
  if (!path || !isAbsolute(path)) throw new Error("Private file required.");
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o7777n) !== 0o600n || before.uid !== BigInt(process.getuid?.() ?? -1) || before.size > BigInt(limit)) throw new Error("Invalid private file.");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const bytes = Buffer.alloc(limit + 1);
  const fields = ["dev", "ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"] as const;
  try {
    const metadata = await file.stat({ bigint: true });
    if (!metadata.isFile() || fields.some(field => metadata[field] !== before[field])) throw new Error("Private file changed.");
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes,size,bytes.length-size,null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error("Private file too large.");
    const after = await file.stat({ bigint: true });
    const bound = await lstat(path, { bigint: true });
    if (before.size !== BigInt(size) || fields.some(field => before[field] !== after[field] || after[field] !== bound[field])) throw new Error("Private file changed.");
    return new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,size));
  } finally { bytes.fill(0); await file.close(); }
}

function flags(args: string[]) {
  const result: Record<string,string> = Object.create(null);
  for (let index=0; index<args.length; index+=2) {
    const name = args[index].match(/^--([a-z-]+)$/)?.[1], value = args[index+1];
    if (!name || !value || Object.hasOwn(result,name)) throw new Error("Invalid arguments.");
    result[name]=value;
  }
  return z.strictObject({"database-url-file":z.string(),input:z.string()}).parse(result);
}

async function run(): Promise<void> {
  const command = z.enum(["register","rotate","revoke","set-models","clear-models","status"]).parse(process.argv[2]);
  const args = flags(process.argv.slice(3));
  const input = cloudHomeInputs[command].parse(JSON.parse(await privateFile(args.input,64*1024)));
  const databaseUrl = (await privateFile(args["database-url-file"],4096)).trim();
  if (!["postgres:","postgresql:"].includes(new URL(databaseUrl).protocol)) throw new Error("Invalid database.");
  let key: Buffer | undefined;
  if (command === "register" || command === "rotate") {
    const encoded = (await privateFile(process.env.MOMO_PLATFORM_RUNTIME_KEY_FILE,256)).trim();
    key = Buffer.from(encoded,"base64url");
    if (key.length !== 32 || key.toString("base64url") !== encoded) throw new Error("Invalid encryption key.");
  }
  const pool = connectDatabase(databaseUrl);
  try {
    let result;
    switch (command) {
      case "register": result = await registerCloudHome(pool,input,key!,{zone:process.env.MOMO_PLATFORM_CLOUD_HOME_ZONE ?? ""}); break;
      case "rotate": result = await rotateCloudHome(pool,input,key!); break;
      case "revoke": result = await revokeCloudHome(pool,input); break;
      case "clear-models": result = await clearCloudHomeAssignment(pool,input); break;
      case "status": result = await cloudHomeStatus(pool,input); break;
      case "set-models": {
        const serviceCredential = process.env.MOMO_PLATFORM_GATEWAY_CREDENTIAL;
        if (!serviceCredential || Buffer.from(serviceCredential,"base64url").length !== 32 || Buffer.from(serviceCredential,"base64url").toString("base64url") !== serviceCredential) throw new Error("Invalid gateway credential.");
        const gateway = createNewApiGateway({origin:exactOrigin(process.env.MOMO_PLATFORM_GATEWAY_ORIGIN ?? ""),serviceCredential});
        result = await setCloudHomeAssignment(pool,input,gateway);
        break;
      }
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally { key?.fill(0); await pool.end(); }
}

try { await run(); }
catch (error) {
  process.stderr.write(error instanceof PlatformError ? `Cloud home command failed (${error.code}).\n` : "Cloud home command failed. Check the command, private files and operator configuration.\n");
  process.exitCode = 1;
}
