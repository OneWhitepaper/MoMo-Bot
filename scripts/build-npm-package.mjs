// Assemble the private MoMo bot CLI package. Run `npm pack` in release/npm
// to make a tarball for local installation.
import { closeSync, constants, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FLEET_RUNTIME_LOCK, lockFleetApplication, sha256 } from "./platform-release/linux-offline-core.mjs";


export const FLEET_NATIVE_TARGETS = Object.freeze(["linux-arm64-gnu", "linux-x64-gnu"]);
const FLEET_NATIVE_FIELDS = Object.freeze(["schemaVersion", "kind", "platform", "architecture", "libc", "napiVersion", "sourceSha256", "headerTreeSha256", "compilerSha256", "binarySha256", "binaryBytes"]);
const HASH = /^[0-9a-f]{64}$/;
const MAX_BINARY_BYTES = 64 * 1024 * 1024;

function safeAbsoluteDirectory(path) {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error("Fleet native directory must be canonical and absolute");
  let current = path;
  for (;;) {
    if (!lstatSync(current).isDirectory()) throw new Error("Unsafe Fleet native ancestor");
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function readSealedFile(path, maxBytes) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o222n) !== 0n || before.size < 1n || before.size > BigInt(maxBytes)) throw new Error("Unsafe Fleet native file");
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) throw new Error("Incomplete Fleet native file");
      offset += read;
    }
    const after = fstatSync(fd, { bigint: true });
    if (["dev", "ino", "mode", "uid", "gid", "nlink", "size", "mtimeNs", "ctimeNs"].some(key => before[key] !== after[key])) throw new Error("Fleet native file changed during validation");
    const bound = lstatSync(path, { bigint: true });
    if (!bound.isFile() || bound.dev !== after.dev || bound.ino !== after.ino) throw new Error("Fleet native file binding changed");
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function parseFlatManifest(bytes) {
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  let offset = 0;
  const whitespace = () => { while (/[ \t\r\n]/.test(source[offset] ?? "") && offset < source.length) offset++; };
  const take = value => { whitespace(); if (source[offset++] !== value) throw new Error("Invalid Fleet native manifest syntax"); };
  const string = () => {
    whitespace();
    const match = /^"(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/.exec(source.slice(offset));
    if (!match || [...match[0]].some(character => character.codePointAt(0) < 32)) throw new Error("Invalid Fleet native manifest string");
    offset += match[0].length;
    return JSON.parse(match[0]);
  };
  const result = Object.create(null);
  take("{");
  for (;;) {
    const key = string();
    if (Object.hasOwn(result, key) || !FLEET_NATIVE_FIELDS.includes(key)) throw new Error("Unknown or duplicate Fleet native manifest field");
    take(":");
    whitespace();
    if (source[offset] === '"') result[key] = string();
    else {
      const match = /^(?:0|[1-9][0-9]*)/.exec(source.slice(offset));
      if (!match) throw new Error("Invalid Fleet native manifest value");
      offset += match[0].length;
      result[key] = Number(match[0]);
    }
    whitespace();
    if (source[offset] === "}") { offset++; break; }
    take(",");
  }
  whitespace();
  if (offset !== source.length || Object.keys(result).length !== FLEET_NATIVE_FIELDS.length) throw new Error("Invalid Fleet native manifest fields");
  return result;
}

function validateNativeTarget(directory, target, kind) {
  if (!FLEET_NATIVE_TARGETS.includes(target)) throw new Error("Unsupported Fleet native target");
  safeAbsoluteDirectory(directory);
  const binaryName = kind === "owner" ? "fleet-store-owner.node" : "fleet-store.node";
  const names = readdirSync(directory).sort();
  if (JSON.stringify(names) !== JSON.stringify([binaryName, "manifest.json"])) throw new Error("Unknown or missing Fleet native asset");
  const manifest = parseFlatManifest(readSealedFile(join(directory, "manifest.json"), 8192));
  if (manifest.schemaVersion !== 1 || manifest.kind !== `momo.fleet-store.${kind}` || manifest.platform !== "linux" || manifest.architecture !== target.split("-")[1] || manifest.libc !== "glibc" || manifest.napiVersion !== 8) throw new Error("Incompatible Fleet native manifest");
  for (const key of ["sourceSha256", "headerTreeSha256", "compilerSha256", "binarySha256"]) {
    if (typeof manifest[key] !== "string" || !HASH.test(manifest[key])) throw new Error("Invalid Fleet native digest");
  }
  if (!Number.isSafeInteger(manifest.binaryBytes) || manifest.binaryBytes <= 0 || manifest.binaryBytes > MAX_BINARY_BYTES) throw new Error("Invalid Fleet native binary size");
  const binary = readSealedFile(join(directory, binaryName), MAX_BINARY_BYTES);
  if (binary.length !== manifest.binaryBytes || sha256(binary) !== manifest.binarySha256) throw new Error("Fleet native binary digest mismatch");
  return Object.fromEntries(FLEET_NATIVE_FIELDS.map(key => [key, manifest[key]]));
}

