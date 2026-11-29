import assert from "node:assert/strict";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { inspectRuntimeArtifact } from "../platform-release/artifact-check.ts";

export async function inspectCloudLinuxPackage(directory: string, selected: unknown) {
  assert.equal(await realpath(directory), directory, "The selected Linux package must use its canonical path");
  assert.ok(selected && typeof selected === "object" && !Array.isArray(selected), "The selected Linux inventory is invalid");
  const inventory = selected as Partial<Awaited<ReturnType<typeof inspectRuntimeArtifact>>>;
  assert.equal(inventory.kind, "npm"); assert.equal(inventory.status, "inspected");
  const observed = await inspectRuntimeArtifact({ directory, kind: "npm" });
  assert.ok(observed.files.some(row => row.path === "dist-server/bot-box/egress-gate.js" && row.bytes > 0),
    "The selected Linux package is missing the bundled bot-box egress gate");
  assert.equal(observed.schemaVersion, inventory.schemaVersion, "The selected Linux inventory schema changed");
  assert.equal(observed.version, inventory.version, "The selected Linux package version changed");
  assert.equal(observed.treeSha256, inventory.treeSha256, "The selected Linux package tree changed");
  assert.ok(isDeepStrictEqual(observed.files, inventory.files), "The selected Linux package files changed");
  assert.ok(isDeepStrictEqual(observed.directories, inventory.directories), "The selected Linux package directories changed");
  assert.equal(observed.bytes, inventory.bytes, "The selected Linux package byte count changed");
  return observed;
}
