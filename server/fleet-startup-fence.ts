import { spawn } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual, types } from "node:util";
import { createFleetFenceRules } from "./fleet-fence.ts";
import { parseFleetRegistryV2, type FleetReservation } from "./fleet-registry.ts";

const name = "openmausbot", family = "inet", nft = "/usr/sbin/nft", id = "/usr/bin/id";
const failure = () => Object.assign(new Error("Fleet startup fence could not be measured"), { code: "operator_required" });
function block(): never { throw failure(); }
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : block();
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : block();
function checkKeys(row: Record<string, unknown>, keys: string[]) {
  if (!isDeepStrictEqual(Object.keys(row).sort(), keys.sort())) block();
}
function field(value: unknown, key: string) {
  const row = object(value); checkKeys(row, [key]); return row[key];
}
function body(value: unknown, key: string) {
  const { handle, ...content } = object(field(value, key));
  if (typeof handle !== "number" || !Number.isSafeInteger(handle) || handle < 1) block();
  return content;
}
function records(text: string) {
  const parsed: unknown = JSON.parse(text);
  // nft emits JSON through Jansson. Refuse duplicate keys or lossy numeric values before interpreting a snapshot.
  if (text.replace(/"(?:[^"\\]|\\.)*"|[\r\n\t ]+/gu, token => token.startsWith('"') ? token : "") !== JSON.stringify(parsed)) block();
  const [head, ...rows] = array(field(parsed, "nftables"));
  const meta = object(field(head, "metainfo"));
  checkKeys(meta, ["version", "release_name", "json_schema_version"]);
  if (meta.json_schema_version !== 1 || typeof meta.version !== "string" || !meta.version || typeof meta.release_name !== "string") block();
  return rows;
}
function exists(text: string) {
  let found = false;
  for (const listing of records(text)) {
    const table = body(listing, "table");
    if (typeof table.family !== "string" || typeof table.name !== "string" || !table.name) block();
    if (table.name === name) {
      if (found || !isDeepStrictEqual(table, { name, family })) block();
      found = true;
    }
  }
  return found;
}
function matchSet(value: unknown, op: string, left: object, expected: number[]) {
  const match = object(field(value, "match")); checkKeys(match, ["op", "left", "right"]);
  const set = array(field(match.right, "set"));
  if (match.op !== op || !isDeepStrictEqual(match.left, left) || set.length !== expected.length || !expected.every(n => set.includes(n))) block();
}
function measure(text: string, reservations: FleetReservation[], caddy: number) {
  const [table, chain, ...rules] = records(text);
  if (!isDeepStrictEqual(body(table, "table"), { family, name }) || !isDeepStrictEqual(body(chain, "chain"),
    { family, table: name, name: "output", type: "filter", hook: "output", prio: 0, policy: "accept" }) || rules.length !== reservations.length) block();
  for (const [i, r] of reservations.entries()) {
    const { expr, ...scope } = body(rules[i], "rule");
    if (!isDeepStrictEqual(scope, { family, table: name, chain: "output" })) block();
    const statements = array(expr);
    if (statements.length !== 4 || !isDeepStrictEqual(statements[0], { match: { op: "==", left: { meta: { key: "oifname" } }, right: "lo" } }) ||
      !isDeepStrictEqual(statements[3], { reject: { type: "tcp reset" } })) block();
    matchSet(statements[1], "==", { payload: { protocol: "tcp", field: "dport" } }, [r.port, r.webhookPort]);
    matchSet(statements[2], "!=", { meta: { key: "skuid" } }, [0, caddy, r.uid]);
  }
}

function sortedMembers(raw: string) {
  return raw.split(", ").map(Number).sort((a, b) => a - b);
}
function measureText(text: string, reservations: FleetReservation[], caddy: number) {
  const lines = text.split("\n");
  if (lines.length !== reservations.length + 6 || !isDeepStrictEqual(lines.slice(0, 3),
    ["table inet openmausbot {", "\tchain output {", "\t\ttype filter hook output priority 0; policy accept;"]) ||
    !isDeepStrictEqual(lines.slice(-3), ["\t}", "}", ""])) block();
  for (const [i, r] of reservations.entries()) {
    const rule = /^\t\toifname "lo" tcp dport \{ ([0-9]+, [0-9]+) \} meta skuid != \{ ([0-9]+, [0-9]+, [0-9]+) \} reject with tcp reset$/u.exec(lines[i + 3]!);
    if (!rule || !isDeepStrictEqual(sortedMembers(rule[1]!), [r.port, r.webhookPort].sort((a,b) => a-b)) ||
      !isDeepStrictEqual(sortedMembers(rule[2]!), [0, caddy, r.uid].sort((a,b) => a-b))) block();
  }
}

function anonymousBatch(input: string) {
  // Linux UAPI __O_TMPFILE is 020000000; Node 24 exposes the architecture-specific O_DIRECTORY but not O_TMPFILE.
  const writer = openSync("/run", 0o20000000 | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_EXCL | constants.O_RDWR, 0o400);
  let reader: number | undefined;
  try {
    try {
      const original = fstatSync(writer, { bigint: true });
      if (!original.isFile() || original.uid !== 0n || original.nlink !== 0n || (original.mode & 0o7777n) !== 0o400n) block();
      writeFileSync(writer, input);
      reader = openSync(`/proc/self/fd/${writer}`, constants.O_RDONLY);
      const actual = fstatSync(reader, { bigint: true });
      if (!actual.isFile() || actual.dev !== original.dev || actual.ino !== original.ino || actual.nlink !== 0n || actual.size !== BigInt(Buffer.byteLength(input))) block();
    } finally { closeSync(writer); }
    return reader;
  } catch (error) { if (reader !== undefined) closeSync(reader); throw error; }
}

