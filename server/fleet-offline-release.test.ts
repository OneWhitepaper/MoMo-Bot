import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, link, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installPrivateFleetRelease, reopenPrivateFleetInstallation } from "./fleet-offline-install.ts";
import { stageFleetOfflineRelease } from "./fleet-offline-release.ts";
import type { FleetRegistryRelease } from "./fleet-registry.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, chmod: vi.fn(actual.chmod), link: vi.fn(actual.link), lstat: vi.fn(actual.lstat), mkdtemp: vi.fn(actual.mkdtemp), rm: vi.fn(actual.rm) };
});

const owned: string[] = [];
afterEach(async () => { for (const directory of owned.splice(0)) await rm(directory, { recursive: true, force: true }); });
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const sourceIdentity = { sourceCommit: "a".repeat(40), dataSchema: 2, readableSchemas: [1, 2] };
const recipeDigest = "d".repeat(64);
const applicationRoot = "payload/node_modules/momobot";
const nativeRoot = `${applicationRoot}/dist-server/native/fleet-store/linux-arm64-gnu`;
const sri = "sha512-" + Buffer.alloc(64, 7).toString("base64");
const dependencies = { example: "1.2.3" };
const engines = { node: ">=24" };
const bin = { momobot: "cli.js" };
const runtimeLock = {
  lockfileVersion: 3,
  packages: { "": { dependencies: { momobot: "file:./momo-candidate.tgz" } },
    "node_modules/example": { version: "1.2.3", resolved: "https://registry.npmjs.org/example/-/example-1.2.3.tgz", integrity: sri } },
};
const runtimeLockBytes = Buffer.from(JSON.stringify(runtimeLock));
const lock = Buffer.from(JSON.stringify({ ...runtimeLock, packages: { ...runtimeLock.packages,
  "node_modules/momobot": { version: "0.1.174", resolved: "file:momo-candidate.tgz", integrity: sri, license: "Apache-2.0", dependencies, bin, engines } } }));
const archiveSha256 = "b".repeat(64), image = "sha256:" + "c".repeat(64);
const identity = { ...sourceIdentity, buildId: "linux-arm64-" + sha(JSON.stringify([
  sourceIdentity.sourceCommit, sourceIdentity.dataSchema, sourceIdentity.readableSchemas, "0.1.174", "v24.19.0", archiveSha256, sha(lock), image, recipeDigest,
])) };
const native = Buffer.alloc(64);
native.write("\x7fELF", 0, "binary"); native.set([2, 1, 1], 4); native.writeUInt16LE(3, 16); native.writeUInt16LE(183, 18);
const nativeManifest = Buffer.from(JSON.stringify({ schemaVersion: 1, kind: "momo.fleet-store.readonly", platform: "linux", architecture: "arm64",
  libc: "glibc", napiVersion: 8, sourceSha256: "e".repeat(64), headerTreeSha256: "f".repeat(64), compilerSha256: "8".repeat(64),
  binarySha256: sha(native), binaryBytes: native.length }));
const provenance = { schemaVersion: 1, sourceCommit: sourceIdentity.sourceCommit, pnpmVersion: "10.33.0", pnpmSha256: "3".repeat(64),
  nodeVersion: "v24.13.0", nodeSha256: "4".repeat(64), platform: "darwin", architecture: "arm64", pnpmLockSha256: "5".repeat(64),
  workspaceConfigSha256: "6".repeat(64), runtimeLockSha256: sha(runtimeLockBytes), nativeSourceSha256: "e".repeat(64), nativeManifestSha256: sha(nativeManifest) };
type Member = { path: string; type?: string; mode?: number; data?: Buffer; link?: string };

