import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const updater = join(import.meta.dirname, "..", "..", "deploy", "update-npm.sh");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function run(args: string[]) {
  const result = spawnSync("/bin/bash", [updater, ...args], { encoding: "utf8", timeout: 5_000 });
  expect(result.error).toBeUndefined();
  return { status: result.status, output: result.stdout + result.stderr };
}

function archive() {
  const directory = mkdtempSync(join(tmpdir(), "momo-npm-update-"));
  directories.push(directory);
  const file = join(directory, "momobot-0.1.187.tgz");
  writeFileSync(file, "isolated argument validation fixture\n");
  return file;
}

describe.skipIf(process.platform === "win32")("fixed npm service update arguments", () => {
  it("documents an explicit local release and recovery", () => {
    const result = run(["--help"]);
    expect(result.status).toBe(0);
    expect(result.output).toContain("--version X.Y.Z --archive /path/momobot.tgz --sha256 HEX");
    expect(result.output).toContain("--rollback");
  });

  it.each([[], ["--version", "latest"], ["--version", "stable"], ["--version", "0.1.187-next"], ["--version", "01.1.187"]])(
    "refuses an unselected or moving release before service access (%j)", (...args: string[]) => {
      const result = run(args);
      expect(result.status).toBe(1);
      expect(result.output).toContain("Select a fixed MoMo release");
    },
  );

  it("requires the reviewed local archive before service access", () => {
    const result = run(["--version", "0.1.187"]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("--archive needs an absolute path to a regular local release archive");
  });

  it("refuses archive symlinks", () => {
    const file = archive();
    const link = `${file}.link`;
    symlinkSync(file, link);
    const result = run(["--version", "0.1.187", "--archive", link, "--sha256", "a".repeat(64)]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("--archive needs an absolute path");
  });

  it.each(["", "a".repeat(63), "A".repeat(64), "g".repeat(64)])("requires a complete lowercase SHA-256 (%j)", (digest) => {
    const result = run(["--version", "0.1.187", "--archive", archive(), "--sha256", digest]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("--sha256 needs the archive's 64 lowercase hexadecimal digits");
  });

  it("does not combine recovery with a new release", () => {
    const result = run(["--rollback", "--version", "0.1.187"]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("--rollback takes no other option");
  });

  it("refuses duplicate target selection", () => {
    const result = run(["--version", "0.1.187", "--version", "0.1.188"]);
    expect(result.status).toBe(1);
    expect(result.output).toContain("--version was given twice");
  });
});