export function validateFleetNativeTarget(directory, target) { return validateNativeTarget(directory, target, "readonly"); }
export function validateFleetOwnerNativeTarget(directory, target) { return validateNativeTarget(directory, target, "owner"); }

function validateNativeTree(serverDirectory, kind) {
  const directory = join(serverDirectory, "native", kind === "owner" ? "fleet-store-owner" : "fleet-store");
  try { lstatSync(directory); } catch (error) { if (error?.code === "ENOENT") return []; throw error; }
  safeAbsoluteDirectory(directory);
  return readdirSync(directory).sort().map(target => ({ target, manifest: validateNativeTarget(join(directory, target), target, kind) }));
}

export function validateFleetNativeTree(serverDirectory) { return validateNativeTree(serverDirectory, "readonly"); }
export function validateFleetOwnerNativeTree(serverDirectory) { return validateNativeTree(serverDirectory, "owner"); }

function gitBytes(root, ...args) {
  return execFileSync("git", ["-c", "core.fsmonitor=false", "-c", "core.ignoreStat=false", "-C", root, ...args], {
    timeout: 10_000, maxBuffer: 16 * 1024 ** 2, env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0" },
  });
}

function fleetSource(root) {
  const git = (...args) => gitBytes(root, ...args).toString("utf8").trim();
  if (git("rev-parse", "--show-toplevel") !== root || git("status", "--porcelain=v1", "--untracked-files=all")) {
    throw new Error("Fleet npm assembly requires a clean frozen source checkout");
  }
  if (git("ls-files", "-v", "-z").split("\0").some(entry => entry && !entry.startsWith("H "))) throw new Error("Fleet build index contains skipped or unchecked files");
  const sourceCommit = git("rev-parse", "HEAD");
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) throw new Error("Invalid Fleet source revision");
  const frozen = (path) => {
    const bytes = gitBytes(root, "show", `${sourceCommit}:${path}`);
    if (!lstatSync(join(root, path)).isFile() || !readFileSync(join(root, path)).equals(bytes)) throw new Error(`Fleet source differs from its commit: ${path}`);
    return bytes;
  };
  const { dataSchema, readableSchemas } = JSON.parse(frozen("deploy/fleet/workspace-schema.json"));
  const runtimeLock = frozen("deploy/fleet/runtime-package-lock.json");
  const pnpmLockSha256 = sha256(frozen("pnpm-lock.yaml"));
  const workspaceConfigSha256 = sha256(frozen("pnpm-workspace.yaml"));
  const nativeSourceSha256 = sha256(frozen("native/fleet-store/fleet-store.cc"));
  const manager = /^pnpm@(\d+\.\d+\.\d+)$/.exec(JSON.parse(frozen("package.json")).packageManager);
  if (!manager || !/^v24\.\d+\.\d+$/.test(process.version) || !["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch)) throw new Error("Unexpected Fleet source build tool requirements");
  return { marker: { sourceCommit, dataSchema, readableSchemas }, runtimeLock, pnpmLockSha256, workspaceConfigSha256, nativeSourceSha256, pnpmVersion: manager[1] };
}

function absent(path) {
  try { lstatSync(path); return false; } catch (error) { if (error.code === "ENOENT") return true; throw error; }
}

function assertFreshFleetSource(root) {
  const untracked = gitBytes(root, "ls-files", "--others", "-z").toString("utf8").split("\0").filter(Boolean);
  if (untracked.length) throw new Error(`Unexpected untracked Fleet source input: ${untracked[0]}`);
  function visit(directory) {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, item.name);
      if (item.name === ".git") continue;
      if (["node_modules", ".npmrc", ".pnpmfile.cjs", "pnpmfile.cjs", ".pnpmfile.mjs", "pnpmfile.mjs"].includes(item.name)
        || item.name === ".env" || (item.name.startsWith(".env.") && item.name !== ".env.example")) {
        throw new Error(`Unexpected dependency or environment input: ${relative(root, path)}`);
      }
      if (item.isDirectory()) visit(path);
    }
  }
  if (!["dist", "dist-server", "release"].every(path => absent(join(root, path)))) throw new Error("Fleet build outputs already exist");
  visit(root);
}

