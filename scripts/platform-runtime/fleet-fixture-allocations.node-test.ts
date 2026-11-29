import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openFleetAllocations, dockerAllocationDaemon, type AllocationIdentity, type AllocationDaemon } from "./fleet-fixture-allocations.ts";

const context = { fixture: "momo.fleet-store-readonly", dockerPath: "/synthetic/docker", dockerEndpoint: "unix:///synthetic/daemon.sock", admissionSha256: "a".repeat(64), fixtureSourceSha256: "b".repeat(64), allocationHelperSha256: "c".repeat(64) };
const containerId = "1".repeat(64);
const evidence = process.env.MOMO_ALLOCATION_TEST_EVIDENCE;

function retain(name: string, value: unknown) {
  if (!evidence) return;
  mkdirSync(evidence, { recursive: true, mode: 0o700 });
  writeFileSync(join(evidence, `${name}.json`), JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
}

class Daemon implements AllocationDaemon {
  resources = new Map<string, { Id: string; Name: string; Created: string; Config: { Labels: Record<string, string> }; State: { Status: string } }>();
  removals: string[] = [];
  failRemoval = false;
  committed(identity: AllocationIdentity) {
    this.resources.set(containerId, { Id: containerId, Name: `/${identity.name}`, Created: "2026-11-22T00:00:00.000Z", Config: { Labels: { "momo.fixture": identity.fixture, "momo.fixture.owner": identity.owner } }, State: { Status: "created" } });
    return containerId;
  }
  async findByName(name: string) { return [...this.resources.values()].filter(item => item.Name === `/${name}`).map(item => item.Id); }
  async findById(id: string) { return this.resources.has(id) ? [id] : []; }
  async inspect(id: string) { return structuredClone(this.resources.get(id)); }
  async remove(id: string) {
    this.removals.push(id);
    if (this.failRemoval) { this.failRemoval = false; throw new Error("synthetic removal unavailable"); }
    this.resources.delete(id);
  }
}

function fixture(t: { after(fn: () => void): void }) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "momo-fleet-allocation-protocol-")));
  const journal = openFleetAllocations(directory, context, { owner: randomUUID() });
  const owners = [journal];
  t.after(() => {
    for (const owner of owners) owner.close();
    if (evidence) cpSync(directory, join(evidence, directory.split("/").at(-1)!), { recursive: true });
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, journal, owners, daemon: new Daemon() };
}

test("late daemon commit after client deadline remains unresolved until exact resource witness", async t => {
  const { directory, journal, daemon } = fixture(t);
  let dispatched!: AllocationIdentity;
  await assert.rejects(journal.create("synthetic", async identity => {
    dispatched = identity;
    const disk = JSON.parse(readFileSync(join(directory, "allocations.json"), "utf8"));
    assert.equal(disk.allocations[0].name, identity.name);
    assert.equal(disk.allocations[0].phase, "dispatched");
    return await new Promise<string>((_, reject) => setTimeout(() => reject(new Error("client deadline")), 5));
  }), /client deadline/);
  await assert.rejects(journal.reconcile(dispatched.name, daemon), /completion unresolved/);
  await assert.rejects(journal.create("forbidden", async () => assert.fail("second create dispatched")), /unresolved allocation/);
  assert.equal(journal.records()[0]!.witness, null);
  assert.equal(journal.records()[0]!.phase, "unresolved");
  retain("late-unresolved", journal.records());
  daemon.committed(dispatched);
  await journal.reconcile(dispatched.name, daemon);
  assert.equal(journal.records()[0]!.witness?.kind, "resource-observation");
  assert.equal(journal.records()[0]!.phase, "removed");
  assert.deepEqual(daemon.removals, [containerId]);
  assert.equal(journal.records()[0]!.receipt?.ownedResourceAbsent, true);
  retain("late-removed", journal.records());
});

test("lost successful create response is reconciled from daemon identity", async t => {
  const { journal, daemon } = fixture(t);
  await assert.rejects(journal.create("synthetic", async identity => {
    daemon.committed(identity);
    throw new Error("response lost");
  }), /response lost/);
  await journal.recover(daemon);
  assert.equal(journal.records()[0]!.phase, "removed");
  assert.equal(journal.records()[0]!.witness?.id, containerId);
  retain("lost-response-removed", journal.records());
});

