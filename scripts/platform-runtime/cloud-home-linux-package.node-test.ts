import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inspectRuntimeArtifact } from "../platform-release/artifact-check.ts";

const runner = new URL("./cloud-home-linux.ts", import.meta.url).href;
const blocked = "Offline transport boundary reached";
type Inventory = Awaited<ReturnType<typeof inspectRuntimeArtifact>>;

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "momo-linux-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "package"), inventoryPath = join(root, "inventory.json");
  await mkdir(join(directory, "dist-server/bot-box"), { recursive: true });
  await mkdir(join(directory, "dist"));
  for (const name of ["cli.js", "LICENSE", "NOTICE", "dist-server/index.js", "dist-server/openmausbot.js", "dist-server/bot-box/egress-gate.js", "dist/index.html"])
    await writeFile(join(directory, name), "owned package fixture\n");
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "momobot", private: true, version: "0.1.174", type: "module", license: "Apache-2.0", bin: { momobot: "cli.js" } }));
  const inventory = await inspectRuntimeArtifact({ directory, kind: "npm" });
  await writeFile(inventoryPath, JSON.stringify(inventory));
  return { root, directory, inventoryPath, inventory };
}

async function observe(root: string, directory: string, inventoryPath: string) {
  const profilePath = join(root, "profile.json");
  await writeFile(profilePath, JSON.stringify({ version: 1, vmRoot: join(root, "vm"), owner: "11111111-1111-4111-8111-111111111111",
    instance: "momo-fleet-preflight", packageDirectory: directory, inventoryPath, playwrightDirectory: "/tmp/momo-h5-browser" }));
  const preload = `import child from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';
globalThis.transportAttempts=0;const deny=()=>{globalThis.transportAttempts++;throw new Error(${JSON.stringify(blocked)});};
child.execFile=deny;child.spawn=deny;syncBuiltinESMExports();`;
  const script = `const {prepareCloudLinux}=await import(${JSON.stringify(runner)});
try{await prepareCloudLinux({signal:new AbortController().signal});console.log(JSON.stringify({unexpectedSuccess:true,attempts:globalThis.transportAttempts}));}
catch(error){console.log(JSON.stringify({message:error.message,attempts:globalThis.transportAttempts}));}`;
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--import", `data:text/javascript,${encodeURIComponent(preload)}`, "--input-type=module", "--eval", script],
    { encoding: "utf8", timeout: 20_000, maxBuffer: 512 * 1024, env: { PATH: process.env.PATH, MOMO_CLOUD_LINUX_PROFILE: profilePath } });
  assert.ifError(result.error); assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim()) as { message: string; attempts: number; unexpectedSuccess?: boolean };
}

test("an unchanged owned package may reach the blocked transport boundary", async t => {
  const f = await fixture(t), result = await observe(f.root, f.directory, f.inventoryPath);
  assert.deepEqual(result, { message: blocked, attempts: 1 });
});

const mutations: Array<[string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>]> = [
  ["extra file", f => writeFile(join(f.directory, "extra.js"), "unexpected bytes")],
  ["extra empty directory", f => mkdir(join(f.directory, "extra"))],
  ["missing file", f => rm(join(f.directory, "NOTICE"))],
  ["content drift", f => writeFile(join(f.directory, "cli.js"), "changed package bytes\n")],
  ["file mode drift", f => chmod(join(f.directory, "cli.js"), 0o700)],
  ["directory mode drift", f => chmod(join(f.directory, "dist"), 0o700)],
  ["root mode drift", f => chmod(f.directory, 0o700)],
  ["extra file symlink", f => symlink(join(f.directory, "cli.js"), join(f.directory, "alias.js"))],
  ["extra directory symlink", f => symlink(join(f.directory, "dist"), join(f.directory, "alias"))],
];
for (const [label, mutate] of mutations) {
  test(`${label} rejects before any transport or root action`, async t => {
    const f = await fixture(t); await mutate(f);
    const result = await observe(f.root, f.directory, f.inventoryPath);
    assert.equal(result.attempts, 0, result.message);
    assert.notEqual(result.message, blocked); assert.equal(result.unexpectedSuccess, undefined);
  });
}

for (const field of ["treeSha256", "files", "directories"] as const) {
  test(`a changed selected ${field} inventory rejects before transport`, async t => {
    const f = await fixture(t), inventory: Inventory = structuredClone(f.inventory);
    if (field === "treeSha256") inventory.treeSha256 = "0".repeat(64);
    else inventory[field].pop();
    await writeFile(f.inventoryPath, JSON.stringify(inventory));
    assert.equal((await observe(f.root, f.directory, f.inventoryPath)).attempts, 0);
  });
}

test("the required bundled egress entry cannot be replaced by the unbundled path", async t => {
  const f = await fixture(t);
  await mkdir(join(f.directory, "dist-server/server/bot-box"), { recursive: true });
  await writeFile(join(f.directory, "dist-server/server/bot-box/egress-gate.js"), "unbundled fixture");
  await rm(join(f.directory, "dist-server/bot-box/egress-gate.js"));
  await writeFile(f.inventoryPath, JSON.stringify(await inspectRuntimeArtifact({ directory: f.directory, kind: "npm" })));
  assert.equal((await observe(f.root, f.directory, f.inventoryPath)).attempts, 0);
});

test("an empty exact bundled egress entry rejects even with a matching inventory", async t => {
  const f = await fixture(t);
  await writeFile(join(f.directory, "dist-server/bot-box/egress-gate.js"), "");
  await writeFile(f.inventoryPath, JSON.stringify(await inspectRuntimeArtifact({ directory: f.directory, kind: "npm" })));
  assert.equal((await observe(f.root, f.directory, f.inventoryPath)).attempts, 0);
});

test("an aliased selected package root rejects before transport", async t => {
  const f = await fixture(t), alias = join(f.root, "alias");
  await symlink(f.directory, alias);
  assert.equal((await observe(f.root, alias, f.inventoryPath)).attempts, 0);
});

test("an aliased package ancestor rejects before transport", async t => {
  const f = await fixture(t), alias = join(f.root, "alias");
  await symlink(f.root, alias);
  assert.equal((await observe(f.root, join(alias, "package"), f.inventoryPath)).attempts, 0);
});

test("the explicitly selected private Linux package matches its frozen inventory", {
  skip: !process.env.MOMO_VERIFY_LINUX_PACKAGE || !process.env.MOMO_VERIFY_LINUX_PACKAGE_INVENTORY,
}, async t => {
  const f = await fixture(t), directory = process.env.MOMO_VERIFY_LINUX_PACKAGE!, inventoryPath = process.env.MOMO_VERIFY_LINUX_PACKAGE_INVENTORY!;
  const inventory = JSON.parse(await readFile(inventoryPath, "utf8"));
  assert.equal(inventory.treeSha256, process.env.MOMO_VERIFY_LINUX_PACKAGE_TREE);
  assert.deepEqual(await observe(f.root, directory, inventoryPath), { message: blocked, attempts: 1 });
});
