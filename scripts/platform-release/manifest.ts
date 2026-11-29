import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const components = ["platform", "console", "gateway"] as const;
type Component = typeof components[number];
type FileRecord = { path: string; bytes: number; sha256: string };
type Source = { commit: string; dirty: boolean };
type InputRecord = {
  schemaVersion: 1; component: Component; classification: "local-candidate";
  repositories: Record<string, Source>; inputsSha256: string; inputs: FileRecord[];
  locks: FileRecord[]; migrations: FileRecord[]; buildImages: string[];
  packageVersions: Record<string, string>;
};

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const manifestName = "build-inputs.json";
const dockerfilePath = (component: Component) => `deploy/platform/${component}.Dockerfile`;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const digestPattern = /^[0-9a-f]{64}$/u;
const forbidden = /(?:^|\/)(?:\.[^/]+|enterprise|node_modules|__tests__|__snapshots__|testdata|tests?|fixtures?|dist|coverage|[a-z0-9_-]+\.(?:pem|key|p12|pfx|log|sqlite3?|db|bak|dump)|[^/]+(?:[._](?:test|spec|fixture|snapshot))\.[^/]+)(?:\/|$)/iu;
const goRoots = ["common", "constant", "controller", "dto", "i18n", "logger", "middleware", "model", "oauth", "pkg", "plugins", "relay", "relaykit", "router", "service", "setting", "tokenkit", "types"];
const componentNames = new Set<string>(components);
const coreManifests = ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"];
const commonInputs = ["LICENSE", "NOTICE", "packages/platform-contracts/package.json"];
const platformShared = ["shared/cloud-home-signature.ts", "shared/pairing-code.ts", "packages/phone-protocol/src/pairing-code.ts"];
const platformCommands = ["brand-templates", "cloud-home", "model-access", "platform-operator", "recharge-operator", "runtime-access"];

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 10_000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0" } });
}

async function gitRoot(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error("Source must be an absolute repository path");
  const root = await realpath(path);
  if (await realpath(git(root, "rev-parse", "--show-toplevel").trim()) !== root) throw new Error("Source must be the repository root");
  return root;
}

function sourceAt(root: string): Source {
  const commit = git(root, "rev-parse", "HEAD").trim();
  if (!/^[0-9a-f]{40,64}$/u.test(commit)) throw new Error("Invalid Git source revision");
  return { commit, dirty: git(root, "status", "--porcelain=v1", "--untracked-files=normal").length > 0 };
}

function safeName(path: string): string {
  if (!path || isAbsolute(path) || path.split("/").some(part => !part || part === "." || part === "..") || path.includes("\\") || [...path].some(character => character.charCodeAt(0) < 32)) throw new Error("Invalid release input path");
  return path;
}

async function readInput(root: string, name: string): Promise<Buffer> {
  const path = join(root, safeName(name));
  if (await realpath(path) !== path) throw new Error(`Input symlink refused: ${name}`);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > 32n * 1024n * 1024n) throw new Error(`Unsafe release input type or size: ${name}`);
    const bytes = await handle.readFile();
    const after = await lstat(path, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== BigInt(bytes.length)) throw new Error(`Release input changed: ${name}`);
    return bytes;
  } finally { await handle.close(); }
}

function inventory(root: string, scopes: readonly string[]): string[] {
  return [...new Set(git(root, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...scopes).split("\0").filter(Boolean))].sort();
}

function selectedCoreSources(root: string, component: "console" | "platform"): string[] {
  const scopes = ["packages/platform-contracts/src", ...(component === "platform" ? ["apps/platform/src", "apps/platform/migrations"] : ["apps/console/app", "apps/console/server", "apps/console/public"])];
  return inventory(root, scopes).filter(path => !forbidden.test(path) && (
    /^(?:packages\/platform-contracts|apps\/platform)\/src\/.+\.ts$/u.test(path)
    || /^apps\/platform\/migrations\/\d{4}_[a-z0-9_]+\.sql$/u.test(path)
    || /^apps\/console\/(?:app|server)\/.+\.(?:ts|vue|css)$/u.test(path)
    || /^apps\/console\/public\/.+\.(?:png|svg|ico|woff2|jpe?g|webp)$/u.test(path)
  ));
}

