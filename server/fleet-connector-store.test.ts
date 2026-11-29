import { execFile, execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openFleetConnectorStore } from "./fleet-connector-store.ts";

const posix = typeof process.geteuid === "function" && constants.O_NOFOLLOW > 0 && constants.O_NONBLOCK > 0 && constants.O_DIRECTORY > 0;
const failure = "Fleet connector checkpoint is unavailable.";
const limit = 256 * 1024;
const first = { phase: "awaiting_claim", claimId: "41fdafdf-9e8c-47cb-a81c-332ccf20d02b" };
const second = { phase: "awaiting_receipt", claimId: first.claimId, sequence: 7 };
const run = promisify(execFile);

// The same POSIX ownership and open flags used by the connector are required in this fixture.
describe.skipIf(!posix)("Fleet connector checkpoint store", () => {
  let root: string;
  let directory: string;
  let checkpoint: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "momo-fleet-connector-store-")));
    directory = join(root, "checkpoint");
    checkpoint = join(directory, "dispatch.json");
    await mkdir(directory, { mode: 0o700 });
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("reopens the last atomic checkpoint after the writing process exits", async () => {
    const store = await openFleetConnectorStore(directory);
    expect(await store.read()).toBeNull();
    const script = `import { openFleetConnectorStore } from ${JSON.stringify(new URL("./fleet-connector-store.ts", import.meta.url).href)};
const [directory, first, second] = process.argv.slice(1);
const store = await openFleetConnectorStore(directory);
await store.write(JSON.parse(first));
const { lstat } = await import('node:fs/promises');
const path = directory + '/dispatch.json';
const initial = await lstat(path, { bigint: true });
await store.write(JSON.parse(second));
const final = await lstat(path, { bigint: true });
if (initial.ino === final.ino) process.exitCode = 1;`;
    await run(process.execPath, ["--input-type=module", "-e", script, directory, JSON.stringify(first), JSON.stringify(second)], { timeout: 5_000 });
    const reopened = await openFleetConnectorStore(directory);
    expect(await reopened.read()).toEqual(second);
    const stats = await lstat(checkpoint);
    expect(stats.isFile()).toBe(true);
    expect(stats.mode & 0o7777).toBe(0o600);
    expect(stats.uid).toBe(process.geteuid!());
    expect(stats.nlink).toBe(1);
    expect(await readdir(directory)).toEqual(["dispatch.json"]);
  });

  it("retains unrelated files and an orphan temporary file", async () => {
    const names = [".dispatch-5f599032-674a-4318-8aa4-bdc405fdc025.tmp", "outside-scope"];
    await Promise.all(names.map(name => writeFile(join(directory, name), "preserve", { mode: 0o600 })));
    const store = await openFleetConnectorStore(directory);
    await store.write(first);
    expect(await Promise.all(names.map(name => readFile(join(directory, name), "utf8")))).toEqual(["preserve", "preserve"]);
    expect((await readdir(directory)).sort()).toEqual([...names, "dispatch.json"].sort());
  });

  it("requires a precreated private canonical directory", async () => {
    const alias = join(root, "symlink");
    await symlink(directory, alias);
    await mkdir(join(directory, "sub"), { mode: 0o700 });
    for (const invalid of ["relative", join(root, "absent"), `${directory}/`, `${directory}/sub/..`, alias, `${alias}/sub`]) {
      await expect(openFleetConnectorStore(invalid)).rejects.toThrow(failure);
    }
    await chmod(directory, 0o750);
    await expect(openFleetConnectorStore(directory)).rejects.toThrow(failure);
    expect(await readdir(directory)).toEqual(["sub"]);
  });

  it("refuses a checkpoint beneath an ancestor that other users can replace", async () => {
    await chmod(root, 0o777);
    try { await expect(openFleetConnectorStore(directory)).rejects.toThrow(failure); }
    finally { await chmod(root, 0o700); }
    expect(await readdir(directory)).toEqual([]);
  });

  it("refuses a replacement directory even when it has the same name and permissions", async () => {
    const store = await openFleetConnectorStore(directory);
    await store.write(first);
    const original = join(root, "original");
    await rename(directory, original);
    await mkdir(directory, { mode: 0o700 });
    await expect(store.read()).rejects.toThrow(failure);
    await expect(store.write(second)).rejects.toThrow(failure);
    expect(await readdir(directory)).toEqual([]);
    expect(JSON.parse(await readFile(join(original, "dispatch.json"), "utf8"))).toEqual(first);
  });

  it("refuses a symlink and preserves both the link and its target", async () => {
    const target = join(root, "target.json");
    await writeFile(target, JSON.stringify(first), { mode: 0o600 });
    await symlink(target, checkpoint);
    const store = await openFleetConnectorStore(directory);
    await expect(store.read()).rejects.toThrow(failure);
    await expect(store.write(second)).rejects.toThrow(failure);
    expect((await lstat(checkpoint)).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual(first);
  });

  it("refuses a hard link even to an otherwise private regular file", async () => {
    const target = join(root, "linked.json");
    await writeFile(target, JSON.stringify(first), { mode: 0o600 });
    await link(target, checkpoint);
    const store = await openFleetConnectorStore(directory);
    await expect(store.read()).rejects.toThrow(failure);
    await expect(store.write(second)).rejects.toThrow(failure);
    expect((await lstat(target)).nlink).toBe(2);
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual(first);
  });

  it("refuses group-readable and executable destination files without replacing them", async () => {
    const store = await openFleetConnectorStore(directory);
    await writeFile(checkpoint, JSON.stringify(first), { mode: 0o600 });
    for (const mode of [0o640, 0o700]) {
      await chmod(checkpoint, mode);
      await expect(store.read()).rejects.toThrow(failure);
      await expect(store.write(second)).rejects.toThrow(failure);
      expect((await lstat(checkpoint)).mode & 0o7777).toBe(mode);
    }
    expect(JSON.parse(await readFile(checkpoint, "utf8"))).toEqual(first);
  });

  it("refuses a FIFO without blocking on it or clearing it", async () => {
    execFileSync("mkfifo", ["-m", "600", checkpoint], { timeout: 2_000 });
    const store = await openFleetConnectorStore(directory);
    await expect(store.read()).rejects.toThrow(failure);
    await expect(store.write(second)).rejects.toThrow(failure);
    expect((await lstat(checkpoint)).isFIFO()).toBe(true);
  }, 3_000);

  it("uses the same byte cap on writes and reads", async () => {
    const store = await openFleetConnectorStore(directory);
    const allowed = "猫".repeat(Math.floor((limit - 2) / 3));
    const exact = allowed + "x".repeat(limit - Buffer.byteLength(JSON.stringify(allowed)));
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(limit);
    await store.write(exact);
    expect(await store.read()).toBe(exact);
    await expect(store.write(exact + "x")).rejects.toThrow(failure);
    expect(await store.read()).toBe(exact);
    await writeFile(checkpoint, JSON.stringify(exact + "x"));
    await expect(store.read()).rejects.toThrow(failure);
    await expect(store.write(second)).rejects.toThrow(failure);
    expect((await lstat(checkpoint)).size).toBe(limit + 1);
  });

  it.each([
    ["invalid UTF-8 inside a JSON string", Buffer.from([0x22, 0xff, 0x22])],
    ["a byte-order mark", Buffer.from("\uFEFF{}")],
    ["truncated JSON", Buffer.from('{"claimId":')],
    ["trailing content", Buffer.from("{}{}")],
    ["a top-level null", Buffer.from("null")],
    ["a non-finite result", Buffer.from('{"sequence":1e999}')],
  ])("does not read or overwrite %s", async (_description, bytes) => {
    await writeFile(checkpoint, bytes, { mode: 0o600 });
    const store = await openFleetConnectorStore(directory);
    await expect(store.read()).rejects.toThrow(failure);
    await expect(store.write(second)).rejects.toThrow(failure);
    expect(await readFile(checkpoint)).toEqual(bytes);
  });

  it("does not turn invalid input or a host bearer into restart metadata", async () => {
    const store = await openFleetConnectorStore(directory);
    const token = `momo_fleet_host_${Buffer.alloc(32, 7).toString("base64url")}`;
    await store.write(first);
    for (const invalid of [null, undefined, 1n, { nested: ["Bearer " + token] }]) {
      const error = await store.write(invalid).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(failure);
      expect((error as Error).cause).toBeUndefined();
    }
    expect(await store.read()).toEqual(first);
    expect(await readdir(directory)).toEqual(["dispatch.json"]);
    await writeFile(checkpoint, `{"value":"\\u006d${token.slice(1)}"}`);
    await expect(store.read()).rejects.toThrow(failure);
    await expect(store.write(second)).rejects.toThrow(failure);
  });
});
