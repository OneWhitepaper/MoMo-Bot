import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { recordArtifact, stageComponent, verifyStage } from "./manifest.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8" });

async function put(dir: string, name: string, content: string | Buffer) {
  const path = join(dir, name);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, content, { mode: 0o600 });
}

async function setup() {
  const owned = await mkdtemp(join(await realpath(tmpdir()), "momo-release-test-"));
  const source = join(owned, "source");
  await mkdir(source, { mode: 0o700 });
  git(source, "init", "-q");
  return { owned, source, async snapshot() {
    git(source, "add", ".");
    git(source, "-c", "user.name=MoMo packaging fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture build sources");
    return git(source, "rev-parse", "HEAD").trim();
  } };
}

test("independent Node contexts keep workspace package locks, matching source bytes and SQL while excluding other work", async (t) => {
  const fixture = await setup();
  t.after(() => rm(fixture.owned, { recursive: true, force: true }));
  const { source, owned } = fixture;
  const files = ["LICENSE", "NOTICE", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "deploy/platform/platform.Dockerfile", "deploy/platform/console.Dockerfile",
    "packages/platform-contracts/package.json", "packages/platform-contracts/src/index.ts", "packages/phone-protocol/src/pairing-code.ts", "shared/pairing-code.ts", "shared/cloud-home-signature.ts",
    "apps/platform/package.json", "apps/platform/src/database.ts", "apps/platform/src/main.ts", "apps/platform/migrations/0001_platform.sql", "apps/platform/scripts/brand-templates.ts", "apps/platform/scripts/cloud-home.ts",
    "apps/platform/scripts/model-access.ts", "apps/platform/scripts/platform-operator.ts", "apps/platform/scripts/recharge-operator.ts", "apps/platform/scripts/runtime-access.ts",
    "apps/console/LICENSE.template", "apps/console/package.json", "apps/console/nuxt.config.ts", "apps/console/tsconfig.json", "apps/console/app/app.vue", "apps/console/public/momo-bot.png"];
  for (const name of files) await put(source, name, await readFile(join(root, name)));
  const sentinel = "MOMO_FORBIDDEN_FIXTURE_VALUE_R2";
  for (const name of ["enterprise/server/private.ts", ".superpowers/review/source.ts", "electron/source.ts", "apps/platform/.env", "apps/platform/src/.env.ts",
    "apps/platform/src/release.test.ts", "apps/platform/src/backup.pem", "apps/platform/src/test/fact.ts", "apps/console/app/fixture/data.ts", "apps/console/server/real-data.json", "apps/console/.output/server/index.mjs"]) await put(source, name, sentinel);
  const revision = await fixture.snapshot();
  await put(source, "apps/platform/src/latest.ts", "export const latest = true;\n");
  const platform = join(owned, "platform"), consoleDir = join(owned, "console");
  const service = await stageComponent("platform", source, platform);
  const ui = await stageComponent("console", source, consoleDir);
  assert.deepEqual(service.repositories.core, { commit: revision, dirty: true });
  assert.ok(service.inputs.some(file => file.path === "apps/platform/src/latest.ts"));
  assert.ok(service.inputs.every(file => !file.path.includes("apps/console") && file.sha256 !== sha256(sentinel)));
  assert.deepEqual(service.migrations.map(file => file.sha256), [sha256(await readFile(join(source, "apps/platform/migrations/0001_platform.sql")))]);
  const lock = await readFile(join(platform, "pnpm-lock.yaml"), "utf8");
  assert.match(lock, /\n  \.: \{\}\n/u);
  assert.match(lock, /\n  apps\/platform:\n    dependencies:\n[\s\S]*?better-auth:/u);
  assert.doesNotMatch(lock, /\n  (apps\/console|apps\/docs|cloudflare\/control-plane):/u);
  assert.match(await readFile(join(consoleDir, "pnpm-lock.yaml"), "utf8"), /\n  apps\/console:\n    dependencies:\n[\s\S]*?nuxt:/u);
  assert.ok(ui.inputs.some(file => file.path === "packages/phone-protocol/src/pairing-code.ts"));
  assert.ok(ui.inputs.every(file => !file.path.includes("apps/platform") && file.sha256 !== sha256(sentinel)));
  assert.notEqual(service.locks.find(lock => lock.path === "source/pnpm-lock.yaml")!.sha256, service.locks.find(lock => lock.path === "pnpm-lock.yaml")!.sha256);
  assert.equal((await verifyStage(platform)).inputsSha256, service.inputsSha256);
  const archive = join(owned, "fixture.image.tar");
  const output = join(owned, "fixture.release.json");
  const archiveBytes = "specific image archive bytes\n";
  const imageId = `sha256:${"a".repeat(64)}`;
  await put(owned, "fixture.image.tar", archiveBytes);
  assert.deepEqual((await recordArtifact(platform, imageId, archive, output)).artifact, { format: "docker-image-archive", imageId, file: "fixture.image.tar", bytes: Buffer.byteLength(archiveBytes), sha256: sha256(archiveBytes) });
  await assert.rejects(recordArtifact(platform, imageId, archive, output), /EEXIST/u);
  await put(platform, ".env", sentinel);
  await assert.rejects(verifyStage(platform), /inventory changed/u);
  await rm(join(platform, ".env"));
  await put(platform, "apps/platform/src/latest.ts", "changed");
  await assert.rejects(verifyStage(platform), /checksum changed/u);
  await symlink(join(owned, "source", "LICENSE"), join(source, "apps/platform/src/symlink.ts"));
  await assert.rejects(stageComponent("platform", source, join(owned, "link-refused")), /Input symlink refused/u);
});