function selectedGatewaySources(root: string): string[] {
  return inventory(root, [...goRoots, "web/src", "web/public"]).filter(path => {
    if (forbidden.test(path) || /(?:^|\/)[^/]+_test\.go$/u.test(path)) return false;
    if (path.startsWith("web/")) return /\.(?:m?[jt]sx?|css|scss|json|md|mdx|png|svg|ico|woff2?|jpe?g|webp|avif|gif)$/u.test(path);
    return /\.(?:go|mod|sum)$/u.test(path) || /^i18n\/locales\/[^/]+\.yaml$/u.test(path)
      || path === "common/log_text.zh-CN.json" || path === "common/limiter/lua/rate_limit.lua" || path.startsWith("plugins/tasks/");
  });
}

function serviceLock(lock: string, component: "console" | "platform"): string {
  const layout = /^(.*?\nimporters:\n)([\s\S]*?)(\npackages:\n[\s\S]*)$/su.exec(lock);
  if (!layout || !lock.startsWith("lockfileVersion: '9.0'\n")) throw new Error("Unsupported workspace lock format");
  const [, header, importers, dependencies] = layout;
  const records = new Map([...importers!.matchAll(/^  ([A-Za-z0-9./-]+):\n([\s\S]*?)(?=^  \S|(?![\s\S]))/gmu)].map(entry => [entry[1], entry[0].trimEnd()]));
  const app = records.get(`apps/${component}`), contracts = records.get("packages/platform-contracts");
  if (!app || !contracts) throw new Error("Service has no locked workspace importer");
  return `${header}\n  .: {}\n\n${app}\n\n${contracts}\n${dependencies}`;
}

function dependenciesFromWorkspace(value: string, component: "console" | "platform"): string {
  const overrides = /(?:^|\n)(overrides:\n(?:  [^\n]+\n)+)/u.exec(value)?.[1];
  if (!overrides) throw new Error("Workspace dependency overrides missing");
  return `packages:\n  - apps/${component}\n  - packages/platform-contracts\n${overrides}`;
}

function contentRecord(path: string, bytes: Buffer): FileRecord {
  return { path, bytes: bytes.length, sha256: sha256(bytes) };
}

function ordered<T extends {path: string}>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function buildImages(dockerfile: Buffer): string[] {
  const images = dockerfile.toString("utf8").split("\n").filter(line => line.startsWith("FROM ")).map(line => line.split(/\s+/u)[1]!);
  if (!images.length || images.some(image => !/^[a-z0-9./:-]+@sha256:[0-9a-f]{64}$/u.test(image))) throw new Error("Dockerfile base image is not digest pinned");
  return [...new Set(images)];
}

function layout(component: string): Component {
  if (!componentNames.has(component)) throw new Error("Choose platform, console, or gateway");
  return component as Component;
}

