import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

type Context = { fixture: string; dockerPath: string; dockerEndpoint: string; admissionSha256: string; fixtureSourceSha256: string; allocationHelperSha256: string };
export type AllocationIdentity = { name: string; owner: string; fixture: string; scenario: string };
export type AllocationDaemon = { findByName(name: string): Promise<string[]>; findById(id: string): Promise<string[]>; inspect(id: string): Promise<unknown>; remove(id: string): Promise<void> };
type Phase = "dispatched" | "created" | "running" | "exited" | "scenario-failed" | "unresolved" | "cleanup-failed" | "removed";
type Resource = { Id: string; Name: string; Created: string; Config: { Labels: Record<string, string> }; State: { Status: string } };
type Witness = { kind: "create-response"; id: string; observedAt: string } | { kind: "resource-observation"; id: string; observedAt: string; resource: Resource };
type Allocation = AllocationIdentity & { phase: Phase; witness: Witness | null; lastError: string | null; attempts: number; receipt: { ownedResourceAbsent: true; containerId: string; observedAt: string } | null };
type Journal = { schemaVersion: 1; context: Context; owner: string; allocations: Allocation[] };
type Claim = { pid: number; token: string };
const idPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const namePattern = /^momo-fleet-readonly-[0-9a-f-]{36}$/;
const phases: Phase[] = ["dispatched", "created", "running", "exited", "scenario-failed", "unresolved", "cleanup-failed", "removed"];

function privateDirectory(path: string) {
  assert.ok(isAbsolute(path) && resolve(path) === path && realpathSync(path) === path);
  const stat = lstatSync(path);
  assert.ok(stat.isDirectory() && (stat.mode & 0o077) === 0 && stat.uid === process.getuid!());
}

function readPrivate(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 && stat.uid === process.getuid!() && stat.size <= 1024 * 1024);
    const named = lstatSync(path);
    assert.ok(named.dev === stat.dev && named.ino === stat.ino && named.isFile());
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function durableFile(path: string, value: unknown, exclusive = false) {
  const parent = resolve(path, "..");
  const temporary = exclusive ? path : join(parent, `.allocation-${randomUUID()}.tmp`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2) + "\n"); fsyncSync(fd); }
  finally { closeSync(fd); }
  try {
    if (!exclusive) renameSync(temporary, path);
    syncDirectory(parent);
  } finally { if (!exclusive) rmSync(temporary, { force: true }); }
}

