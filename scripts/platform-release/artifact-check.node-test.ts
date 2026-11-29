import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectRuntimeArtifact } from "./artifact-check.ts";

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "momo-artifact-inspection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of ["index.js", "openmausbot.js"]) await writeFile(join(directory, name), "export {};\n");
  await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module" }));
  return directory;
}

test("runtime inventory binds actual bytes and refuses unsafe entries before reading them", async t => {
  const directory = await fixture(t);
  const first = await inspectRuntimeArtifact({ directory, kind: "server" });
  assert.equal(first.files.length, 3);
  await writeFile(join(directory, "index.js"), "export const version = 2;\n");
  assert.notEqual((await inspectRuntimeArtifact({ directory, kind: "server" })).treeSha256, first.treeSha256);
  for (const name of ["enterprise", ".superpowers", ".git", "fixtures", "testing"]) {
    await mkdir(join(directory, name));
    await assert.rejects(inspectRuntimeArtifact({ directory, kind: "server" }), /Forbidden artifact entry/u);
    await rm(join(directory, name), { recursive: true });
  }
  for (const name of [".env", "auth.json", "tls.key", "server.test.js"]) {
    await writeFile(join(directory, name), "private fixture value");
    await assert.rejects(inspectRuntimeArtifact({ directory, kind: "server" }), /Forbidden artifact entry/u);
    await rm(join(directory, name));
  }
  await symlink(join(directory, "index.js"), join(directory, "alias.js"));
  await assert.rejects(inspectRuntimeArtifact({ directory, kind: "server" }), /Unsafe artifact entry/u);
});

test("known fixture secrets are rejected across stream chunks without appearing in diagnostics", async t => {
  const directory = await fixture(t), sentinel = "SyntheticPrivateCredentialNeverPublish";
  await writeFile(join(directory, "index.js"), Buffer.concat([Buffer.alloc(65530, 0x20), Buffer.from(sentinel)]));
  await assert.rejects(inspectRuntimeArtifact({ directory, kind: "server", sentinels: [sentinel] }), error => {
    assert.ok(error instanceof Error && error.message.includes("Fixture secret found"));
    assert.equal(error.message.includes(sentinel), false);
    return true;
  });
  assert.ok((await readFile(join(directory, "index.js"))).includes(Buffer.from(sentinel)));
});

test("known fixture markers in artifact paths never enter inventories or diagnostics", async t => {
  const directory = await fixture(t), sentinel = "SyntheticPrivatePathNeverPublish";
  for (const suffix of [".js", ".key"]) {
    const name = sentinel + suffix;
    await writeFile(join(directory, name), "innocuous bytes");
    await assert.rejects(inspectRuntimeArtifact({ directory, kind: "server", sentinels: [sentinel] }), error => {
      assert.ok(error instanceof Error && error.message.includes("Fixture secret found"));
      assert.equal(error.message.includes(sentinel), false);
      return true;
    });
    await rm(join(directory, name));
  }
});

test("the CLI refuses an output parent alias into the artifact without creating a report", async t => {
  const directory = await fixture(t), parent = await mkdtemp(join(tmpdir(), "momo-artifact-output-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const alias = join(parent, "alias");
  await symlink(directory, alias);
  const result = spawnSync(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./artifact-check.ts", import.meta.url)),
    "server", directory, join(alias, "inside.json")], { encoding: "utf8", timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Report must be outside the artifact directory/u);
  await assert.rejects(readFile(join(directory, "inside.json")), { code: "ENOENT" });
});

test("npm inventory requires MoMo metadata, notices and actual server/UI entry points", async t => {
  const directory = await fixture(t);
  await mkdir(join(directory, "dist-server"));
  for (const name of ["index.js", "openmausbot.js", "package.json"]) await writeFile(join(directory, "dist-server", name), await readFile(join(directory, name)));
  await mkdir(join(directory, "dist"));
  await writeFile(join(directory, "dist", "index.html"), "<title>MoMo bot</title>");
  for (const name of ["cli.js", "LICENSE", "NOTICE"]) await writeFile(join(directory, name), "fixture required asset");
  const metadata = { name: "momobot", private: true, version: "0.1.174", type: "module", license: "Apache-2.0", bin: { momobot: "cli.js" } };
  await writeFile(join(directory, "package.json"), JSON.stringify(metadata));
  assert.equal((await inspectRuntimeArtifact({ directory, kind: "npm" })).version, "0.1.174");
  await writeFile(join(directory, "package.json"), JSON.stringify({ ...metadata, name: "openmausbot" }));
  await assert.rejects(inspectRuntimeArtifact({ directory, kind: "npm" }), /MoMo package metadata/u);
  await writeFile(join(directory, "package.json"), JSON.stringify(metadata));
  await rm(join(directory, "NOTICE"));
  await assert.rejects(inspectRuntimeArtifact({ directory, kind: "npm" }), /Missing required artifact/u);
});