export async function stageComponent(component: Component, explicitSource: string, output: string, recipeRepository = repo): Promise<InputRecord> {
  const source = await gitRoot(explicitSource);
  const recipes = component === "gateway" ? await gitRoot(recipeRepository) : source;
  const snapshots: Record<string, Source> = { [component === "gateway" ? "gateway" : "core"]: sourceAt(source), ...(component === "gateway" ? { core: sourceAt(recipes) } : {}) };
  const dockerfile = await readInput(recipes, dockerfilePath(component));
  const inputs = new Map<string, Buffer>();
  const versions: Record<string, string> = {};
  const locks: FileRecord[] = [];
  const add = async (name: string) => {
    const bytes = await readInput(source, name); inputs.set(name, bytes); return bytes;
  };
  if (component === "gateway") {
    const required = ["LICENSE", "NOTICE", "THIRD-PARTY-LICENSES.md", "VERSION", "main.go", "go.mod", "go.sum", "relaykit/go.mod", "tokenkit/go.mod",
      "web/package.json", "web/bun.lock", "web/index.html", "web/rsbuild.config.ts", "web/tsconfig.json", "web/tsconfig.app.json", "web/tsconfig.node.json"];
    for (const name of new Set([...required, ...selectedGatewaySources(source)])) await add(name);
    const web = JSON.parse(inputs.get("web/package.json")!.toString("utf8")) as { packageManager: string; version: string };
    const module = inputs.get("go.mod")!.toString("utf8");
    versions.bun = /^bun@(\d+\.\d+\.\d+)$/u.exec(web.packageManager)?.[1] ?? "";
    versions.goMinimum = /^go (\d+\.\d+\.\d+)$/mu.exec(module)?.[1] ?? "";
    versions.goBuild = /FROM golang:(\d+\.\d+\.\d+)-alpine@/u.exec(dockerfile.toString("utf8"))?.[1] ?? "";
    versions.gatewayWeb = web.version;
    if (!versions.bun || !versions.goMinimum || !versions.goBuild || !dockerfile.toString("utf8").includes(`FROM oven/bun:${versions.bun}@`)) throw new Error("Gateway build toolchain version mismatch");
    versions.gateway = `momo-local.${snapshots.gateway!.commit.slice(0, 12)}`;
    inputs.set("VERSION", Buffer.from(`${versions.gateway}\n`));
    for (const name of ["go.mod", "go.sum", "relaykit/go.mod", "relaykit/go.sum", "tokenkit/go.mod", "tokenkit/go.sum", "web/bun.lock"]) {
      const bytes = inputs.get(name); if (bytes) locks.push(contentRecord(name, bytes));
    }
    if (!inputs.has("model/momo_management.go")) throw new Error("Gateway source does not contain the MoMo management extension");
  } else {
    const [rootPackage, workspace, lock] = await Promise.all(coreManifests.map(name => readInput(source, name)));
    const originalRoot = JSON.parse(rootPackage!.toString("utf8")) as { packageManager: string; version: string };
    if (!/^pnpm@\d+\.\d+\.\d+$/u.test(originalRoot.packageManager) || !dockerfile.toString("utf8").includes(`corepack install --global ${originalRoot.packageManager}`)) throw new Error("Component package-manager version mismatch");
    versions.node = /FROM node:(\d+\.\d+\.\d+)-alpine/u.exec(dockerfile.toString("utf8"))?.[1] ?? "";
    if (!versions.node) throw new Error("Component Node version missing");
    versions.pnpm = originalRoot.packageManager.slice("pnpm@".length);
    versions.core = originalRoot.version;
    inputs.set("package.json", Buffer.from(`${JSON.stringify({ name: `momo-${component}-build`, private: true, type: "module", packageManager: originalRoot.packageManager })}\n`));
    inputs.set("pnpm-workspace.yaml", Buffer.from(dependenciesFromWorkspace(workspace!.toString("utf8"), component)));
    inputs.set("pnpm-lock.yaml", Buffer.from(serviceLock(lock!.toString("utf8"), component)));
    locks.push(contentRecord("source/pnpm-lock.yaml", lock!), contentRecord("pnpm-lock.yaml", inputs.get("pnpm-lock.yaml")!));
    for (const name of commonInputs) await add(name);
    const app = JSON.parse((await add(`apps/${component}/package.json`)).toString("utf8")) as { version: string; dependencies: Record<string, string> };
    versions[component] = app.version;
    if (component === "console") {
      versions.nuxt = app.dependencies.nuxt!;
      for (const name of ["LICENSE.template", "nuxt.config.ts", "tsconfig.json"]) await add(`apps/console/${name}`);
      for (const name of platformShared.slice(1)) await add(name);
    } else {
      for (const name of platformShared) await add(name);
      for (const command of platformCommands) await add(`apps/platform/scripts/${command}.ts`);
    }
    for (const name of selectedCoreSources(source, component)) await add(name);
  }
  inputs.set(dockerfilePath(component), dockerfile);
  const files = ordered([...inputs].map(([path, bytes]) => contentRecord(path, bytes)));
  const receipt: InputRecord = { schemaVersion: 1, component, classification: "local-candidate", repositories: snapshots,
    inputsSha256: sha256(JSON.stringify(files)), inputs: files, locks: ordered(locks), migrations: files.filter(file => file.path.startsWith("apps/platform/migrations/")),
    buildImages: buildImages(dockerfile), packageVersions: versions };
  if (!isAbsolute(output) || resolve(output) !== output || await realpath(dirname(output)) !== dirname(output)) throw new Error("Output must be a new canonical absolute directory");
  if (output === source || output.startsWith(source + sep) || output === recipes || output.startsWith(recipes + sep)) throw new Error("Stage outside the source repositories");
  if (sourceAt(source).commit !== snapshots[component === "gateway" ? "gateway" : "core"]!.commit || (component === "gateway" && sourceAt(recipes).commit !== snapshots.core!.commit)) throw new Error("Source HEAD changed during staging");
  await mkdir(output, { mode: 0o700 });
  for (const [path, bytes] of inputs) {
    const target = join(output, path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, bytes, { flag: "wx", mode: 0o600 });
  }
  await writeFile(join(output, manifestName), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return receipt;
}

async function walkContext(root: string): Promise<string[]> {
  const found: string[] = [];
  async function visit(dir: string) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const target = join(dir, item.name);
      if (item.isDirectory()) await visit(target);
      else if (item.isFile()) found.push(relative(root, target).split(sep).join("/"));
      else throw new Error(`Unexpected staged input type: ${item.name}`);
    }
  }
  await visit(root);
  return found.sort();
}

