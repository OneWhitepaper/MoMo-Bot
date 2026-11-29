import assert from "node:assert/strict";
import test from "node:test";
import { parseFleetBootstrap } from "./fleet-bootstrap.ts";
import { createFleetEmptyBootstrap } from "./fleet-empty-bootstrap.ts";
import { parseFleetRegistryV2 } from "./fleet-registry.ts";

const selection = { domain: "nodes.example.test", nextPort: 8810, nextUid: 50_000 };
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const invalid = /^Error: Invalid empty Fleet bootstrap request$/;
const decodeBootstrap = (raw: string) => parseFleetBootstrap(Buffer.from(raw));

test("empty initialization issues a revision-one registry and commits to the same bytes in both phases", () => {
  const bundle = createFleetEmptyBootstrap(selection);
  const registry = parseFleetRegistryV2(bundle.registry);
  const prepared = decodeBootstrap(bundle.prepared);
  const committed = decodeBootstrap(bundle.committed);
  assert.deepEqual(registry, {
    version: 2, revision: 1, hostId: registry.hostId, generation: registry.generation, recoveryRequiredJobId: null,
    ...selection, workspaces: Object.create(null), tombstones: [],
  });
  assert.equal(Object.hasOwn(registry, "operator"), false);
  for (const id of [registry.hostId, registry.generation, prepared.bootstrapId]) assert.match(id, uuidV4);
  assert.equal(new Set([registry.hostId, registry.generation, prepared.bootstrapId]).size, 3);
  assert.deepEqual(prepared.origin, { kind: "empty" });
  assert.equal(prepared.phase, "prepared");
  assert.equal(committed.phase, "committed");
  assert.deepEqual(committed, { ...prepared, phase: "committed" });
  assert.equal(Buffer.from(prepared.genesis).toString("utf8"), bundle.registry);
  assert.equal(Object.isFrozen(bundle), true);
});

test("a distinct initialization gets fresh identities and does not retain caller objects", () => {
  const input = { ...selection };
  const one = createFleetEmptyBootstrap(input);
  input.nextPort = 9310;
  const two = createFleetEmptyBootstrap(input);
  const original = parseFleetRegistryV2(one.registry);
  const second = parseFleetRegistryV2(two.registry);
  assert.equal(original.nextPort, 8810);
  assert.equal(second.nextPort, 9310);
  assert.notEqual(original.hostId, second.hostId);
  assert.notEqual(original.generation, second.generation);
  assert.notEqual(decodeBootstrap(one.prepared).bootstrapId, decodeBootstrap(two.prepared).bootstrapId);
});

test("limits the initial cursor so a workspace pair and next cursor are representable", () => {
  for (const [nextPort, nextUid] of [[1024, 1000], [65526, 4294967294]] as const) {
    const registry = parseFleetRegistryV2(createFleetEmptyBootstrap({ ...selection, nextPort, nextUid }).registry);
    assert.equal(registry.nextPort, nextPort);
    assert.equal(registry.nextUid, nextUid);
  }
  for (const nextPort of [1023, 65527, 65536, Infinity, 8809.5, "8810"]) {
    assert.throws(() => createFleetEmptyBootstrap({ ...selection, nextPort }), invalid);
  }
  for (const nextUid of [0, 999, 4294967295, NaN, 50_000.5, "50000"]) {
    assert.throws(() => createFleetEmptyBootstrap({ ...selection, nextUid }), invalid);
  }
});

test("refuses foreign fields, caller-supplied identity, and ambiguous request values", () => {
  for (const value of [null, "nodes.example.test", [], { domain: selection.domain }, Object.create(selection),
    { ...selection, domain: "host" }, { ...selection, domain: "  nodes.example.test" },
    { ...selection, domain: "https://nodes.example.test" }, { ...selection, domain: "nodes.example.test\n" },
    ...["hostId", "generation", "bootstrapId", "operator", "root", "genesis", "legacy", "lockHeld"].map(key => ({ ...selection, [key]: "caller" })),
    { ...selection, [Symbol("external")]: null },
  ]) assert.throws(() => createFleetEmptyBootstrap(value), invalid);
});

test("refuses a new hostname the Fleet host enrollment would reject without changing registry compatibility", () => {
  const domain = "Nodes.Example.test";
  assert.throws(() => createFleetEmptyBootstrap({ ...selection, domain }), invalid);
  const registry = JSON.parse(createFleetEmptyBootstrap(selection).registry);
  assert.equal(parseFleetRegistryV2(JSON.stringify({ ...registry, domain })).domain, domain);
});

test("refuses accessors and proxies without consulting caller-controlled code", () => {
  let calls = 0;
  const accessor = { ...selection, get domain() { calls++; return selection.domain; } };
  const hidden = Object.defineProperty({ ...selection }, "nextUid", { enumerable: false });
  const proxy = new Proxy(selection, { ownKeys() { calls++; return Reflect.ownKeys(selection); } });
  for (const input of [accessor, hidden, proxy]) assert.throws(() => createFleetEmptyBootstrap(input), invalid);
  assert.equal(calls, 0);
});