function command(program: typeof id | typeof nft, args: string[], signal: AbortSignal, current: () => void, input?: string) {
  current();
  const fd = input === undefined ? undefined : anonymousBatch(input);
  const launch = () => {
    current();
    return spawn(program, args, { cwd: "/", env: { LC_ALL: "C", PATH: "/usr/sbin:/usr/bin:/sbin:/bin" }, detached: true, stdio: [fd ?? "ignore", "pipe", "pipe"] as const });
  };
  let child: ReturnType<typeof launch>;
  try { child = launch(); } catch (error) { if (fd !== undefined) closeSync(fd); throw error; }
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0, stopping = false, exited = false, reason: unknown;
    let join: NodeJS.Timeout | undefined;
    function cleanup() {
      clearTimeout(join); clearTimeout(timeout); clearInterval(monitor); signal.removeEventListener("abort", abort);
    }
    function stop(error: unknown) {
      if (stopping) return;
      stopping = true; reason = error;
      if (child.pid && !exited) {
        try { child.kill("SIGKILL"); } catch { /* A failed kill leaves the command unconfirmed until close. */ }
      }
      join = setTimeout(() => {
        process.emitWarning("Fleet fence command termination is unconfirmed; holding its operation until close", { code: "FLEET_FENCE_JOIN_PENDING" });
      }, 1500);
    }
    const abort = () => stop(signal.reason);
    const timeout = setTimeout(() => stop(failure()), 10000);
    const monitor = setInterval(() => { if (!stopping) try { current(); } catch (error) { stop(error); } }, 100);
    child.once("close", (code, termSignal) => {
      cleanup();
      try {
        current();
        if (stopping) throw reason;
        if (code !== 0 || termSignal) block();
        resolve(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)));
      } catch (error) { reject(error); }
    });
    child.once("exit", () => { exited = true; });
    child.on("error", () => stop(failure()));
    signal.addEventListener("abort", abort, { once: true });
    const { stdout, stderr } = child;
    stdout?.on("error", () => stop(failure()));
    stderr?.on("error", () => stop(failure()));
    stderr?.on("data", () => stop(failure()));
    stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) stop(failure()); else if (!stopping) chunks.push(chunk);
    });
    if (!stdout || !stderr) stop(failure());
    if (fd !== undefined) try { closeSync(fd); } catch (error) { stop(error); }
    try { current(); } catch (error) { stop(error); }
  });
}

/** The held worker must check its native session, current registry and lease through every effect and confirmation. */
export async function applyAndMeasureFleetStartupFence(registryRaw: string, signal: AbortSignal, check: () => void): Promise<void> {
  if (arguments.length !== 3) block();
  return startupFence(registryRaw, signal, check, true);
}

export async function measureExistingFleetStartupFence(registryRaw: string, signal: AbortSignal, check: () => void): Promise<void> {
  if (arguments.length !== 3) block();
  return startupFence(registryRaw, signal, check, false);
}

async function startupFence(registryRaw: string, signal: AbortSignal, check: () => void, allowCreate: boolean): Promise<void> {
  if (process.platform !== "linux" || process.geteuid?.() !== 0 || process.getegid?.() !== 0) block();
  const current = () => {
    signal.throwIfAborted();
    const result: unknown = check();
    if (types.isPromise(result)) void result.catch(() => {});
    if (result !== undefined) block();
    signal.throwIfAborted();
  };
  const run = async (program: typeof id | typeof nft, args: string[], input?: string) => {
    const text = await command(program, args, signal, current, input); current(); return text;
  };
  current();
  const reservations = Object.values(parseFleetRegistryV2(registryRaw).workspaces).map(w => w.reservation);
  if (!reservations.length) block();
  const identity = await run(id, ["-u", "caddy"]);
  if (!/^[1-9][0-9]{0,9}\n$/u.test(identity)) block();
  const caddy = Number(identity), rules = createFleetFenceRules({ registryRaw, caddyUid: caddy });
  if (!exists(await run(nft, ["-j", "-n", "list", "tables"]))) {
    if (!allowCreate) block();
    const prefix = "add table inet openmausbot\nflush table inet openmausbot\n";
    if (!rules.startsWith(prefix)) block();
    // nft create fails if another writer adds the table between inventory and this transaction.
    if (await run(nft, ["-f", "-"], `create table inet openmausbot\n${rules.slice(prefix.length)}`) !== "") block();
  }
  measure(await run(nft, ["-j", "-n", "list", "table", family, name]), reservations, caddy);
  // nftables 1.0.6 and 1.0.9's JSON printer drops the last reference to a single table flag. Verify the complete live text listing, including dormant/offload flags.
  const listing = await run(nft, ["-n", "list", "table", family, name]);
  measureText(listing, reservations, caddy);
  if (await run(id, ["-u", "caddy"]) !== identity) block();
  current();
}
