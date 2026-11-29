import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const mib = 1024 * 1024;
const options = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const name = process.argv[index], value = process.argv[index + 1];
  if (!["--compiler", "--output", "--architecture"].includes(name) || !value || options.has(name)) {
    throw new Error("Expected explicit compiler, fresh output and architecture");
  }
  options.set(name, value);
}
if (!["--compiler", "--output", "--architecture"].every(name => options.has(name))) throw new Error("Missing Fleet systemd native build input");
const compiler = options.get("--compiler"), output = options.get("--output"), architecture = options.get("--architecture");
if (process.platform !== "linux" || process.arch !== "arm64" || architecture !== "arm64") {
  throw new Error("Fleet systemd native build requires the explicit matching Linux arm64 architecture");
}

function absolute(path) {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error("Fleet systemd native build inputs must be normalized absolute paths");
}

function directory(path) {
  absolute(path);
  if (realpathSync(path) !== path) throw new Error("Fleet systemd native build directory must be canonical");
  for (let current = path;; current = dirname(current)) {
    if (!lstatSync(current).isDirectory()) throw new Error("Unsafe Fleet systemd native build directory");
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
  if (!bound.isFile() || bound.nlink !== 1n || bound.size <= 0n || bound.size > BigInt(maximum)) throw new Error("Unsafe Fleet systemd native build file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (identity(before) !== identity(bound)) throw new Error("Fleet systemd native build file binding changed");
    const hash = createHash("sha256"), chunk = Buffer.alloc(65536), parts = [];
    let total = 0;
    for (;;) {
      const count = readSync(fd, chunk, 0, chunk.length, total);
      if (!count) break;
      if (count > chunk.length || count > maximum - total || total + count > Number(before.size)) throw new Error("Fleet systemd native build file exceeded its bound");
      const bytes = chunk.subarray(0, count);
      hash.update(bytes);
      if (keepBytes) parts.push(Buffer.from(bytes));
      total += count;
    }
    const after = fstatSync(fd, { bigint: true });
    if (total !== Number(before.size) || identity(before) !== identity(after) || identity(after) !== identity(lstatSync(path, { bigint: true }))) {
      throw new Error("Fleet systemd native build file changed while reading");
    }
    return { sha256: hash.digest("hex"), bytes: total, identity: identity(after), data: keepBytes ? Buffer.concat(parts) : undefined };
  } finally {
    closeSync(fd);
  }
}

absolute(compiler);
absolute(output);
directory(dirname(output));
try {
  lstatSync(output);
  throw new Error("Fleet systemd native output already exists");
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
const sources = fileURLToPath(new URL("../native/fleet-systemd/", import.meta.url));
const sourceNames = ["install.cc", "manager.hh", "launcher.cc", "diagnostic-wire.hh", "diagnostic-gate.cc", "diagnostic-manager.hh", "diagnostic-channel.hh", "diagnostic-gate-owner.hh"];
const sourceInputs = () => Object.fromEntries(sourceNames.map(name => [name, regular(join(sources, name), 4 * mib)]));
const sourceBefore = sourceInputs(), compilerBefore = regular(compiler, 256 * mib);
if ((lstatSync(compiler).mode & 0o111) === 0) throw new Error("Explicit Fleet systemd compiler is not executable");
const assertInputs = () => {
  if (JSON.stringify(sourceInputs()) !== JSON.stringify(sourceBefore)
    || JSON.stringify(regular(compiler, 256 * mib)) !== JSON.stringify(compilerBefore)) throw new Error("Fleet systemd native build input changed");
};
mkdirSync(output, { mode: 0o700 });
const outputBinding = () => {
  directory(output);
  const stat = lstatSync(output, { bigint: true });
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid].join(":");
};
const outputBefore = outputBinding();
const assertOutput = names => {
  if (outputBinding() !== outputBefore || JSON.stringify(readdirSync(output).sort()) !== JSON.stringify([...names].sort())) {
    throw new Error("Unexpected Fleet systemd native build output");
  }
};
const binaryNames = ["fleet-systemd-install", "fleet-systemd-launch", "fleet-diagnostic-gate"];
const environment = { PATH: dirname(compiler), LANG: "C", LC_ALL: "C", HOME: output, TMPDIR: output };
const commands = [
  ["-std=c++17", "-O2", "-static", "-fno-exceptions", "-fno-rtti", "-Wall", "-Wextra", "-Werror", join(sources, "diagnostic-gate.cc"), "-o", join(output,binaryNames[2])],
  ["-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", join(sources, "install.cc"), "-ldl", "-o", join(output, binaryNames[0])],
  ["-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", join(sources, "launcher.cc"), "-o", join(output, binaryNames[1])],
];
const compilerReceipt = { path: compiler, sha256: compilerBefore.sha256, bytes: compilerBefore.bytes };
const sourceReceipts = Object.fromEntries(sourceNames.map(name => [name, { sha256: sourceBefore[name].sha256, bytes: sourceBefore[name].bytes }]));
for (const arguments_ of commands) {
  assertInputs();
  process.stdout.write(`${JSON.stringify({ event: "compile", compiler: compilerReceipt, sources: sourceReceipts, argv: [compiler, ...arguments_], cwd: output, env: environment })}\n`);
  execFileSync(compiler, arguments_, { cwd: output, env: environment, stdio: "inherit", timeout: 60000, killSignal: "SIGKILL" });
  assertInputs();
}
assertOutput(binaryNames);
const binaries = Object.fromEntries(binaryNames.map(name => {
  const binary = regular(join(output, name), 64 * mib, true), elf = binary.data;
  if (elf.length < 64 || !elf.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) || elf[4] !== 2 || elf[5] !== 1 || elf[6] !== 1
    || ![2, 3].includes(elf.readUInt16LE(16)) || elf.readUInt16LE(18) !== 183 || elf.readUInt32LE(20) !== 1 || elf.readUInt16LE(52) !== 64
    || elf.readUInt16LE(54) !== 56 || elf.readUInt16LE(56) === 0 || elf.readBigUInt64LE(32) < 64n
    || elf.readBigUInt64LE(32) + BigInt(elf.readUInt16LE(54) * elf.readUInt16LE(56)) > BigInt(elf.length)) {
    throw new Error("Fleet systemd native output has the wrong ELF architecture or executable header");
  }
  if (name === "fleet-diagnostic-gate") {
    const ph = Number(elf.readBigUInt64LE(32));
    if (elf.readUInt16LE(16) !== 2 || Array.from({length:elf.readUInt16LE(56)}, (_, i) => elf.readUInt32LE(ph+56*i)).some(type => type === 2 || type === 3)) throw new Error("Gate must be a static Linux arm64 executable");
  }
  return [name, { sha256: binary.sha256, bytes: binary.bytes }];
}));
assertInputs();
for (const name of binaryNames) {
  chmodSync(join(output, name), 0o555);
  const checked = regular(join(output, name), 64 * mib);
  if (checked.sha256 !== binaries[name].sha256 || checked.bytes !== binaries[name].bytes) throw new Error("Fleet systemd native output changed");
}
assertOutput(binaryNames);
const manifest = {
  kind: "momo.fleet-systemd-install", version: 1, architecture,
  sources: Object.fromEntries(sourceNames.map(name => [name, sourceBefore[name].sha256])),
  binaries: Object.fromEntries(binaryNames.map(name => [name, binaries[name].sha256])),
};
writeFileSync(join(output, "manifest.json"), `${JSON.stringify(manifest)}\n`, { flag: "wx", mode: 0o444 });
assertOutput([...binaryNames, "manifest.json"]);
chmodSync(output, 0o555);
process.stdout.write(`${JSON.stringify({ event: "built", compiler: compilerReceipt, sources: sourceReceipts, binaries, manifest })}\n`);