function tar(members: Member[]) {
  const parts: Buffer[] = [];
  for (const member of members) {
    const bytes = member.data ?? Buffer.alloc(0), header = Buffer.alloc(512);
    const split = member.path.length > 100 ? member.path.lastIndexOf("/", member.path.length - (member.type === "5" ? 2 : 1)) : -1;
    header.write(member.path.slice(split + 1), 0, 100, "utf8");
    if (split >= 0) header.write(member.path.slice(0, split), 345, 155, "utf8");
    const octal = (at: number, width: number, value: number) => header.write(value.toString(8).padStart(width - 1, "0") + "\0", at, width, "ascii");
    octal(100, 8, member.mode ?? (member.type === "5" ? 0o755 : 0o644)); octal(108, 8, 0); octal(116, 8, 0); octal(124, 12, bytes.length); octal(136, 12, 0);
    header.fill(32, 148, 156); header.write(member.type ?? "0", 156, 1, "ascii");
    if (member.link) header.write(member.link, 157, 100, "utf8");
    header.write("ustar\0", 257, 6, "ascii"); header.write("00", 263, 2, "ascii");
    const sum = header.reduce((total, value) => total + value, 0); header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    parts.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}

type BundleOptions = { metadata?: Record<string, unknown>; application?: Record<string, unknown>; extra?: Member[]; nodeMachine?: number; version?: string };

function bundle(options: BundleOptions = {}) {
  const elf = Buffer.alloc(64); elf.write("\x7fELF", 0, "binary"); elf[4] = 2; elf[5] = 1; elf[6] = 1; elf.writeUInt16LE(options.nodeMachine ?? 183, 18);
  const files: Member[] = [
    { path: "bin/momobot", mode: 0o755, data: Buffer.from("#!/bin/sh\nexit 99\n") },
    { path: "runtime/node", mode: 0o755, data: elf },
    { path: "runtime/LICENSE", data: Buffer.from("Synthetic Node license\n") },
    { path: "payload/package-lock.json", data: lock },
    { path: `${applicationRoot}/package.json`, data: Buffer.from(JSON.stringify({ name: "momobot", private: true, type: "module", version: options.version ?? "0.1.174",
      license: "Apache-2.0", bin, engines, dependencies, momoFleetSource: sourceIdentity, momoFleetBuild: provenance, ...options.application })) },
    { path: `${applicationRoot}/momo-fleet-runtime-lock.json`, data: runtimeLockBytes },
    { path: `${nativeRoot}/manifest.json`, data: nativeManifest },
    { path: `${nativeRoot}/fleet-store.node`, data: native },
    { path: "payload/node_modules/momobot/cli.js", mode: 0o755, data: Buffer.from("throw new Error('This fixture must never execute');\n") },
    { path: "payload/node_modules/momobot/dist-server/index.js", data: Buffer.from("throw new Error('This fixture must never execute');\n") },
    { path: "payload/node_modules/momobot/LICENSE", data: Buffer.from("Synthetic app license\n") },
    { path: "payload/node_modules/momobot/NOTICE", data: Buffer.from("Synthetic app notice\n") },
    ...options.extra ?? [],
  ];
  const paths = new Set<string>();
  for (const file of files) { const parts = file.path.split("/"); for (let n = 1; n < parts.length; n++) paths.add(parts.slice(0, n).join("/")); }
  const directories = [...paths].sort().map(path => ({ path, mode: 0o755 }));
  const sorted = [...files].sort((a, b) => a.path < b.path ? -1 : 1);
  const manifest = { schemaVersion: 1, metadata: { platform: "linux", architecture: "arm64", nodeVersion: "v24.19.0", version: "0.1.174",
    archiveSha256, lockSha256: sha(lock), image, fleet: identity, fleetRecipeSha256: recipeDigest, ...options.metadata },
    directories, files: sorted.map(file => ({ path: file.path, mode: file.mode ?? 0o644, bytes: file.data?.length ?? 0, sha256: sha(file.data ?? Buffer.alloc(0)) })) };
  const members: Member[] = [{ path: "momo-linux-arm64/", type: "5" }, ...directories.map(directory => ({ path: `momo-linux-arm64/${directory.path}/`, type: "5" })),
    ...sorted.map(file => ({ ...file, path: `momo-linux-arm64/${file.path}` })), { path: "momo-linux-arm64/manifest.json", data: Buffer.from(JSON.stringify(manifest)) }];
  return { members, manifest };
}

async function fixture(archive: Buffer = gzipSync(tar(bundle().members))) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "momo-fleet-offline-test-"))); owned.push(root);
  const archivePath = join(root, "approved.tgz"), stageParent = join(root, "stages");
  await writeFile(archivePath, archive, { mode: 0o600 }); await mkdir(stageParent, { mode: 0o700 });
  const release: FleetRegistryRelease = { ...identity, version: "0.1.174", architecture: "arm64", bytes: archive.length, sha256: sha(archive),
    url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v0.1.174/momobot-0.1.174-linux-arm64.tar.gz" };
  return { root, archivePath, stageParent, release, architecture: "arm64" as const };
}