function acquireOwner(directory: string) {
  const claims = join(directory, "allocation-owners");
  if (!existsSync(claims)) {
    try { mkdirSync(claims, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  privateDirectory(claims);
  const entries = readdirSync(claims);
  assert.ok(entries.every(name => /^\d{8}$/.test(name) || /^\.claim-[0-9a-f-]{36}\.tmp$/.test(name)));
  const names = entries.filter(name => /^\d{8}$/.test(name)).sort();
  if (names.length) {
    const name = names.at(-1)!;
    const previous = join(claims, name);
    privateDirectory(previous);
    const claim = readPrivate(join(previous, "claim.json")) as Claim;
    assert.ok(Number.isSafeInteger(claim.pid) && claim.pid > 0 && uuidPattern.test(claim.token));
    const released = join(previous, "released.json");
    if (existsSync(released)) assert.deepEqual(readPrivate(released), claim);
    else {
      let alive = true;
      try { process.kill(claim.pid, 0); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
      assert.ok(!alive, "active allocation owner; recovery cannot overlap a run or another reconciler");
    }
  }
  const next = names.length ? Number(names.at(-1)!) + 1 : 1;
  assert.ok(next < 100_000_000);
  const base = join(claims, String(next).padStart(8, "0"));
  const claim = { pid: process.pid, token: randomUUID() };
  const candidate = join(claims, `.claim-${claim.token}.tmp`);
  mkdirSync(candidate, { mode: 0o700 });
  try {
    durableFile(join(candidate, "claim.json"), claim, true);
    // A published claim directory is nonempty, so rename cannot replace a concurrent owner's claim.
    renameSync(candidate, base);
    syncDirectory(claims);
  } finally { rmSync(candidate, { recursive: true, force: true }); }
  return () => durableFile(join(base, "released.json"), claim);
}

function resourceWitness(value: unknown, identity: AllocationIdentity, id: string): Resource {
  assert.ok(value && typeof value === "object");
  const resource = value as Resource;
  assert.equal(resource.Id, id); assert.match(id, idPattern);
  assert.equal(resource.Name, `/${identity.name}`);
  assert.equal(resource.Config?.Labels?.["momo.fixture"], identity.fixture);
  assert.equal(resource.Config?.Labels?.["momo.fixture.owner"], identity.owner);
  assert.ok(typeof resource.Created === "string" && Number.isFinite(Date.parse(resource.Created)));
  assert.ok(["created", "running", "paused", "restarting", "removing", "exited", "dead"].includes(resource.State?.Status));
  return { Id: id, Name: resource.Name, Created: resource.Created, Config: { Labels: { "momo.fixture": identity.fixture, "momo.fixture.owner": identity.owner } }, State: { Status: resource.State.Status } };
}

function validateJournal(value: unknown, context: Context): Journal {
  assert.ok(value && typeof value === "object");
  const journal = value as Journal;
  assert.equal(journal.schemaVersion, 1);
  assert.deepEqual(journal.context, context, "allocation daemon/source context mismatch");
  assert.match(journal.owner, uuidPattern);
  assert.ok(Array.isArray(journal.allocations) && journal.allocations.length <= 64);
  assert.equal(new Set(journal.allocations.map(item => item.name)).size, journal.allocations.length);
  for (const item of journal.allocations) {
    assert.match(item.name, namePattern); assert.equal(item.owner, journal.owner); assert.equal(item.fixture, context.fixture);
    assert.match(item.scenario, /^[a-z0-9-]{1,80}$/); assert.ok(phases.includes(item.phase));
    assert.ok(Number.isSafeInteger(item.attempts) && item.attempts >= 0);
    assert.ok(item.lastError === null || (typeof item.lastError === "string" && item.lastError.length <= 2048));
    if (item.witness !== null) {
      assert.ok(["create-response", "resource-observation"].includes(item.witness.kind));
      assert.match(item.witness.id, idPattern); assert.ok(Number.isFinite(Date.parse(item.witness.observedAt)));
      if (item.witness.kind === "resource-observation") resourceWitness(item.witness.resource, item, item.witness.id);
    }
    if (item.phase === "removed") {
      assert.ok(item.witness && item.receipt?.ownedResourceAbsent === true);
      assert.equal(item.receipt.containerId, item.witness.id);
      assert.ok(Number.isFinite(Date.parse(item.receipt.observedAt)));
    } else assert.equal(item.receipt, null);
  }
  return journal;
}

export function openFleetAllocations(directory: string, context: Context, initial?: { owner: string }) {
  privateDirectory(directory);
  syncDirectory(resolve(directory, ".."));
  assert.match(context.fixture, /^[a-z][a-z0-9.-]{1,80}$/);
  assert.ok(isAbsolute(context.dockerPath)); assert.match(context.dockerEndpoint, /^unix:\/\/[A-Za-z0-9_./-]+$/);
  for (const digest of [context.admissionSha256, context.fixtureSourceSha256, context.allocationHelperSha256]) assert.match(digest, idPattern);
  const path = join(directory, "allocations.json");
  if (initial) { assert.ok(!existsSync(path), "allocation journal already exists"); assert.match(initial.owner, uuidPattern); }
  if (!initial) validateJournal(readPrivate(path), context);
  const release = acquireOwner(directory);
  let journal: Journal;
  try {
    if (initial) {
      assert.ok(!existsSync(path), "allocation journal already exists");
      journal = { schemaVersion: 1, context: structuredClone(context), owner: initial.owner, allocations: [] };
      durableFile(path, journal);
    } else journal = validateJournal(readPrivate(path), context);
  } catch (error) { release(); throw error; }
  let closed = false, creating = false;
  const reconciliations = new Map<string, Promise<void>>();
  const save = (next: Journal) => { durableFile(path, next); journal = next; };
  const current = (name: string) => {
    const found = journal.allocations.find(item => item.name === name);
    assert.ok(found, "unknown allocation"); return found;
  };
  const update = (name: string, change: Partial<Allocation>) => {
    assert.ok(!closed, "allocation owner closed");
    save({ ...journal, allocations: journal.allocations.map(item => item.name === name ? { ...item, ...change } : item) });
  };
  const reconcile = (name: string, daemon: AllocationDaemon): Promise<void> => {
    assert.ok(!closed && !creating, "allocation owner is closed or create still active");
    const active = reconciliations.get(name);
    if (active) return active;
    const attempt = (async () => {
      const allocation = current(name);
      if (allocation.phase === "removed") return;
      update(name, { attempts: allocation.attempts + 1 });
      try {
        const found = await daemon.findByName(allocation.name);
        assert.ok(found.length <= 1, "multiple resources for exact allocation name");
        for (const id of found) assert.match(id, idPattern);
        let witness = current(name).witness;
        if (found.length) {
          const id = found[0]!;
          const resource = resourceWitness(await daemon.inspect(id), allocation, id);
          if (witness) assert.equal(witness.id, id, "allocation resource ID changed");
          else {
            witness = { kind: "resource-observation", id, resource, observedAt: new Date().toISOString() };
            update(name, { witness, phase: "created", lastError: null });
          }
          await daemon.remove(id);
        }
        // Empty discovery cannot close a dispatched create without an already observed daemon witness.
        assert.ok(witness, "daemon create completion unresolved; rerun recovery for the retained exact allocation");
        assert.deepEqual(await daemon.findByName(allocation.name), [], "owned resource remains by name");
        assert.deepEqual(await daemon.findById(witness.id), [], "owned resource remains by ID");
        update(name, { phase: "removed", lastError: null, receipt: { ownedResourceAbsent: true, containerId: witness.id, observedAt: new Date().toISOString() } });
      } catch (error) {
        update(name, { phase: current(name).witness ? "cleanup-failed" : "unresolved", lastError: (error instanceof Error ? error.message : String(error)).slice(0, 2048) });
        throw error;
      }
    })();
    reconciliations.set(name, attempt);
    void attempt.finally(() => reconciliations.delete(name)).catch(() => undefined);
    return attempt;
  };
  return {
    records: () => structuredClone(journal.allocations),
    async create(scenario: string, dispatch: (identity: AllocationIdentity) => Promise<string>): Promise<Allocation> {
      assert.ok(!closed && !creating && reconciliations.size === 0, "allocation owner is busy or closed");
      assert.ok(journal.allocations.every(item => item.phase === "removed"), "unresolved allocation prohibits a next allocation");
      assert.ok(journal.allocations.length < 64); assert.match(scenario, /^[a-z0-9-]{1,80}$/);
      const allocation: Allocation = { name: `momo-fleet-readonly-${randomUUID()}`, owner: journal.owner, fixture: context.fixture, scenario, phase: "dispatched", witness: null, lastError: null, attempts: 0, receipt: null };
      save({ ...journal, allocations: [...journal.allocations, allocation] });
      creating = true;
      try {
        const id = await dispatch({ name: allocation.name, owner: allocation.owner, fixture: allocation.fixture, scenario });
        assert.match(id, idPattern);
        update(allocation.name, { phase: "created", witness: { kind: "create-response", id, observedAt: new Date().toISOString() } });
        return structuredClone(current(allocation.name));
      } catch (error) {
        update(allocation.name, { phase: "unresolved", lastError: (error instanceof Error ? error.message : String(error)).slice(0, 2048) });
        throw error;
      } finally { creating = false; }
    },
    phase(name: string, phase: "running" | "exited" | "scenario-failed") {
      assert.ok(current(name).witness && current(name).phase !== "removed"); update(name, { phase });
    },
    reconcile,
    async recover(daemon: AllocationDaemon) { for (const allocation of journal.allocations) await reconcile(allocation.name, daemon); },
    close() {
      if (closed) return;
      assert.ok(!creating && reconciliations.size === 0, "allocation work still active");
      release(); closed = true;
    },
  };
}

export function dockerAllocationDaemon(call: (argv: string[], timeout: number, cleanup: boolean) => Promise<{ stdout: string }>): AllocationDaemon {
  const list = async (filter: string) => {
    const response = await call(["ps", "--all", "--no-trunc", "--filter", filter, "--format", "{{.ID}}"], 20_000, true);
    const ids = response.stdout.trim() ? response.stdout.trim().split("\n") : [];
    assert.ok(ids.length <= 1); for (const id of ids) assert.match(id, idPattern);
    return ids;
  };
  return {
    findByName(name) { assert.match(name, /^momo-fleet-readonly-[a-z0-9-]+$/); return list(`name=^/${name}$`); },
    findById(id) { assert.match(id, idPattern); return list(`id=${id}`); },
    async inspect(id) { assert.match(id, idPattern); return JSON.parse((await call(["inspect", "--type", "container", id, "--format", "{{json .}}"], 20_000, true)).stdout); },
    async remove(id) { assert.match(id, idPattern); const response = await call(["rm", "--force", id], 20_000, true); assert.equal(response.stdout.trim(), id); },
  };
}