function buildFleetOutputs(root, input) {
  const home = process.env.HOME;
  if (!home || !isAbsolute(home) || realpathSync(home) !== home || !home.startsWith(`${root}${sep}`)) throw new Error("Fleet build HOME must be inside the fresh checkout");
  if (lstatSync(home).mode & 0o077 || readdirSync(home).length !== 0) throw new Error("Fleet build HOME must be empty and private");
  assertFreshFleetSource(root);
  const pnpm = process.env.MOMO_FLEET_PNPM_JS;
  const store = process.env.MOMO_FLEET_PNPM_STORE;
  if (!pnpm || !isAbsolute(pnpm) || realpathSync(pnpm) !== pnpm || !lstatSync(pnpm).isFile() || pnpm.startsWith(`${root}${sep}`)) throw new Error("Select a canonical pnpm CLI outside the source with MOMO_FLEET_PNPM_JS");
  if (!store) throw new Error("Select a populated offline pnpm store with MOMO_FLEET_PNPM_STORE");
  safeAbsoluteDirectory(store);
  if (store.startsWith(`${root}${sep}`)) throw new Error("Select a pnpm store outside the source");
  const fleetNativeInput = process.env.MOMO_FLEET_NATIVE_INPUT;
  if (!fleetNativeInput) throw new Error("Select a frozen Linux arm64 Fleet native input with MOMO_FLEET_NATIVE_INPUT");
  const nativeBefore = validateFleetNativeTarget(fleetNativeInput, "linux-arm64-gnu");
  if (nativeBefore.sourceSha256 !== input.nativeSourceSha256) throw new Error("Fleet native input does not match the frozen source");
  const scratch = mkdtempSync(join(home, "build-"));
  const env = { HOME: home, USERPROFILE: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TMPDIR: scratch, NODE_DISABLE_COMPILE_CACHE: "1", CI: "true",
    XDG_CONFIG_HOME: join(scratch, "config"), XDG_DATA_HOME: join(scratch, "data"), XDG_CACHE_HOME: join(scratch, "cache"),
    NPM_CONFIG_USERCONFIG: "/dev/null", NPM_CONFIG_GLOBALCONFIG: "/dev/null" };
  const pnpmSha256 = sha256(readFileSync(pnpm));
  const nodeSha256 = sha256(readFileSync(process.execPath));
  const pnpmArgs = [pnpm, "--config.manage-package-manager-versions=false"];
  const version = execFileSync(process.execPath, [...pnpmArgs, "--version"], { cwd: root, env, encoding: "utf8", timeout: 30_000 }).trim();
  if (version !== input.pnpmVersion) throw new Error(`Fleet build requires pnpm ${input.pnpmVersion}`);
  execFileSync(process.execPath, [...pnpmArgs, "install", "--offline", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile",
    "--config.verify-store-integrity=true", "--package-import-method=copy", "--store-dir", store], { cwd: root, env, stdio: "inherit", timeout: 300_000 });
  for (const args of [
    ["node_modules/typescript/bin/tsc", "-p", "tsconfig.server.build.json"],
    ["scripts/bundle-server.mjs", "--fleet-native-input", fleetNativeInput, "--fleet-native-target", "linux-arm64-gnu"],
    ["node_modules/vite/bin/vite.js", "build"],
  ]) execFileSync(process.execPath, args, { cwd: root, env, stdio: "inherit", timeout: 300_000 });
  const slot = join(root, "dist-server/native/fleet-store/linux-arm64-gnu");
  const nativeAfter = validateFleetNativeTarget(slot, "linux-arm64-gnu");
  if (JSON.stringify(nativeAfter) !== JSON.stringify(nativeBefore)) throw new Error("Fleet native input changed during build");
  if (sha256(readFileSync(pnpm)) !== pnpmSha256 || sha256(readFileSync(process.execPath)) !== nodeSha256) throw new Error("Fleet build tool changed during build");
  return { schemaVersion: 1, sourceCommit: input.marker.sourceCommit, pnpmVersion: version, pnpmSha256, nodeVersion: process.version, nodeSha256,
    platform: process.platform, architecture: process.arch, pnpmLockSha256: input.pnpmLockSha256, workspaceConfigSha256: input.workspaceConfigSha256,
    runtimeLockSha256: sha256(input.runtimeLock), nativeSourceSha256: input.nativeSourceSha256, nativeManifestSha256: sha256(readSealedFile(join(slot, "manifest.json"), 8192)) };
}