describe("offline Fleet artifact staging", () => {
  it("stages approved content with fixed entry paths while leaving selection and activation unavailable", async () => {
    const input = await fixture(), staged = await stageFleetOfflineRelease(input);
    expect(staged.kind).toBe("verified_offline_stage"); expect(staged.activationAllowed).toBe(false);
    expect(staged.release).toEqual(input.release);
    expect(staged.entrypoint).toEqual({ executable: join(staged.bundlePath, "runtime/node"), arguments: [join(staged.bundlePath, "payload/node_modules/momobot/dist-server/index.js")] });
    expect((await lstat(staged.directory)).mode & 0o777).toBe(0o700);
    expect((await lstat(join(staged.bundlePath, "runtime/node"))).mode & 0o777).toBe(0o755);
    expect(await readFile(staged.entrypoint.arguments[0], "utf8")).toContain("must never execute");
    await expect(lstat(join(staged.bundlePath, ".installed.json"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(join(staged.directory, "staging.json"), "utf8"))).toMatchObject({ activationAllowed: false, artifactSha256: input.release.sha256 });
    await staged.dispose(); expect(await readdir(input.stageParent)).toEqual([]);
    expect(sha(await readFile(input.archivePath))).toBe(input.release.sha256);
  });

  it.each(["archivePath", "stageParent"] as const)("uses the entry-time %s throughout the operation", async field => {
    const input = await fixture(), parent = input.stageParent, archivePath = input.archivePath;
    const unusedParent = join(input.root, "unused"); await mkdir(unusedParent, { mode: 0o700 });
    const pending = stageFleetOfflineRelease(input);
    input[field] = field === "stageParent" ? unusedParent : join(input.root, "unused.tgz");
    const staged = await pending;
    expect(staged.directory).toBe(join(parent, (await readdir(parent))[0]));
    expect(await readdir(unusedParent)).toEqual([]);
    await staged.dispose();
    expect(await readdir(parent)).toEqual([]);
    expect(sha(await readFile(archivePath))).toBe(input.release.sha256);
  });

  it("removes its owned directory if its first permission update fails", async () => {
    const input = await fixture(), failure = new Error("Injected stage permission failure");
    vi.mocked(chmod).mockRejectedValueOnce(failure);
    await expect(stageFleetOfflineRelease(input)).rejects.toBe(failure);
    expect(await readdir(input.stageParent)).toEqual([]);
  });

  it("reports a retained stage when initial identity cannot be confirmed", async () => {
    const input = await fixture();
    const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(lstat).mockImplementation(async (...args) => {
      if (typeof args[0] === "string" && args[0].startsWith(join(input.stageParent, "momo-release-"))) throw new Error("Injected stage stat failure");
      return Reflect.apply(original.lstat, undefined, args);
    });
    try {
      await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "stage_identity_unconfirmed" });
      expect(await readdir(input.stageParent)).toHaveLength(1);
    } finally { vi.mocked(lstat).mockReset(); }
  });

  it("reports an owned stage whose removal fails while preserving the original failure", async () => {
    const input = await fixture(), failure = new Error("Injected stage permission failure");
    vi.mocked(chmod).mockRejectedValueOnce(failure);
    vi.mocked(rm).mockRejectedValueOnce(new Error("Injected stage removal failure"));
    try {
      const result = await stageFleetOfflineRelease(input).catch((error: unknown) => error);
      const retained = await readdir(input.stageParent);
      expect(retained).toHaveLength(1);
      expect(result).toMatchObject({ code: "stage_cleanup_unconfirmed", stageDirectory: join(input.stageParent, retained[0]),
        cause: expect.objectContaining({ errors: expect.arrayContaining([failure]) }) });
    } finally { vi.mocked(rm).mockReset(); }
  });

  it("verifies the outer commitment before decompressing an invalid archive or creating a stage", async () => {
    const input = await fixture(Buffer.from("not a gzip archive")); input.release.sha256 = "0".repeat(64);
    await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "artifact_mismatch" });
    expect(await readdir(input.stageParent)).toEqual([]);
  });

  async function expectIdentityRejection(options: BundleOptions, code: string, selection: Partial<FleetRegistryRelease> = {}) {
    const input = await fixture(gzipSync(tar(bundle(options).members)));
    const directoryCount = vi.mocked(mkdtemp).mock.calls.length;
    await expect(stageFleetOfflineRelease({ ...input, release: { ...input.release, ...selection } })).rejects.toMatchObject({ code });
    expect(mkdtemp).toHaveBeenCalledTimes(directoryCount);
    expect(await readdir(input.stageParent)).toEqual([]);
  }

  it.each([
    ["manifest Fleet identity", { metadata: { fleet: undefined } }],
    ["manifest recipe digest", { metadata: { fleetRecipeSha256: undefined } }],
    ["application source identity", { application: { momoFleetSource: undefined } }],
    ["recipe digest and source marker in a manifest-only artifact", { metadata: { fleetRecipeSha256: undefined }, application: { momoFleetSource: undefined } }],
  ] as const)("rejects a missing %s before creating a stage", async (_name, options) => {
    await expectIdentityRejection(options, "embedded_identity_missing");
  });

  it.each([
    ["manifest source commit", { metadata: { fleet: { ...identity, sourceCommit: "f".repeat(40) } } }],
    ["manifest build ID", { metadata: { fleet: { ...identity, buildId: "different-build" } } }],
    ["manifest data schema", { metadata: { fleet: { ...identity, dataSchema: 3 } } }],
    ["manifest readable schemas", { metadata: { fleet: { ...identity, readableSchemas: [2] } } }],
    ["malformed recipe digest", { metadata: { fleetRecipeSha256: "not-a-sha256" } }],
    ["malformed source marker", { application: { momoFleetSource: null } }],
    ["malformed source schema", { application: { momoFleetSource: { ...sourceIdentity, readableSchemas: [2, 2] } } }],
    ["drift in recipe digest", { metadata: { fleetRecipeSha256: "e".repeat(64) } }],
    ["drift in Node version", { metadata: { nodeVersion: "v24.20.0" } }],
    ["drift in the packaged source commit", { application: { momoFleetSource: { ...sourceIdentity, sourceCommit: "f".repeat(40) } } }],
    ["drift in packaged schema order", { application: { momoFleetSource: { ...sourceIdentity, readableSchemas: [2, 1] } } }],
  ] as const)("rejects %s before creating a stage", async (_name, options) => {
    await expectIdentityRejection(options, "embedded_identity_mismatch");
  });

  it("rejects an agreed build ID that cannot be derived, even with updated file and archive digests", async () => {
    const claimedIdentity = { ...identity, buildId: "linux-arm64-" + "f".repeat(64) };
    await expectIdentityRejection({ metadata: { fleet: claimedIdentity },
      application: { momoFleetSource: { ...sourceIdentity, readableSchemas: [1, 2], dataSchema: 2 }, description: "Updated fixture" } },
    "embedded_identity_mismatch", claimedIdentity);
  });

  it.each([
    ["traversal", { path: "momo-linux-arm64/../outside", data: Buffer.from("bad") }],
    ["absolute path", { path: "/tmp/outside", data: Buffer.from("bad") }],
    ["symbolic link", { path: "momo-linux-arm64/link", type: "2", link: "/tmp/outside" }],
    ["hard link", { path: "momo-linux-arm64/link", type: "1", link: "momo-linux-arm64/runtime/node" }],
    ["device", { path: "momo-linux-arm64/device", type: "3" }],
    ["FIFO", { path: "momo-linux-arm64/fifo", type: "6" }],
    ["GNU long name", { path: "momo-linux-arm64/long", type: "L", data: Buffer.from("ignored") }],
    ["global PAX", { path: "pax", type: "g", data: Buffer.from("13 path=evil\n") }],
    ["setuid mode", { path: "momo-linux-arm64/setuid", mode: 0o4755, data: Buffer.from("bad") }],
    ["unapproved executable", { path: "momo-linux-arm64/bin/surprise", mode: 0o755, data: Buffer.from("bad") }],
  ] as const)("rejects %s without writing any archive member", async (_name, member) => {
    const input = await fixture(gzipSync(tar([...bundle().members, member])));
    await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "invalid_archive" }); expect(await readdir(input.stageParent)).toEqual([]);
  });

  it("refuses duplicate members and invalid checksums", async () => {
    const members = bundle().members;
    for (const archive of [tar([...members, members[1]]), (() => { const bytes = tar(members); bytes[0] ^= 1; return bytes; })()]) {
      const input = await fixture(gzipSync(archive));
      await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "invalid_archive" }); expect(await readdir(input.stageParent)).toEqual([]);
    }
  });

  it("accepts one bounded local PAX path without invoking an archive extractor", async () => {
    const path = `payload/node_modules/momobot/${"x".repeat(85)}.txt`, content = Buffer.from("Long-path fixture\n");
    const source = bundle({ extra: [{ path, data: content }] });
    const value = ` path=momo-linux-arm64/${path}\n`;
    let length = Buffer.byteLength(value) + 1;
    while (length !== Buffer.byteLength(String(length) + value)) length = Buffer.byteLength(String(length) + value);
    const extended = source.members.flatMap(member => member.path === `momo-linux-arm64/${path}`
      ? [{ path: "././@PaxHeader", type: "x", data: Buffer.from(String(length) + value) }, member] : [member]);
    const input = await fixture(gzipSync(tar(extended))), stage = await stageFleetOfflineRelease(input);
    expect(await readFile(join(stage.bundlePath, path))).toEqual(content);
    await stage.dispose(); expect(await readdir(input.stageParent)).toEqual([]);
  });

  it.each(["22 linkpath=/tmp/evil\n", "19 GNU.sparse.size=1\n", "12 path=../x\n", "14 path=first\n15 path=second\n"])("refuses unsupported or malformed PAX record %j", async value => {
    const input = await fixture(gzipSync(tar([{ path: "././@PaxHeader", type: "x", data: Buffer.from(value) }, ...bundle().members])));
    await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "invalid_archive" }); expect(await readdir(input.stageParent)).toEqual([]);
  });

  it("refuses a digest-correct bundle whose declared file contents differ", async () => {
    const source = bundle(); source.members.find(member => member.path.endsWith("dist-server/index.js"))!.data = Buffer.from("changed");
    const input = await fixture(gzipSync(tar(source.members)));
    await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "invalid_bundle" }); expect(await readdir(input.stageParent)).toEqual([]);
  });

  it("rejects replacement of the staged manifest even when its inventory still verifies", async () => {
    const input = await fixture();
    const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(chmod).mockImplementation(async (path, mode) => {
      await original.chmod(path, mode);
      if (typeof path === "string" && path.startsWith(input.stageParent + "/") && path.endsWith("/bundle/manifest.json")) {
        await original.appendFile(path, "\n");
      }
    });
    try {
      await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "invalid_bundle" });
      expect(await readdir(input.stageParent)).toEqual([]);
    } finally { vi.mocked(chmod).mockReset(); }
  });

  it.each([
    ["wrong ELF architecture", { nodeMachine: 62 }],
    ["application version drift", { version: "0.1.175" }],
  ])("refuses %s after archive verification", async (_name, options) => {
    const input = await fixture(gzipSync(tar(bundle(options).members)));
    await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "invalid_bundle" }); expect(await readdir(input.stageParent)).toEqual([]);
  });

  it("rejects a mutable upstream URL and a foreign host architecture", async () => {
    const input = await fixture();
    await expect(stageFleetOfflineRelease({ ...input, release: { ...input.release, url: "https://github.com/milind-soni/OpenMausBot/releases/latest" } })).rejects.toMatchObject({ code: "invalid_release" });
    await expect(stageFleetOfflineRelease({ ...input, architecture: "x64" })).rejects.toMatchObject({ code: "invalid_release" });
    expect(await readdir(input.stageParent)).toEqual([]);
  });

  it("rejects an oversized compressed commitment before reading the source", async () => {
    const input = await fixture(); input.release.bytes = 256 * 1024 ** 2 + 1;
    await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "invalid_release" }); expect(await readdir(input.stageParent)).toEqual([]);
  });

  it("rejects linked archive inputs and writable staging parents while preserving caller data", async () => {
    const input = await fixture(), original = join(input.root, "original.tgz");
    await writeFile(original, await readFile(input.archivePath), { mode: 0o600 }); await rm(input.archivePath); await symlink(original, input.archivePath);
    await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "unsafe_path" });
    await rm(input.archivePath); await link(original, input.archivePath);
    await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "unsafe_path" });
    await rm(input.archivePath); await rm(original); await writeFile(input.archivePath, gzipSync(tar(bundle().members)), { mode: 0o600 });
    await chmod(input.stageParent, 0o777);
    await expect(stageFleetOfflineRelease(input)).rejects.toMatchObject({ code: "unsafe_path" });
    expect(await readdir(input.stageParent)).toEqual([]);
  });
});


