import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./build-fleet-systemd-native.mjs", import.meta.url));
const linuxArm64 = process.platform === "linux" && process.arch === "arm64";
const sourceNames = ["install.cc", "manager.hh", "launcher.cc", "diagnostic-gate.cc", "diagnostic-wire.hh", "diagnostic-manager.hh", "diagnostic-channel.hh", "diagnostic-gate-owner.hh"];
const binaryNames = ["fleet-systemd-install", "fleet-systemd-launch", "fleet-diagnostic-gate"];
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "momo-systemd-builder-")));
  t.after(() => {
    const writable = path => {
      if (!lstatSync(path).isDirectory()) return;
      chmodSync(path, 0o700);
      for (const name of readdirSync(path)) writable(join(path, name));
    };
    writable(root);
    rmSync(root, { recursive: true, force: true });
  });
  const scripts = join(root, "scripts"), sources = join(root, "native/fleet-systemd"), tools = join(root, "tools");
  for (const path of [scripts, sources, tools]) mkdirSync(path, { recursive: true });
  copyFileSync(script, join(scripts, "build-fleet-systemd-native.mjs"));
  for (const name of sourceNames) writeFileSync(join(sources, name), `fixture ${name}\n`);
  const compiler = join(tools, "compiler"), output = join(root, "output");
  writeFileSync(compiler, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const behavior = JSON.parse(readFileSync(join(root, "behavior.json")));
appendFileSync(join(root, "calls.jsonl"), JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }) + "\\n");
if (behavior.exit) { process.stderr.write("fixture compiler refused\\n"); process.exit(behavior.exit); }
const output = process.argv[process.argv.indexOf("-o") + 1];
const gate = output.endsWith("/fleet-diagnostic-gate");
const elf = Buffer.alloc(120);
elf.set([127, 69, 76, 70, 2, 1, 1]);
elf.writeUInt16LE(gate ? (behavior.gateType ?? 2) : 3, 16); elf.writeUInt16LE(behavior.machine ?? 183, 18); elf.writeUInt32LE(1, 20);
elf.writeBigUInt64LE(64n, 32); elf.writeUInt16LE(64, 52); elf.writeUInt16LE(56, 54); elf.writeUInt16LE(1, 56);
elf.writeUInt32LE(gate ? (behavior.gateSegment ?? 1) : 1, 64); elf.writeBigUInt64LE(120n, 96); elf.writeBigUInt64LE(120n, 104);
if (!gate || !behavior.omitGate) writeFileSync(output, elf);
if (behavior.change) appendFileSync(join(root, behavior.change), "changed\\n");
if (behavior.extra) writeFileSync(join(dirname(output), "unexpected"), "extra");
`);
  chmodSync(compiler, 0o700);
  writeFileSync(join(root, "behavior.json"), "{}\n");
  const run = (extra = [], env = {}) => spawnSync(process.execPath, [join(scripts, "build-fleet-systemd-native.mjs"),
    "--compiler", compiler, "--output", output, "--architecture", "arm64", ...extra], {
    encoding: "utf8", env: { ...process.env, ...env }, timeout: 15000,
  });
  const behavior = value => writeFileSync(join(root, "behavior.json"), JSON.stringify(value));
  return { root, sources, compiler, output, run, behavior };
}

test("requires all explicit inputs before attempting a build", () => {
  const result = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing Fleet systemd native build input/u);
});

test("rejects duplicate and unsupported flags", () => {
  for (const argv of [["--compiler", "/compiler", "--compiler", "/other"], ["--headers", "/headers"]]) {
    const result = spawnSync(process.execPath, [script, ...argv], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Expected explicit compiler, fresh output and architecture/u);
  }
});

test("rejects x64 instead of implying support", () => {
  const result = spawnSync(process.execPath, [script, "--compiler", "/compiler", "--output", "/output", "--architecture", "x64"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /matching Linux arm64/u);
});

test("refuses non-Linux-arm64 hosts", { skip: linuxArm64 }, () => {
  const result = spawnSync(process.execPath, [script, "--compiler", "/compiler", "--output", "/output", "--architecture", "arm64"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /matching Linux arm64/u);
});

test("publishes exactly the authority manifest and three digested ELF executables", { skip: !linuxArm64 }, t => {
  const f = fixture(t);
  const result = f.run([], { CPATH: "/untrusted-headers", CXXFLAGS: "-march=untrusted", FLEET_UNTRUSTED: "present" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(f.output).sort(), [...binaryNames, "manifest.json"].sort());
  const manifest = JSON.parse(readFileSync(join(f.output, "manifest.json")));
  assert.deepEqual(Object.keys(manifest).sort(), ["architecture", "binaries", "kind", "sources", "version"]);
  assert.equal(manifest.kind, "momo.fleet-systemd-install");
  assert.equal(manifest.version, 1);
  assert.equal(manifest.architecture, "arm64");
  assert.deepEqual(manifest.sources, Object.fromEntries(sourceNames.map(name => [name, hash(join(f.sources, name))])));
  assert.deepEqual(manifest.binaries, Object.fromEntries(binaryNames.map(name => [name, hash(join(f.output, name))])));
  assert.equal(lstatSync(f.output).mode & 0o777, 0o555);
  assert.equal(lstatSync(join(f.output, "manifest.json")).mode & 0o777, 0o444);
  for (const name of binaryNames) assert.equal(lstatSync(join(f.output, name)).mode & 0o777, 0o555);
  const calls = readFileSync(join(f.root, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.deepEqual(call.env, { PATH: dirname(f.compiler), LANG: "C", LC_ALL: "C", HOME: f.output, TMPDIR: f.output });
    assert.equal(call.cwd, f.output);
  }
  const common = ["-std=c++17", "-O2"], warnings = ["-Wall", "-Wextra", "-Werror"];
  assert.deepEqual(calls.map(call => call.argv), [
    [...common, "-static", "-fno-exceptions", "-fno-rtti", ...warnings, join(f.sources, "diagnostic-gate.cc"), "-o", join(f.output, binaryNames[2])],
    [...common, ...warnings, join(f.sources, "install.cc"), "-ldl", "-o", join(f.output, binaryNames[0])],
    [...common, ...warnings, join(f.sources, "launcher.cc"), "-o", join(f.output, binaryNames[1])],
  ]);
  const receipt = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.equal(receipt.compiler.sha256, hash(f.compiler));
  assert.deepEqual(receipt.manifest, manifest);
});

test("never reuses an existing output directory", { skip: !linuxArm64 }, t => {
  const f = fixture(t);
  mkdirSync(f.output);
  writeFileSync(join(f.output, "keep"), "untouched");
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /output already exists/u);
  assert.equal(readFileSync(join(f.output, "keep"), "utf8"), "untouched");
  assert.equal(existsSync(join(f.root, "calls.jsonl")), false);
});

test("rejects noncanonical compiler and output paths", { skip: !linuxArm64 }, t => {
  const f = fixture(t);
  for (const [name, value] of [["--compiler", "compiler"], ["--output", `${f.root}/./output`]]) {
    const argv = ["--compiler", f.compiler, "--output", f.output, "--architecture", "arm64"];
    argv[argv.indexOf(name) + 1] = value;
    const result = spawnSync(process.execPath, [script, ...argv], { encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /normalized absolute paths/u);
  }
  assert.equal(existsSync(f.output), false);
});

test("refuses a compiler symlink", { skip: !linuxArm64 }, t => {
  const f = fixture(t), alias = join(f.root, "compiler-link");
  symlinkSync(f.compiler, alias);
  const result = spawnSync(process.execPath, [script, "--compiler", alias, "--output", f.output, "--architecture", "arm64"], { encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unsafe Fleet systemd native build file/u);
  assert.equal(existsSync(f.output), false);
});

test("compiler failure cannot publish a manifest", { skip: !linuxArm64 }, t => {
  const f = fixture(t);
  f.behavior({ exit: 23 });
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /fixture compiler refused/u);
  assert.equal(existsSync(join(f.output, "manifest.json")), false);
});

for (const change of [...sourceNames.map(name => "native/fleet-systemd/" + name), "tools/compiler"]) {
  test(`refuses changed build input: ${change}`, { skip: !linuxArm64 }, t => {
    const f = fixture(t);
    f.behavior({ change });
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /build input changed/u);
    assert.equal(existsSync(join(f.output, "manifest.json")), false);
  });
}

test("refuses x64 ELF output from an arm64 invocation", { skip: !linuxArm64 }, t => {
  const f = fixture(t);
  f.behavior({ machine: 62 });
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /wrong ELF architecture or executable header/u);
  assert.equal(existsSync(join(f.output, "manifest.json")), false);
});

test("refuses unexpected compiler output files", { skip: !linuxArm64 }, t => {
  const f = fixture(t);
  f.behavior({ extra: true });
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unexpected Fleet systemd native build output/u);
  assert.equal(existsSync(join(f.output, "manifest.json")), false);
});

for (const [name, behavior, reason] of [
  ["missing gate", { omitGate: true }, /Unexpected Fleet systemd native build output/u],
  ["PIE gate", { gateType: 3 }, /Gate must be a static/u],
  ["gate with an interpreter", { gateSegment: 3 }, /Gate must be a static/u],
  ["gate with a dynamic segment", { gateSegment: 2 }, /Gate must be a static/u],
]) {
  test(`refuses ${name} without publishing a manifest`, { skip: !linuxArm64 }, t => {
    const f = fixture(t); f.behavior(behavior);
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, reason);
    assert.equal(existsSync(join(f.output, "manifest.json")), false);
  });
}
