import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

type Kind = "server" | "npm";
type Entry = { path: string; bytes: number; mode: number; sha256: string };
type Options = { directory: string; kind: Kind; sentinels?: readonly string[] };
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const privateDirectory = /^(?:enterprise|\.git|\.superpowers|\.codex|node_modules|tests?|testing|__tests__|fixtures?|coverage)$/iu;
const privateFile = /^(?:\.env(?:\..*)?|auth\.json|credentials\.json|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx|log|sqlite3?|db|dump|bak)|.*\.(?:test|node-test|spec)\.[^.]+)$/iu;

export async function inspectRuntimeArtifact({ directory, kind, sentinels = [] }: Options) {
  if (!isAbsolute(directory) || resolve(directory) !== directory || !["server", "npm"].includes(kind)) throw new Error("Provide an absolute artifact directory and server or npm kind");
  if (sentinels.length > 100 || sentinels.some(value => Buffer.byteLength(value) < 12 || Buffer.byteLength(value) > 4096)) throw new Error("Invalid fixture secret markers");
  const markers = sentinels.map(value => Buffer.from(value)), overlap = Math.max(0, ...markers.map(value => value.length - 1));
  const checkPath = (path: string) => {
    if (markers.some(marker => Buffer.from(path).includes(marker))) throw new Error("Fixture secret found in artifact path");
  };
  checkPath(directory);
  if (!(await lstat(directory)).isDirectory()) throw new Error("Unsafe artifact root");
  const root = await realpath(directory);
  checkPath(root);
  const files: Entry[] = [], directories: Array<{ path: string; mode: number }> = [];
  const metadata = new Map<string, Buffer>();
  let bytes = 0, entries = 0;

  async function visit(path: string, name: string) {
    checkPath(name);
    if (++entries > 50_000 || name.length > 2048 || /[\p{Cc}\\]/u.test(name)) throw new Error("Artifact inventory limit exceeded");
    const before = await lstat(path, { bigint: true });
    const leaf = name.split("/").at(-1)!;
    if (privateDirectory.test(leaf) || privateFile.test(leaf)) throw new Error(`Forbidden artifact entry: ${name}`);
    if (before.isDirectory()) {
      directories.push({ path: name, mode: Number(before.mode & 0o777n) });
      for (const child of (await readdir(path)).sort()) await visit(join(path, child), name ? `${name}/${child}` : child);
    } else {
      if (!before.isFile() || before.nlink !== 1n || before.size > 512n * 1024n * 1024n) throw new Error(`Unsafe artifact entry: ${name}`);
      bytes += Number(before.size);
      if (bytes > 3 * 1024 ** 3) throw new Error("Artifact byte limit exceeded");
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = await handle.stat({ bigint: true });
        if (opened.dev !== before.dev || opened.ino !== before.ino || !opened.isFile()) throw new Error("Artifact changed during inspection");
        const hash = createHash("sha256"), capture = name === "package.json";
        if (capture && before.size > 65536n) throw new Error("Artifact package metadata limit exceeded");
        const chunks: Buffer[] = [];
        let tail = Buffer.alloc(0), length = 0;
        for await (const part of handle.createReadStream({ autoClose: false, highWaterMark: 65536 })) {
          const chunk = part as Buffer;
          hash.update(chunk); length += chunk.length;
          if (length > Number(before.size)) throw new Error("Artifact changed during inspection");
          if (capture) chunks.push(chunk);
          if (markers.length) {
            const window = Buffer.concat([tail, chunk]);
            if (markers.some(marker => window.includes(marker))) throw new Error(`Fixture secret found in artifact: ${name}`);
            tail = Buffer.from(window.subarray(Math.max(0, window.length - overlap)));
          }
        }
        if (length !== Number(before.size)) throw new Error("Artifact changed during inspection");
        if (capture) metadata.set(name, Buffer.concat(chunks));
        files.push({ path: name, bytes: length, mode: Number(before.mode & 0o777n), sha256: hash.digest("hex") });
      } finally { await handle.close(); }
    }
    const after = await lstat(path, { bigint: true });
    for (const key of ["dev", "ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"] as const) {
      if (before[key] !== after[key]) throw new Error("Artifact changed during inspection");
    }
  }
  await visit(root, "");
  const required = kind === "server" ? ["index.js", "openmausbot.js", "package.json"]
    : ["cli.js", "package.json", "LICENSE", "NOTICE", "dist-server/index.js", "dist-server/openmausbot.js", "dist/index.html"];
  for (const path of required) if (!files.some(file => file.path === path && file.bytes > 0)) throw new Error(`Missing required artifact: ${path}`);
  let packageValue: unknown;
  try { packageValue = JSON.parse(metadata.get("package.json")!.toString("utf8")); } catch { throw new Error("Invalid artifact package metadata"); }
  if (!packageValue || typeof packageValue !== "object" || !("type" in packageValue) || packageValue.type !== "module") throw new Error("Invalid artifact module metadata");
  const app = packageValue as { name?: unknown; private?: unknown; version?: unknown; license?: unknown; bin?: unknown };
  if (kind === "npm" && (app.name !== "momobot" || app.private !== true || app.license !== "Apache-2.0" || typeof app.version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/u.test(app.version) || !app.bin || typeof app.bin !== "object" || !("momobot" in app.bin) || app.bin.momobot !== "cli.js")) throw new Error("Invalid MoMo package metadata");
  return { schemaVersion: 1, kind, status: "inspected" as const, version: kind === "npm" ? app.version as string : null,
    treeSha256: digest(JSON.stringify({ directories, files })), files, directories, bytes, checkedSecretMarkers: markers.length,
    limitations: ["Requires an immutable artifact directory and output parent during inspection", "Directory inventory only; not an archive or desktop application qualification", "Secret path and content checks cover only explicitly supplied fixture markers", "No server execution or license-origin audit"] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [kind, directory, output] = process.argv.slice(2);
  if (!kind || !["server", "npm"].includes(kind) || !directory || !output || process.argv.length !== 5 || !isAbsolute(output)) throw new Error("Usage: artifact-check.ts server|npm /absolute/artifact-directory /absolute/new-report.json");
  const root = await realpath(directory), target = join(await realpath(dirname(output)), basename(output));
  const inside = relative(root, target);
  if (!inside || (!inside.startsWith(`..${sep}`) && inside !== ".." && !isAbsolute(inside))) throw new Error("Report must be outside the artifact directory");
  const result = await inspectRuntimeArtifact({ directory, kind: kind as Kind });
  await writeFile(target, JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  process.stdout.write(`${kind} inventory ${result.treeSha256}; ${result.files.length} files; no credential-content markers supplied\n`);
}