export async function verifyStage(directory: string): Promise<InputRecord> {
  const root = await realpath(directory);
  const receipt = JSON.parse((await readInput(root, manifestName)).toString("utf8")) as InputRecord;
  if (receipt.schemaVersion !== 1 || receipt.classification !== "local-candidate") throw new Error("Invalid build input manifest");
  layout(receipt.component);
  if (!Array.isArray(receipt.inputs) || !receipt.inputs.length || receipt.inputs.length > 10_000) throw new Error("Invalid build input inventory");
  const names = receipt.inputs.map(entry => safeName(entry.path));
  const expected = [...new Set([...names, manifestName])].sort();
  if (expected.length !== names.length + 1 || JSON.stringify(await walkContext(root)) !== JSON.stringify(expected)) throw new Error("Staged input inventory changed");
  const observed: FileRecord[] = [];
  for (const name of [...names].sort()) observed.push(contentRecord(name, await readInput(root, name)));
  if (JSON.stringify(observed) !== JSON.stringify(receipt.inputs) || sha256(JSON.stringify(observed)) !== receipt.inputsSha256) throw new Error("Staged input checksum changed");
  return receipt;
}

async function artifactRecord(path: string) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw new Error("Artifact must be an exact absolute regular file");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > 16n * 1024n ** 3n) throw new Error("Invalid artifact file");
    const hash = createHash("sha256");
    let length = 0n;
    for await (const chunk of createReadStream(path, { fd: file.fd, autoClose: false })) { hash.update(chunk); length += BigInt(chunk.length); }
    const after = await lstat(path, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size || before.size !== length) throw new Error("Artifact changed during hashing");
    return { file: basename(path), bytes: Number(before.size), sha256: hash.digest("hex") };
  } finally { await file.close(); }
}

export async function recordArtifact(context: string, imageId: string, archive: string, output: string) {
  if (!imageId.startsWith("sha256:") || !digestPattern.test(imageId.slice(7))) throw new Error("Provide exact image ID from the local daemon");
  const directory = await realpath(context), target = resolve(output);
  if (!isAbsolute(output) || target.startsWith(directory + sep)) throw new Error("Artifact receipt must be outside the build context");
  const inputs = await verifyStage(directory);
  const artifact = await artifactRecord(archive);
  const document = { ...inputs, artifact: { format: "docker-image-archive", imageId, ...artifact } };
  await writeFile(target, `${JSON.stringify(document, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return document;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, ...args] = process.argv.slice(2);
  if (action === "stage" && args.length === 3) {
    const receipt = await stageComponent(layout(args[0]!), args[1]!, args[2]!);
    process.stdout.write(`${receipt.component} input SHA-256 ${receipt.inputsSha256}\n`);
  } else if (action === "verify" && args.length === 1) {
    const receipt = await verifyStage(args[0]!);
    process.stdout.write(`${receipt.component} input SHA-256 ${receipt.inputsSha256}\n`);
  } else if (action === "record" && args.length === 4) {
    const receipt = await recordArtifact(args[0]!, args[1]!, args[2]!, args[3]!);
    process.stdout.write(`${receipt.component} archive SHA-256 ${receipt.artifact.sha256}\n`);
  } else {
    process.stderr.write("Usage: manifest.ts stage COMPONENT /absolute/repo /absolute/new-context | verify CONTEXT | record CONTEXT IMAGE_ID /absolute/archive /absolute/new-receipt.json\n");
    process.exitCode = 2;
  }
}
