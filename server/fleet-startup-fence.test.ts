import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAndMeasureFleetStartupFence, measureExistingFleetStartupFence } from "./fleet-startup-fence.ts";
import { createFleetFenceRules } from "./fleet-fence.ts";

const { spawn, openSync, fstatSync, closeSync, writeFileSync } = vi.hoisted(() => ({ spawn: vi.fn(), openSync: vi.fn(),
  fstatSync: vi.fn(), closeSync: vi.fn(), writeFileSync: vi.fn() }));
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>(), openSync, fstatSync, closeSync, writeFileSync }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn }));
const id = (n: number) => `${n}1111111-1111-4111-8111-111111111111`;
const workspace = (slug: string, n: number) => ({ slug, host: `${slug}.example.test`, port: 18970 + 10*n, webhookPort: 18971 + 10*n,
  status: n === 1 ? "provisioning" : "retained", createdAt: "2026-11-23T00:00:00.000Z", accountCreated: false,
  reservation: { workspaceId: id(n), slug, unixUser: `omb-${slug}`, uid: 18100+n, gid: 18100+n,
    home: `/var/lib/openmausbot/${slug}`, dataDir: `/var/lib/openmausbot/${slug}/.openmausbot`, port: 18970+10*n, webhookPort: 18971+10*n },
  currentRelease: null, previousRelease: null, activeJobId: null });
const raw = JSON.stringify({ version: 2, revision: 1, hostId: id(7), generation: id(8), recoveryRequiredJobId: null, domain: "example.test",
  nextPort: 19000, nextUid: 18200, workspaces: { beta: workspace("beta",2), alpha: workspace("alpha",1) }, tombstones: [] });
const info = { metainfo: { version: "1.0.9", release_name: "Old Doc Yak", json_schema_version: 1 } };
const table = { table: { family: "inet", name: "openmausbot", handle: 1 } };
const chain = { chain: { family: "inet", table: "openmausbot", name: "output", type: "filter", hook: "output", prio: 0, policy: "accept", handle: 2 } };
const rule = (port: number, uid: number) => ({ rule: { family: "inet", table: "openmausbot", chain: "output", handle: uid,
  expr: [{ match: { op: "==", left: { meta: { key: "oifname" } }, right: "lo" } },
    { match: { op: "==", left: { payload: { protocol: "tcp", field: "dport" } }, right: { set: [port+1,port] } } },
    { match: { op: "!=", left: { meta: { key: "skuid" } }, right: { set: [uid,0,997] } } }, { reject: { type: "tcp reset" } }] } });
