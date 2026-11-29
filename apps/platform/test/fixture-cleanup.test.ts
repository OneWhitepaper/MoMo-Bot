import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { test } from "node:test";
import { createFixtureDatabase } from "./fixture.ts";

const execute = promisify(execFile);
interface CreatedContainer { id: string; name: string }
async function withDockerFault(mode: string, operation: (context: { created: () => Promise<CreatedContainer>; exists: (id: string) => Promise<boolean> }) => Promise<void>) {
  const docker = (await execute("which", ["docker"])).stdout.trim();
  const directory = await mkdtemp(join(tmpdir(), "momo-fixture-cleanup-"));
  const marker = join(directory, "created.json");
  const previousPath = process.env.PATH;
  const script = `#!${process.execPath}\nconst {execFileSync}=require('node:child_process');const {writeFileSync}=require('node:fs');const args=process.argv.slice(2);const docker=${JSON.stringify(docker)};const mode=${JSON.stringify(mode)};if(args[0]==='run'){const id=execFileSync(docker,args,{encoding:'utf8'}).trim();writeFileSync(${JSON.stringify(marker)},JSON.stringify({id,name:args[args.indexOf('--name')+1]}));if(mode==='malformed'||mode==='remove-failure'){process.stdout.write('invalid-container-id\\n');}else{setInterval(()=>{},1000);}}else if(args[0]==='rm'&&mode==='remove-failure'){process.stderr.write('Controlled fixture removal failure\\n');process.exit(1);}else{try{const result=execFileSync(docker,args,{encoding:'utf8',stdio:['ignore','pipe','pipe']});process.stdout.write(result);}catch(error){process.stderr.write(error.stderr??'');process.exit(error.status??1);}}\n`;
  await writeFile(join(directory, "docker"), script, { mode: 0o700 });
  process.env.PATH = `${directory}:${previousPath}`;
  const created = async () => {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try { return JSON.parse(await readFile(marker, "utf8")) as CreatedContainer; }
      catch { await setTimeout(20); }
    }
    throw new Error("Controlled Docker command did not create the fixture container.");
  };
  const cleanup = async () => {
    try {
      const container = JSON.parse(await readFile(marker, "utf8")) as CreatedContainer;
      try { await execute(docker, ["rm", "--force", container.id]); }
      catch (error) {
        if (!(typeof error === "object" && error !== null && "stderr" in error && /No such (object|container)/i.test(String(error.stderr)))) throw error;
      }
    } catch (error) { if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) throw error; }
    finally { await rm(directory, { recursive: true, force: true }); }
  };
  try {
    await operation({ created, async exists(id) {
      try { const result = await execute(docker, ["inspect", id]); return result.stdout.trim() !== "[]"; }
      catch (error) {
        if (typeof error === "object" && error !== null && "stderr" in error && /No such (object|container)/i.test(String(error.stderr))) return false;
        throw error;
      }
    } });
  } finally {
    process.env.PATH = previousPath;
    await cleanup();
  }
}

test("malformed startup output still removes the owned real database container", { timeout: 30_000 }, async () => {
  await withDockerFault("malformed", async ({ created, exists }) => {
    await assert.rejects(createFixtureDatabase(), /did not return an ID/);
    assert.equal(await exists((await created()).id), false);
  });
});

test("aborting a stalled startup removes the container created before the CLI returned", { timeout: 30_000 }, async () => {
  await withDockerFault("abort", async ({ created, exists }) => {
    const controller = new AbortController();
    const pending = createFixtureDatabase(controller.signal);
    const rejected = assert.rejects(pending, { name: "AbortError" });
    const container = await created();
    controller.abort();
    await rejected;
    assert.equal(await exists(container.id), false);
  });
});

test("a CLI startup timeout cleans the real container even without a returned ID", { timeout: 30_000 }, async () => {
  await withDockerFault("timeout", async ({ created, exists }) => {
    await assert.rejects(createFixtureDatabase(undefined, { startupTimeoutMs: 2_000 }));
    assert.equal(await exists((await created()).id), false);
  });
});

test("an unsuccessful removal is reported with the exact fixture name", { timeout: 30_000 }, async () => {
  await withDockerFault("remove-failure", async ({ created, exists }) => {
    let failure: unknown;
    try { await createFixtureDatabase(); } catch (error) { failure = error; }
    const container = await created();
    assert.ok(failure instanceof Error);
    assert.match(failure.message, /cleanup is unconfirmed/);
    assert.ok(failure.message.includes(container.name));
    assert.equal(await exists(container.id), true);
  });
});

test("interrupting the standalone fixture during database startup cleans its container and mailbox directory", { timeout: 30_000 }, async () => {
  await withDockerFault("abort", async ({ created, exists }) => {
    const tempRoot = await mkdtemp(join(tmpdir(), "momo-standalone-cancel-"));
    const child = spawn(process.execPath, ["--experimental-strip-types", new URL("../scripts/fixture.ts", import.meta.url).pathname], { env: { ...process.env, TMPDIR: tempRoot }, stdio: ["ignore", "ignore", "pipe"] });
    const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
    try {
      const container = await created();
      child.kill("SIGINT");
      await exited;
      assert.equal(await exists(container.id), false, "Startup cancellation must remove the actual fixture database");
      assert.deepEqual(await readdir(tempRoot), [], "Startup cancellation must remove the private mailbox directory");
      assert.equal(child.exitCode, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