test("gateway receipt binds both repositories and retains the actual MoMo sources without copying admin settings or test fixtures", async (t) => {
  const core = await setup(), fixture = await setup();
  t.after(async () => { await Promise.all([core, fixture].map(item => rm(item.owned, { recursive: true, force: true }))); });
  const recipe = "deploy/platform/gateway.Dockerfile";
  await put(core.source, recipe, await readFile(join(root, recipe)));
  const coreRevision = await core.snapshot();
  const { source, owned } = fixture;
  const required = ["LICENSE", "NOTICE", "THIRD-PARTY-LICENSES.md", "VERSION", "main.go", "go.mod", "go.sum", "relaykit/go.mod", "tokenkit/go.mod", "web/package.json",
    "web/bun.lock", "web/index.html", "web/rsbuild.config.ts", "web/tsconfig.json", "web/tsconfig.app.json", "web/tsconfig.node.json"];
  for (const name of required) await put(source, name, name === "go.mod" ? "module fixture.example\ngo 1.26.10\n" : name === "web/package.json" ? '{"version":"1.0.0","packageManager":"bun@1.4.4"}' : `${name}\n`);
  await put(source, "controller/channel-test.go", "// real gateway source despite its hyphenated name\n");
  for (const name of [".env", "controller/momo_recharge_test.go", "web/src/test/fixture.ts", "web/src/app.test.ts", "web/dist/private.js", "admin.key"]) await put(source, name, "NO_BUILD_CONTEXT");
  const gatewayRevision = await fixture.snapshot();
  await put(source, "model/momo_management.go", "package model\n");
  const output = join(owned, "gateway");
  const stage = await stageComponent("gateway", source, output, core.source);
  assert.deepEqual(stage.repositories, { gateway: { commit: gatewayRevision, dirty: true }, core: { commit: coreRevision, dirty: false } });
  assert.ok(stage.inputs.some(file => file.path === "controller/channel-test.go"));
  assert.ok(stage.inputs.some(file => file.path === "model/momo_management.go"));
  assert.ok(stage.inputs.every(file => file.sha256 !== sha256("NO_BUILD_CONTEXT")));
  assert.equal(await readFile(join(output, "VERSION"), "utf8"), `momo-local.${gatewayRevision.slice(0, 12)}\n`);
  assert.ok(stage.locks.some(file => file.path === "web/bun.lock"));
  assert.equal(stage.buildImages.length, 3);
  assert.equal((await verifyStage(output)).inputsSha256, stage.inputsSha256);
});