function assembleNpmPackage(fleet) {
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "release", "npm");
const app = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const input = fleet ? fleetSource(root) : undefined;
const external = ["@1password/sdk", "@duckdb/node-api", "@resvg/resvg-js"];
const runtimeLock = input && JSON.parse(input.runtimeLock);
const dependencies = Object.fromEntries(external.map(name => [name, fleet ? runtimeLock.packages?.[`node_modules/${name}`]?.version : app.dependencies[name]]));
let momoFleetBuild;
if (input) {
  for (const name of external) if (!dependencies[name] || dependencies[name] !== app.dependencies[name]) throw new Error(`Fleet lock and workspace dependency disagree: ${name}`);
  lockFleetApplication(runtimeLock, { name: app.name, version: app.version, private: true, type: "module", license: "Apache-2.0", engines: { node: ">=24" }, bin: { [app.name]: "cli.js" }, dependencies }, "sha512-" + Buffer.alloc(64).toString("base64"));
  momoFleetBuild = buildFleetOutputs(root, input);
  if (JSON.stringify(fleetSource(root)) !== JSON.stringify(input)) throw new Error("Fleet source changed during build");
}
const nativeBefore = validateFleetNativeTree(join(root, "dist-server"));
const ownerBefore = validateFleetOwnerNativeTree(join(root, "dist-server"));

for (const required of ["dist-server/index.js", "dist-server/openmausbot.js", "dist/index.html"]) {
  if (!existsSync(join(root, required))) {
    console.error(`missing ${required}: run \`pnpm build:server && pnpm exec vite build\` first`);
    process.exit(1);
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const serverDist = join(root, "dist-server");
cpSync(serverDist, join(out, "dist-server"), {
  recursive: true,
  filter: (source) => relative(serverDist, source).split(sep)[0] !== "enterprise",
});
const nativeAfter = validateFleetNativeTree(join(out, "dist-server"));
if (JSON.stringify(nativeAfter) !== JSON.stringify(nativeBefore)) throw new Error("Fleet native staging changed during package assembly");
if (JSON.stringify(validateFleetOwnerNativeTree(join(out, "dist-server"))) !== JSON.stringify(ownerBefore)) throw new Error("Fleet owner native staging changed during package assembly");
if (input) writeFileSync(join(out, FLEET_RUNTIME_LOCK), input.runtimeLock, { flag: "wx", mode: 0o644 });
cpSync(join(root, "dist"), join(out, "dist"), { recursive: true });
if (existsSync(join(root, "skills"))) cpSync(join(root, "skills"), join(out, "skills"), { recursive: true });
for (const file of ["LICENSE", "NOTICE"]) cpSync(join(root, file), join(out, file));

// The bin lives next to the bundle so serverEntry() finds index.js by path.
writeFileSync(join(out, "cli.js"), `#!/usr/bin/env node\nprocess.env.OMB_CLI_PREFIX ??= ${JSON.stringify(app.name)};\nawait import("./dist-server/openmausbot.js");\n`);

writeFileSync(
  join(out, "package.json"),
  JSON.stringify(
    {
      name: app.name,
      private: true,
      version: app.version,
      description: "Run the MoMo bot server and pair your devices to it",
      license: "Apache-2.0",
      type: "module",
      bin: { [app.name]: "cli.js" },
      // Never bundled, so npm installs them beside the server: DuckDB and
      // resvg are native addons that npm picks per platform from their
      // optional packages, and the 1Password SDK reads its WebAssembly core
      // from beside itself.
      dependencies,
      files: ["cli.js", "dist-server", "dist", "skills", "LICENSE", "NOTICE", "README.md", ...(input ? [FLEET_RUNTIME_LOCK] : [])],
      engines: { node: ">=24" },
      momoFleetSource: input?.marker,
      momoFleetBuild,
      repository: app.repository,
      homepage: app.homepage,
      keywords: ["momobot", "agents", "self-hosted", "server"],
    },
    null,
    2,
  ) + "\n",
);

writeFileSync(
  join(out, "README.md"),
  `# MoMo bot CLI

Requires Node 24+. Install the tarball you built locally:

\`\`\`sh
npm install -g ./momobot-${app.version}.tgz
momobot
\`\`\`

Run \`momobot --help\` for commands. Use \`momobot serve --data-dir <path>\`
to choose the server's data directory explicitly.

Source and documentation: ${app.homepage}
`,
);

}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [flag, ...extra] = process.argv.slice(2);
  if ((flag !== undefined && flag !== "--fleet-source") || extra.length > 0) throw new Error("Usage: build-npm-package.mjs [--fleet-source]");
  assembleNpmPackage(flag === "--fleet-source");
}
