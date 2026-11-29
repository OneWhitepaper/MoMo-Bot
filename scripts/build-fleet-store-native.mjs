import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const mib = 1024 * 1024;
const options = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const name = process.argv[index], value = process.argv[index + 1];
  if (!["--compiler", "--headers", "--output", "--architecture", "--kind"].includes(name) || !value || options.has(name)) {
    throw new Error("Expected explicit compiler, headers, fresh output and architecture");
  }
  options.set(name, value);
}
if (!["--compiler", "--headers", "--output", "--architecture"].every(name => options.has(name))) throw new Error("Missing Fleet native build input");
const compiler = options.get("--compiler"), headers = options.get("--headers"), output = options.get("--output");
const architecture = options.get("--architecture");
const kind = options.get("--kind") ?? "readonly";
if (!["readonly", "owner"].includes(kind)) throw new Error("Invalid Fleet native kind");
const moduleName = kind === "owner" ? "fleet-store-owner" : "fleet-store";
if (process.platform !== "linux" || !["arm64", "x64"].includes(architecture) || process.arch !== architecture) {
  throw new Error("Fleet native build requires the explicit matching Linux architecture");
}

function absolute(path) {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error("Fleet native build inputs must be normalized absolute paths");
}

function directory(path) {
  absolute(path);
  if (realpathSync(path) !== path) throw new Error("Fleet native build directory must be canonical");
  for (let current = path;; current = dirname(current)) {
    if (!lstatSync(current).isDirectory()) throw new Error("Unsafe Fleet native build directory");
    if (dirname(current) === current) break;
  }
}

function identity(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function regular(path, maximum, keepBytes = false) {
  absolute(path);
  directory(dirname(path));
  const bound = lstatSync(path, { bigint: true });
  if (!bound.isFile() || bound.nlink !== 1n || bound.size <= 0n || bound.size > BigInt(maximum)) throw new Error("Unsafe Fleet native build file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (identity(before) !== identity(bound)) throw new Error("Fleet native build file binding changed");
    const hash = createHash("sha256"), chunk = Buffer.alloc(65536), parts = [];
    let total = 0;
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, total);
      if (!count) break;
      if (count > chunk.length || count > maximum - total || total + count > Number(before.size)) throw new Error("Fleet native build file exceeded its bound");
      const bytes = chunk.subarray(0, count);
      hash.update(bytes);
      if (keepBytes) parts.push(Buffer.from(bytes));
      total += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (total !== Number(before.size) || identity(before) !== identity(after) || identity(after) !== identity(lstatSync(path, { bigint: true }))) {
      throw new Error("Fleet native build file changed while reading");
    }
    return { sha256: hash.digest("hex"), bytes: total, identity: identity(after), data: keepBytes ? Buffer.concat(parts) : undefined };
  } finally {
    closeSync(fd);
  }
}

function headerTree() {
  directory(headers);
  const records = [], directories = [];
  let entries = 0, bytes = 0, nameBytes = 0;
  function walk(path) {
    const before = lstatSync(path, { bigint: true });
    if (!before.isDirectory()) throw new Error("Unsafe Fleet native header directory");
    const names = readdirSync(path).sort();
    for (const name of names) {
      entries++;
      nameBytes += Buffer.byteLength(name, "utf8");
      if (entries > 8192 || nameBytes > mib) throw new Error("Fleet native header tree exceeded its bound");
      const file = join(path, name), stat = lstatSync(file, { bigint: true });
      if (stat.isDirectory()) walk(file);
      else {
        if (!stat.isFile() || stat.size <= 0n || stat.size > BigInt(256 * mib - bytes)) throw new Error("Unsafe Fleet native header file");
        const observed = regular(file, Math.min(16 * mib, 256 * mib - bytes));
        bytes += observed.bytes;
        records.push({ path: relative(headers, file), sha256: observed.sha256, bytes: observed.bytes, identity: observed.identity });
      }
    }
    const after = lstatSync(path, { bigint: true });
    if (identity(before) !== identity(after) || JSON.stringify(names) !== JSON.stringify(readdirSync(path).sort())) throw new Error("Fleet native header directory changed");
    directories.push({ path: relative(headers, path), identity: identity(after) });
  }
  walk(headers);
  for (const required of ["node_api.h", "node_api_types.h", "js_native_api.h", "js_native_api_types.h"]) {
    if (!records.some(record => record.path === required)) throw new Error("Missing explicit local Node API header");
  }
  records.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const hash = createHash("sha256");
  for (const record of records) hash.update(`${record.path}\0${record.bytes}\0${record.sha256}\n`);
  return { sha256: hash.digest("hex"), records, directories };
}

absolute(compiler);
absolute(output);
directory(dirname(compiler));
directory(dirname(output));
if (basename(output) === "." || basename(output) === "..") throw new Error("Expected a fresh Fleet native output directory");
try {
  lstatSync(output);
  throw new Error("Fleet native output already exists");
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
const source = fileURLToPath(new URL(`../native/${moduleName}/${moduleName}.cc`, import.meta.url));
const sourceBefore = regular(source, mib), compilerBefore = regular(compiler, 256 * mib), headersBefore = headerTree();
if ((lstatSync(compiler).mode & 0o111) === 0) throw new Error("Explicit Fleet compiler is not executable");
mkdirSync(output, { mode: 0o700 });
const binaryPath = join(output, `${moduleName}.node`), manifestPath = join(output, "manifest.json");
execFileSync(compiler, ["-std=c++17", "-shared", "-fPIC", "-O2", "-DNAPI_VERSION=8", "-DNODE_GYP_MODULE_NAME=fleet_store",
  "-Wall", "-Wextra", "-Werror", "-I", headers, source, "-o", binaryPath], {
  cwd: output,
  env: { PATH: dirname(compiler), LANG: "C", LC_ALL: "C", HOME: output, TMPDIR: output },
  stdio: "inherit",
});
if (JSON.stringify(regular(source, mib)) !== JSON.stringify(sourceBefore)
  || JSON.stringify(regular(compiler, 256 * mib)) !== JSON.stringify(compilerBefore)
  || JSON.stringify(headerTree()) !== JSON.stringify(headersBefore)) throw new Error("Fleet native build input changed");
const binary = regular(binaryPath, 64 * mib, true), elf = binary.data;
if (elf.length < 64 || !elf.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) || elf[4] !== 2 || elf[5] !== 1
  || elf.readUInt16LE(18) !== (architecture === "arm64" ? 183 : 62)) throw new Error("Fleet native output has the wrong ELF architecture");
const manifest = {
  schemaVersion: 1, kind: `momo.fleet-store.${kind}`, platform: "linux", architecture, libc: "glibc", napiVersion: 8,
  sourceSha256: sourceBefore.sha256, headerTreeSha256: headersBefore.sha256, compilerSha256: compilerBefore.sha256,
  binarySha256: binary.sha256, binaryBytes: binary.bytes,
};
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o400 });
if (JSON.stringify(readdirSync(output).sort()) !== JSON.stringify([`${moduleName}.node`, "manifest.json"])) throw new Error("Unexpected Fleet native build output");
chmodSync(binaryPath, 0o555);
chmodSync(manifestPath, 0o444);
chmodSync(output, 0o555);
process.stdout.write(`${JSON.stringify(manifest)}\n`);