test("dispatched process interruption and restart recover the persisted exact owner", async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "momo-fleet-allocation-crash-")));
  const moduleUrl = new URL("./fleet-fixture-allocations.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { writeFileSync } from "node:fs";
    import { openFleetAllocations } from ${JSON.stringify(moduleUrl)};
    const journal = openFleetAllocations(process.argv[1], JSON.parse(process.argv[2]), { owner: ${JSON.stringify(randomUUID())} });
    await journal.create("synthetic", async identity => {
      writeFileSync(process.argv[1] + "/dispatch.json", JSON.stringify(identity), { mode: 0o600 });
      process.exit(37);
    });
  `, directory, JSON.stringify(context)], { encoding: "utf8", timeout: 10_000, env: { PATH: "/usr/bin:/bin", HOME: directory, TMPDIR: directory } });
  assert.equal(child.status, 37, child.stderr);
  retain("dispatch-process-exit", { status: child.status, stderr: child.stderr });
  const identity = JSON.parse(readFileSync(join(directory, "dispatch.json"), "utf8"));
  const daemon = new Daemon();
  const journal = openFleetAllocations(directory, context);
  t.after(() => {
    journal.close();
    if (evidence) cpSync(directory, join(evidence, "interrupted-process"), { recursive: true });
    rmSync(directory, { recursive: true, force: true });
  });
  await assert.rejects(journal.recover(daemon), /completion unresolved/);
  retain("restart-unresolved", journal.records());
  daemon.committed(identity);
  await journal.recover(daemon);
  assert.equal(journal.records()[0]!.name, identity.name);
  assert.equal(journal.records()[0]!.phase, "removed");
  assert.deepEqual(daemon.removals, [containerId]);
  retain("restart-removed", journal.records());
});

test("failed removal can be retried after process owner restart", async t => {
  const { directory, journal, owners, daemon } = fixture(t);
  const allocation = await journal.create("synthetic", async identity => daemon.committed(identity));
  daemon.failRemoval = true;
  await assert.rejects(journal.reconcile(allocation.name, daemon), /removal unavailable/);
  assert.equal(journal.records()[0]!.phase, "cleanup-failed");
  retain("removal-failed", journal.records());
  journal.close();
  const restarted = openFleetAllocations(directory, context);
  owners.push(restarted);
  await restarted.recover(daemon);
  assert.deepEqual(daemon.removals, [containerId, containerId]);
  assert.equal(restarted.records()[0]!.phase, "removed");
  retain("removal-retried", restarted.records());
});

test("lost removal response is resolved by absence only after durable creation witness", async t => {
  const { directory, journal, daemon } = fixture(t);
  const allocation = await journal.create("synthetic", async identity => daemon.committed(identity));
  daemon.remove = async id => {
    const disk = JSON.parse(readFileSync(join(directory, "allocations.json"), "utf8"));
    assert.equal(disk.allocations[0].witness.id, id);
    daemon.resources.delete(id);
    throw new Error("removal response lost");
  };
  await assert.rejects(journal.reconcile(allocation.name, daemon), /removal response lost/);
  await journal.reconcile(allocation.name, daemon);
  assert.equal(journal.records()[0]!.receipt?.ownedResourceAbsent, true);
});

for (const wrong of ["name", "owner", "fixture", "id", "created", "status"] as const) {
  test(`refuses removal for wrong ${wrong} in daemon inspection`, async t => {
    const { journal, daemon } = fixture(t);
    const allocation = await journal.create("synthetic", async identity => daemon.committed(identity));
    const inspect = daemon.inspect.bind(daemon);
    daemon.inspect = async id => {
      const value = (await inspect(id))!;
      if (wrong === "name") value.Name = "/unrelated";
      else if (wrong === "owner") value.Config.Labels["momo.fixture.owner"] = randomUUID();
      else if (wrong === "fixture") value.Config.Labels["momo.fixture"] = "unrelated";
      else if (wrong === "id") value.Id = "2".repeat(64);
      else if (wrong === "created") value.Created = "invalid";
      else value.State.Status = "uncommitted";
      return value;
    };
    await assert.rejects(journal.reconcile(allocation.name, daemon));
    assert.deepEqual(daemon.removals, []);
    assert.notEqual(journal.records()[0]!.phase, "removed");
  });
}

test("concurrent recovery refuses active process and a mismatched daemon context", t => {
  const { directory } = fixture(t);
  assert.throws(() => openFleetAllocations(directory, context), /active allocation owner/);
  assert.throws(() => openFleetAllocations(directory, { ...context, dockerEndpoint: "unix:///other.sock" }), /context/);
});

test("an interrupted unpublished recovery claim cannot corrupt restart ownership", t => {
  const { directory, journal, owners } = fixture(t);
  journal.close();
  const interrupted = join(directory, "allocation-owners", `.claim-${randomUUID()}.tmp`);
  mkdirSync(interrupted, { mode: 0o700 });
  writeFileSync(join(interrupted, "claim.json"), "{", { mode: 0o600 });
  const restarted = openFleetAllocations(directory, context);
  owners.push(restarted);
  assert.deepEqual(restarted.records(), []);
});

test("ambiguous create cannot adopt an exact-name resource with another owner", async t => {
  const { journal, daemon } = fixture(t);
  await assert.rejects(journal.create("synthetic", async identity => {
    daemon.committed({ ...identity, owner: randomUUID() });
    throw new Error("response lost");
  }), /response lost/);
  await assert.rejects(journal.recover(daemon));
  assert.equal(journal.records()[0]!.witness, null);
  assert.equal(journal.records()[0]!.phase, "unresolved");
  assert.deepEqual(daemon.removals, []);
  retain("wrong-owner-unresolved", journal.records());
});

test("adapter uses exact name discovery, full IDs and bounded cleanup commands", async () => {
  const calls: Array<{ argv: string[]; timeout: number; cleanup: boolean }> = [];
  const daemon = dockerAllocationDaemon(async (argv, timeout, cleanup) => {
    calls.push({ argv, timeout, cleanup });
    return { stdout: argv[0] === "inspect" ? JSON.stringify({ Id: containerId }) : argv[0] === "rm" ? `${containerId}\n` : "" };
  });
  await daemon.findByName("momo-fleet-readonly-test");
  await daemon.findById(containerId);
  await daemon.inspect(containerId);
  await daemon.remove(containerId);
  assert.deepEqual(calls.map(call => call.argv), [
    ["ps", "--all", "--no-trunc", "--filter", "name=^/momo-fleet-readonly-test$", "--format", "{{.ID}}"],
    ["ps", "--all", "--no-trunc", "--filter", `id=${containerId}`, "--format", "{{.ID}}"],
    ["inspect", "--type", "container", containerId, "--format", "{{json .}}"],
    ["rm", "--force", containerId],
  ]);
  assert.ok(calls.every(call => call.timeout === 20_000 && call.cleanup));
});