const document = (...rows: unknown[]) => JSON.stringify({ nftables: [info, ...rows] });
const activeHeader = "table inet openmausbot {\n\tchain output {\n\t\ttype filter hook output priority 0; policy accept;\n";
const active = activeHeader + ["\t\toifname \"lo\" tcp dport { 18981, 18980 } meta skuid != { 997, 0, 18101 } reject with tcp reset", "\t\toifname \"lo\" tcp dport { 18990, 18991 } meta skuid != { 0, 18102, 997 } reject with tcp reset", "\t}", "}", ""].join("\n");
const exact = document(table, chain, rule(18980,18101), rule(18990,18102));
const listed = (exists: boolean) => document({ table: { family: "inet", name: "other", handle: 99, flags: "dormant" } }, ...(exists ? [table] : []));
let replies: (string | number | null)[], writes: string[], controller: AbortController, pending: (EventEmitter & { kill: ReturnType<typeof vi.fn> }) | undefined, check: () => void;
let afterOutput: (() => void) | undefined;
const run = () => applyAndMeasureFleetStartupFence(raw, controller.signal, check);
beforeEach(() => {
  vi.spyOn(process, "platform", "get").mockReturnValue("linux");
  vi.spyOn(process, "geteuid").mockReturnValue(0); vi.spyOn(process, "getegid").mockReturnValue(0);
  vi.spyOn(process, "kill").mockReturnValue(true);
  controller = new AbortController(); replies = []; writes = []; pending = undefined; afterOutput = undefined; check = vi.fn();
  openSync.mockReset().mockImplementation(path => { if (path === "/run") return 61; if (path === "/proc/self/fd/61") return 62; throw Error("unexpected path"); });
  fstatSync.mockReset().mockReturnValue({ isFile: () => true, uid: 0n, gid: 0n, mode: 0o100400n, nlink: 0n, dev: 3n, ino: 4n, get size() { return BigInt(Buffer.byteLength(writes.at(-1) ?? "")); } });
  closeSync.mockReset(); writeFileSync.mockReset().mockImplementation((_, input) => { writes.push(String(input)); });
  spawn.mockReset().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { pid: 1234, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(), unref: vi.fn() });
    child.stdin.on("data", bytes => writes.push(String(bytes)));
    queueMicrotask(() => {
      const next = replies.shift(); if (next === null) { pending = child; return; }
      if (typeof next === "string") child.stdout.write(next);
      afterOutput?.(); child.emit("close", typeof next === "string" ? 0 : next ?? 1);
    }); return child;
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("startup fence under the caller's current lease", () => {
  it("creates only an absent table atomically, measures every reservation and rechecks Caddy", async () => {
    replies = ["997\n", listed(false), "", exact, active, "997\n"];
    await expect(run()).resolves.toBeUndefined();
    expect(spawn.mock.calls.map(([file, args]) => [file,args])).toEqual([
      ["/usr/bin/id", ["-u", "caddy"]], ["/usr/sbin/nft", ["-j", "-n", "list", "tables"]],
      ["/usr/sbin/nft", ["-f", "-"]], ["/usr/sbin/nft", ["-j", "-n", "list", "table", "inet", "openmausbot"]], ["/usr/sbin/nft", ["-n", "list", "table", "inet", "openmausbot"]], ["/usr/bin/id", ["-u", "caddy"]],
    ]);
    expect(spawn.mock.calls[2]![2].stdio).toEqual([62, "pipe", "pipe"]);
    expect(closeSync.mock.calls).toEqual([[61], [62]]);
    expect(writes).toEqual([createFleetFenceRules({ registryRaw: raw, caddyUid: 997 }).replace("add table inet openmausbot\nflush table inet openmausbot\n", "create table inet openmausbot\n")]);
  });
  it("adopts exact kernel state without flushing any table", async () => {
    replies = ["997\n", listed(true), exact, active, "997\n"]; await expect(run()).resolves.toBeUndefined(); expect(writes).toEqual([]);
  });
  it.each([
    ["wrong family", exact.replace('"family":"inet"','"family":"ip6"')], ["dormant", exact.replace('"handle":1','"flags":"dormant","handle":1')],
    ["wrong chain", exact.replace('"name":"output"','"name":"out"')], ["wrong hook", exact.replace('"hook":"output"','"hook":"input"')],
    ["wrong priority", exact.replace('"prio":0','"prio":-1')], ["wrong policy", exact.replace('"policy":"accept"','"policy":"drop"')],
    ["extra expression", exact.replace('"expr":[','"expr":[{"accept":null},')], ["missing rule", document(table, chain, rule(18980,18101))],
    ["wrong order", document(table, chain, rule(18990,18102), rule(18980,18101))], ["extra chain", document(table,chain,chain,rule(18980,18101),rule(18990,18102))],
    ["other UID", exact.replace('[18101,0,997]','[18102,0,997]')], ["single port", exact.replace('[18981,18980]','[18980]')],
    ["wrong protocol", exact.replace('"protocol":"tcp"','"protocol":"udp"')], ["wrong interface", exact.replace('"lo"','"eth0"')],
    ["inverted UID", exact.replace('"op":"!="','"op":"=="')], ["wrong verdict", exact.replace('{"reject":{"type":"tcp reset"}}','{"accept":null}')],
    ["duplicate attribute", exact.replace('"prio":0','"prio":1,"prio":0')],
  ])("rejects %s in preexisting kernel state without repair", async (_, kernel) => {
    replies = ["997\n", listed(true), kernel]; await expect(run()).rejects.toThrow(); expect(writes).toEqual([]);
  });
  it.each([1, document(table,chain), ""])('rejects ambiguous installation after apply: %j', async reply => {
    replies = ["997\n", listed(false), "", reply]; await expect(run()).rejects.toThrow(); expect(writes).toHaveLength(1);
  });
  it.each(["0\n","0997\n","18102\n","997\n998\n"])('rejects invalid or conflicting Caddy identity %j', async uid => {
    replies = [uid]; await expect(run()).rejects.toThrow(); expect(spawn).toHaveBeenCalledTimes(1);
  });
  it("rejects a partial second read even when JSON had appeared exact", async () => {
    replies = ["997\n", listed(true), exact, active.replace(/[^\n]*18102[^\n]*\n/u, ""), "997\n"];
    await expect(run()).rejects.toThrow();
  });
  it("retains the operation until close even after a kill deadline and late exit", async () => {
    vi.useFakeTimers(); const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    replies = ["997\n", listed(false), null]; let done = false;
    const failed = expect(run()).rejects.toThrow().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1); expect(pending).toBeDefined(); controller.abort();
    await vi.advanceTimersByTimeAsync(2000); expect(done).toBe(false); expect(warning).toHaveBeenCalledTimes(1);
    pending!.emit("exit", null, "SIGKILL"); await vi.advanceTimersByTimeAsync(12000); expect(done).toBe(false);
    pending!.emit("close", null, "SIGKILL"); await failed; expect(spawn).toHaveBeenCalledTimes(3); expect(closeSync).toHaveBeenCalledWith(62);
  });
  it("holds a first cancellation after exit until pipes close without signaling a retired child", async () => {
    vi.useFakeTimers(); replies = ["997\n", listed(false), null];
    const outcome = vi.fn(); const task = run().then(outcome, outcome);
    await vi.advanceTimersByTimeAsync(1);
    const child = pending!; child.emit("exit", 0, null); controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    expect(process.kill).not.toHaveBeenCalled(); expect(child.kill).not.toHaveBeenCalled(); expect(outcome).not.toHaveBeenCalled();
    child.emit("close", 0, null); await task;
    expect(outcome).toHaveBeenCalledWith(controller.signal.reason); expect(vi.getTimerCount()).toBe(0);
  });
  it("holds a spawned apply whose parent reader fails to close until child and pipes close", async () => {
    vi.useFakeTimers(); replies = ["997\n", listed(false), null];
    const error = Error("parent reader close failed"); closeSync.mockImplementation(fd => { if (fd === 62) throw error; });
    const outcome = vi.fn(); const task = run().then(outcome, outcome);
    await vi.advanceTimersByTimeAsync(1);
    const child = pending!; expect(outcome).not.toHaveBeenCalled(); expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.emit("exit", null, "SIGKILL"); await vi.advanceTimersByTimeAsync(100); expect(outcome).not.toHaveBeenCalled();
    child.emit("close", null, "SIGKILL"); await task;
    expect(outcome).toHaveBeenCalledWith(error); expect(closeSync.mock.calls).toEqual([[61], [62]]); expect(vi.getTimerCount()).toBe(0);
  });
  it("releases the untransferred reader if closing the writer fails before spawn", async () => {
    replies = ["997\n", listed(false)]; closeSync.mockImplementation(fd => { if (fd === 61) throw Error("writer close failed"); });
    await expect(run()).rejects.toThrow("writer close failed"); expect(spawn).toHaveBeenCalledTimes(2);
    expect(closeSync.mock.calls).toEqual([[61], [62]]);
  });
  it("joins a descriptor-exhausted spawn that has no pipes or PID and releases its timers", async () => {
    vi.useFakeTimers(); const child = Object.assign(new EventEmitter(), { kill: vi.fn() }); spawn.mockReturnValueOnce(child);
    const outcome = vi.fn(); const task = run().then(outcome, outcome);
    child.emit("error", Object.assign(Error("spawn EMFILE"), { code: "EMFILE" }));
    await vi.advanceTimersByTimeAsync(100); expect(outcome).not.toHaveBeenCalled();
    child.emit("close", -24, null); await task;
    expect(outcome).toHaveBeenCalledWith(expect.objectContaining({ code: "operator_required" }));
    expect(process.kill).not.toHaveBeenCalled(); expect(child.kill).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it("closes both anonymous descriptors on synchronous spawn failure", async () => {
    replies = ["997\n", listed(false)]; const ordinary = spawn.getMockImplementation()!;
    spawn.mockImplementation((...args) => { if (args[1][0] === "-f") throw Error("spawn failed"); return ordinary(...args); });
    await expect(run()).rejects.toThrow("spawn failed"); expect(closeSync.mock.calls).toEqual([[61], [62]]);
  });
  it("rejects a linked or substituted read descriptor before spawning nft", async () => {
    replies = ["997\n", listed(false)]; fstatSync.mockReturnValueOnce({ isFile: () => true, uid: 0n, gid: 0n, mode: 0o100400n, nlink: 0n, dev: 3n, ino: 4n, get size() { return BigInt(Buffer.byteLength(writes.at(-1) ?? "")); } })
      .mockReturnValueOnce({ isFile: () => true, uid: 0n, gid: 0n, mode: 0o100400n, nlink: 1n, dev: 3n, ino: 9n });
    await expect(run()).rejects.toThrow(); expect(spawn).toHaveBeenCalledTimes(2); expect(closeSync).toHaveBeenCalledWith(61); expect(closeSync).toHaveBeenCalledWith(62);
  });
  it("does not treat an asynchronous check as a live lease", async () => {
    check = async () => { throw new Error("revoked"); }; replies = ["997\n", listed(false), "", exact, active, "997\n"];
    await expect(run()).rejects.toThrow(); expect(spawn).not.toHaveBeenCalled();
  });
  it("never launches the OS helper outside a root Linux supervisor", async () => {
    vi.spyOn(process, "geteuid").mockReturnValue(1000); await expect(run()).rejects.toThrow(); expect(spawn).not.toHaveBeenCalled();
  });
  it("never spawns on stale admission", async () => {
    controller.abort(); await expect(run()).rejects.toThrow(); expect(spawn).not.toHaveBeenCalled();
  });
  it("rejects dormant flags omitted by an older JSON printer", async () => {
    replies = ["997\n", listed(true), exact, active.replace("\tchain", "\tflags dormant\n\tchain"), "997\n"];
    await expect(run()).rejects.toThrow(); expect(writes).toEqual([]);
  });
  it("rejects a conflicting same-name IPv4 table before applying", async () => {
    replies = ["997\n", document({ table: { family: "ip", name: "openmausbot", handle: 2 } })];
    await expect(run()).rejects.toThrow(); expect(writes).toEqual([]);
  });
  it("rejects changed identity after measurement", async () => {
    replies = ["997\n", listed(true), exact, active, "996\n"]; await expect(run()).rejects.toThrow();
  });
  it("does not continue after an unsuccessful exclusive create", async () => {
    replies = ["997\n", listed(false), 1, exact]; await expect(run()).rejects.toThrow(); expect(spawn).toHaveBeenCalledTimes(3);
  });
  it("rejects malformed inventory instead of inferring absence", async () => {
    replies = ["997\n", "{}"]; await expect(run()).rejects.toThrow(); expect(writes).toEqual([]);
  });
  it("checks authority again after command output and before apply", async () => {
    replies = ["997\n", listed(false)]; let revoked = false;
    check = () => { if (revoked) throw Error("lost lease"); }; afterOutput = () => { if (spawn.mock.calls.length === 2) revoked = true; };
    await expect(run()).rejects.toThrow("lost lease"); expect(writes).toEqual([]);
  });
  it.each(["abort", "lease", "timeout"])("kills and joins a pending apply for %s", async mode => {
    vi.useFakeTimers(); replies = ["997\n", listed(false), null]; let revoked = false;
    check = () => { if (revoked) throw Error("lost lease"); }; const task = run(); let done = false;
    const failed = expect(task).rejects.toThrow().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1); expect(pending).toBeDefined();
    if (mode === "abort") controller.abort(); else if (mode === "lease") revoked = true;
    await vi.advanceTimersByTimeAsync(mode === "timeout" ? 10000 : 150); expect(pending!.kill).toHaveBeenCalledWith("SIGKILL");
    expect(done).toBe(false); pending!.emit("close", null, "SIGKILL"); await failed; expect(spawn).toHaveBeenCalledTimes(3);
  });
});

it.each(["exact", "missing", "partial"])("measures an interrupted fence with %s kernel state without issuing a batch", async state => {
  replies = state === "missing" ? ["997\n", listed(false)] : ["997\n", listed(true), state === "partial" ? document(table, chain, rule(18980,18101)) : exact, active, "997\n"];
  const task = measureExistingFleetStartupFence(raw, controller.signal, check);
  if (state === "exact") await expect(task).resolves.toBeUndefined(); else await expect(task).rejects.toMatchObject({code:"operator_required"});
  expect(writes).toEqual([]); expect(openSync).not.toHaveBeenCalled();
});