describe("private Fleet offline installation", () => {
  async function installation(archive?: Buffer) {
    const input = await fixture(archive), releasesDir = join(input.root, "releases");
    await mkdir(releasesDir, { mode: 0o700 });
    const stage = await stageFleetOfflineRelease(input);
    const pin = { releasesDir, release: input.release, manifestSha256: stage.manifestSha256 };
    return { input, stage, pin, slot: join(releasesDir, `${input.release.version}-${input.release.sha256}`) };
  }

  it("persists a verified content-addressed receipt that a fresh process can reopen after disposing the stage", async () => {
    const { stage, pin, slot, input } = await installation();
    expect(await reopenPrivateFleetInstallation(pin)).toBeNull();
    const installed = await installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir });
    expect(installed).toMatchObject({ kind: "verified_private_installation", activationAllowed: false, reused: false,
      release: input.release, manifestSha256: stage.manifestSha256, receiptPath: join(slot, ".fleet-installation.json") });
    expect(JSON.parse(await readFile(installed.receiptPath, "utf8"))).toMatchObject({ complete: true, activationAllowed: false,
      release: input.release, manifestSha256: stage.manifestSha256 });
    expect((await lstat(installed.receiptPath)).mode & 0o777).toBe(0o400);
    await expect(lstat(join(installed.bundlePath, ".installed.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await stage.dispose();
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      import { reopenPrivateFleetInstallation } from './server/fleet-offline-install.ts';
      console.log(JSON.stringify(await reopenPrivateFleetInstallation(JSON.parse(process.argv[1]))));
    `, JSON.stringify(pin)], { env: { PATH: process.env.PATH, HOME: input.root } });
    expect(JSON.parse(stdout)).toEqual({ ...installed, reused: true });
    expect(await readdir(pin.releasesDir)).toEqual([`${input.release.version}-${input.release.sha256}`]);
  });

  it("reuses the committed directory for simultaneous and repeated requests", async () => {
    const { stage, pin, slot } = await installation();
    const install = () => installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir });
    const results = await Promise.all([install(), install()]);
    expect(results.filter(result => !result.reused)).toHaveLength(1);
    expect(results[0].bundlePath).toBe(results[1].bundlePath);
    expect((await install()).bundlePath).toBe(results[0].bundlePath);
    expect(await readdir(slot)).toHaveLength(2);
    await stage.dispose();
  });

  it("keeps distinct files for distinct approved digests of the same version", async () => {
    const { stage, input, pin } = await installation();
    const other = await fixture(gzipSync(tar(bundle({ extra: [{ path: "different.txt", data: Buffer.from("second candidate\n") }] }).members)));
    const otherStage = await stageFleetOfflineRelease(other);
    expect(other.release.version).toBe(input.release.version);
    const [first, second] = await Promise.all([stage, otherStage].map(stage => installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir })));
    expect(first.bundlePath).not.toBe(second.bundlePath);
    expect(sha(await readFile(join(first.bundlePath, "manifest.json")))).toBe(pin.manifestSha256);
    expect(await readFile(join(second.bundlePath, "different.txt"), "utf8")).toBe("second candidate\n");
    await stage.dispose(); await otherStage.dispose();
  });

  it("refuses copied stage handles and a store inside the stage", async () => {
    const { stage, pin } = await installation(), nested = join(stage.directory, "installation");
    await mkdir(nested, { mode: 0o700 });
    await expect(installPrivateFleetRelease({ stage: { ...stage }, releasesDir: pin.releasesDir })).rejects.toMatchObject({ code: "invalid_stage" });
    await expect(installPrivateFleetRelease({ stage, releasesDir: nested })).rejects.toMatchObject({ code: "unsafe_path" });
    expect(await readdir(nested)).toEqual([]); expect(await readdir(pin.releasesDir)).toEqual([]);
    await stage.dispose();
  });

  it("rejects a stage stored inside its own release slot", async () => {
    const { input, pin, slot, stage } = await installation();
    await mkdir(slot, { mode: 0o700 });
    const nested = await stageFleetOfflineRelease({ ...input, stageParent: slot });
    await expect(installPrivateFleetRelease({ stage: nested, releasesDir: pin.releasesDir })).rejects.toMatchObject({ code: "unsafe_path" });
    expect(await readdir(slot)).toEqual([nested.directory.slice(slot.length + 1)]);
    await nested.dispose(); await stage.dispose();
  });

  it("does not commit a changed stage and permits a clean retry", async () => {
    const { input, stage, pin } = await installation();
    await writeFile(join(stage.bundlePath, "runtime/LICENSE"), "changed");
    await expect(installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir })).rejects.toMatchObject({ code: "invalid_stage" });
    expect(await readdir(pin.releasesDir)).toEqual([]);
    const fresh = await stageFleetOfflineRelease(input);
    expect((await installPrivateFleetRelease({ stage: fresh, releasesDir: pin.releasesDir })).reused).toBe(false);
    await stage.dispose(); await fresh.dispose();
  });

  it("rejects a changed installed file, an alternative manifest pin, and an untrusted link without replacing the installed receipt", async () => {
    const { stage, pin } = await installation();
    const installed = await installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir });
    const receipt = await readFile(installed.receiptPath);
    await expect(reopenPrivateFleetInstallation({ ...pin, manifestSha256: "f".repeat(64) })).rejects.toMatchObject({ code: "installation_conflict" });
    const installedLicense = join(installed.bundlePath, "runtime/LICENSE");
    await writeFile(installedLicense, "changed");
    await expect(reopenPrivateFleetInstallation(pin)).rejects.toMatchObject({ code: "installation_conflict" });
    await rm(installedLicense); await symlink(join(stage.bundlePath, "runtime/LICENSE"), installedLicense);
    await expect(installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir })).rejects.toMatchObject({ code: "installation_conflict" });
    expect(await readFile(installed.receiptPath)).toEqual(receipt);
    await stage.dispose();
  });

  it("refuses permission bits outside the manifest even when the file bytes match", async () => {
    const { stage, pin } = await installation();
    const installed = await installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir });
    const executable = join(installed.bundlePath, "runtime/node");
    await chmod(executable, 0o4755);
    expect((await lstat(executable)).mode & 0o7777).toBe(0o4755);
    await expect(reopenPrivateFleetInstallation(pin)).rejects.toMatchObject({ code: "installation_conflict" });
    await stage.dispose();
  });

  it("requires the installed manifest identity to agree with the separately pinned release", async () => {
    const { stage, pin } = await installation();
    const installed = await installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir });
    const row = JSON.parse(await readFile(installed.receiptPath, "utf8"));
    const alternate = { ...pin.release, sourceCommit: "f".repeat(40) };
    await chmod(installed.receiptPath, 0o600);
    await writeFile(installed.receiptPath, JSON.stringify({ ...row, release: alternate }) + "\n");
    await chmod(installed.receiptPath, 0o400);
    await expect(reopenPrivateFleetInstallation({ ...pin, release: alternate })).rejects.toMatchObject({ code: "installation_conflict" });
    await stage.dispose();
  });

  it("does not follow a receipt symlink or adopt an interrupted foreign candidate", async () => {
    const { stage, pin, slot } = await installation(), receiptPath = join(slot, ".fleet-installation.json");
    await mkdir(slot, { mode: 0o700 });
    const orphan = join(slot, ".candidate-orphan"); await mkdir(orphan, { mode: 0o700 });
    await writeFile(join(orphan, "keep"), "unconfirmed", { mode: 0o600 });
    expect(await reopenPrivateFleetInstallation(pin)).toBeNull();
    const original = join(stage.directory, "staging.json"), content = await readFile(original);
    await symlink(original, receiptPath);
    await expect(installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir })).rejects.toMatchObject({ code: "installation_conflict" });
    expect(await readFile(original)).toEqual(content);
    expect((await lstat(receiptPath)).isSymbolicLink()).toBe(true);
    await rm(receiptPath);
    const installed = await installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir });
    expect(installed.bundlePath).not.toContain(orphan);
    expect(await readFile(join(orphan, "keep"), "utf8")).toBe("unconfirmed");
    await stage.dispose();
  });

  it("reconciles an unconfirmed publication using its stable receipt without a second copy", async () => {
    const { stage, pin, slot } = await installation();
    const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(async (from, to) => {
      await original.link(from, to);
      throw Object.assign(new Error("Injected lost link acknowledgement"), { code: "EIO" });
    });
    await expect(installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir })).rejects.toMatchObject({ code: "publication_unconfirmed" });
    expect(await readdir(slot)).toHaveLength(2);
    expect((await installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir })).reused).toBe(true);
    await stage.dispose();
    expect((await reopenPrivateFleetInstallation(pin))?.reused).toBe(true);
    expect(await readdir(slot)).toHaveLength(2);
  });

  it("cleans the owned candidate after a known receipt conflict and preserves the competing receipt", async () => {
    const { stage, pin, slot } = await installation();
    const original = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(async (from, to) => {
      await writeFile(to, "foreign receipt", { mode: 0o400, flag: "wx" });
      await original.link(from, to);
    });
    await expect(installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir })).rejects.toMatchObject({ code: "installation_conflict" });
    expect(await readdir(slot)).toEqual([".fleet-installation.json"]);
    expect(await readFile(join(slot, ".fleet-installation.json"), "utf8")).toBe("foreign receipt");
    await stage.dispose();
  });

  it.each(["before", "after"] as const)("can recover from a process exit %s receipt publication", async phase => {
    const { input, pin, stage, slot } = await installation();
    const child = promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      import { writeSync } from 'node:fs';
      import { createRequire, syncBuiltinESMExports } from 'node:module';
      const { input, releasesDir, phase } = JSON.parse(process.argv[1]);
      const fs = createRequire(import.meta.url)('node:fs/promises');
      const original = fs.link;
      fs.link = async (from, to) => {
        if (phase === 'after') await original(from, to);
        writeSync(1, phase + ' publication\\n');
        process.kill(process.pid, 'SIGKILL');
      };
      syncBuiltinESMExports();
      const { stageFleetOfflineRelease } = await import('./server/fleet-offline-release.ts');
      const { installPrivateFleetRelease } = await import('./server/fleet-offline-install.ts');
      await installPrivateFleetRelease({ stage: await stageFleetOfflineRelease(input), releasesDir });
    `, JSON.stringify({ input, releasesDir: pin.releasesDir, phase })], { env: { PATH: process.env.PATH, HOME: input.root }, timeout: 8000 });
    await expect(child).rejects.toMatchObject({ signal: "SIGKILL", stdout: `${phase} publication\n` });
    const candidates = (await readdir(slot)).filter(path => path.startsWith(".candidate-"));
    expect(candidates).toHaveLength(1);
    const prior = await reopenPrivateFleetInstallation(pin);
    if (phase === "before") expect(prior).toBeNull();
    else expect(prior?.bundlePath).toBe(join(slot, candidates[0], "bundle"));
    const installed = await installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir });
    expect(installed.reused).toBe(phase === "after");
    if (phase === "after") expect(installed.bundlePath).toBe(prior?.bundlePath);
    else expect(installed.bundlePath).not.toBe(join(slot, candidates[0], "bundle"));
    expect((await readdir(slot)).filter(path => path.startsWith(".candidate-"))).toHaveLength(phase === "before" ? 2 : 1);
    expect(sha(await readFile(input.archivePath))).toBe(input.release.sha256);
    await stage.dispose();
  }, 10_000);

  it("cleans a confirmed failed preparation and can publish a later attempt", async () => {
    const { stage, pin, slot } = await installation();
    const failure = new Error("Injected failed copy permission update");
    vi.mocked(chmod).mockRejectedValueOnce(failure);
    await expect(installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir })).rejects.toBe(failure);
    expect(await reopenPrivateFleetInstallation(pin)).toBeNull();
    expect(await readdir(slot)).toEqual([]);
    expect((await installPrivateFleetRelease({ stage, releasesDir: pin.releasesDir })).reused).toBe(false);
    await stage.dispose();
  });
});
