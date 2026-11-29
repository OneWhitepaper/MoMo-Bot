import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { parseFleetBootstrap, serializeFleetBootstrap, type FleetBootstrap } from "./fleet-bootstrap.ts";

const format = "openmausbot.fleet.bootstrap";
const bootstrapId = "a20c900e-52be-4fdb-9db5-d6e0be130b31";
const jobId = "020c900e-52be-4fdb-9db5-d6e0be130b31";
const root = {
  version: 2, revision: 1, hostId: "120c900e-52be-4fdb-9db5-d6e0be130b31", generation: "220c900e-52be-4fdb-9db5-d6e0be130b31",
  recoveryRequiredJobId: null, domain: "fleet.example", nextPort: 9120, nextUid: 3712, workspaces: {}, tombstones: [],
};
const workspace = {
  slug: "lab", host: "lab.fleet.example", port: 9100, webhookPort: 9101, status: "suspended", createdAt: "2025-01-01T00:00:00.000Z",
};
const reservation = {
  workspaceId: "320c900e-52be-4fdb-9db5-d6e0be130b31", slug: "lab", unixUser: "omb-lab", uid: 3612, gid: 3812,
  home: "/var/lib/openmausbot/lab", dataDir: "/var/lib/openmausbot/lab/.openmausbot", port: 9100, webhookPort: 9101,
};
const row = { ...workspace, reservation, currentRelease: null, previousRelease: null, activeJobId: null };
const legacy = { operator: "synthetic", workspaces: { lab: workspace }, version: 1, domain: root.domain, nextPort: root.nextPort };
const imported = { ...root, operator: legacy.operator, workspaces: { lab: row } };
const encoder = new TextEncoder();
const utf8 = (text: string) => encoder.encode(text);
const json = (data: object) => utf8(` \n${JSON.stringify(data, null, 2)}\r\n`);
const empty = { kind: "empty" } as const;
const data = (genesis: Uint8Array = json(root), origin: FleetBootstrap["origin"] = empty): FleetBootstrap =>
  ({ format, version: 1, bootstrapId, phase: "prepared", origin, genesis });
const legacyOrigin = (original: Uint8Array = json(legacy)) => ({ kind: "legacy-v1" as const, original });
const blob = (bytes: Uint8Array) => ({
  encoding: "base64", byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), data: Buffer.from(bytes).toString("base64"),
});
const wire = (genesis: Uint8Array = json(root), origin: FleetBootstrap["origin"] = empty) => ({
  format, version: 1, bootstrapId, phase: "prepared", origin: origin.kind === "empty" ? origin : { kind: origin.kind, original: blob(origin.original) },
  genesis: blob(genesis),
});
const parse = (text: string) => parseFleetBootstrap(utf8(text));
const rejectData = (input: unknown) => assert.throws(() => serializeFleetBootstrap(input as FleetBootstrap), /Invalid fleet bootstrap input/);
const rejectWire = (input: string | Uint8Array) => assert.throws(() => parseFleetBootstrap(typeof input === "string" ? utf8(input) : input), /Invalid fleet bootstrap input/);

for (const phase of ["prepared", "committed"] as const) {
  test(`canonicalizes an outer ${phase} envelope without changing its embedded bytes`, () => {
    const genesis = json(imported);
    for (const origin of [empty, legacyOrigin()]) {
      const fixture = { ...data(origin.kind === "empty" ? json(root) : genesis, origin), phase };
      const expected = { ...wire(fixture.genesis, origin), phase };
      const { format, ...rest } = expected;
      const parsed = parse(`\r\n${JSON.stringify({ ...rest, format }, null, 2)}\t \n`);
      assert.deepEqual(parsed, fixture);
      assert.equal(serializeFleetBootstrap(parsed), JSON.stringify(expected));
      assert.equal(serializeFleetBootstrap(fixture), JSON.stringify(expected));
    }
  });
}

test("owns the embedded inputs and each parsed result independently", () => {
  const genesis = Buffer.from(json(imported));
  const original = json(legacy);
  const text = serializeFleetBootstrap(data(genesis, legacyOrigin(original)));
  const bytes = Buffer.from(text);
  const first = parseFleetBootstrap(bytes);
  genesis.fill(0);
  original.fill(0);
  bytes.fill(0);
  assert.equal(serializeFleetBootstrap(first), text);
  const second = parse(text);
  assert.equal(second.origin.kind, "legacy-v1");
  assert.notEqual(second.genesis.buffer, second.origin.original.buffer);
  second.origin.original.fill(0);
  second.genesis.fill(0);
  assert.equal(serializeFleetBootstrap(first), text);
});

test("rejects unrecognized envelope fields and unsupported format values", () => {
  const fixture = wire();
  for (const patch of [
    { format: "fleet.bootstrap" }, { version: 2 }, { version: "1" }, { bootstrapId: bootstrapId.toUpperCase() },
    { bootstrapId: bootstrapId + "\n" }, { phase: "verified" }, { origin: { kind: "unknown" } }, { origin: { kind: "legacy-v1" } },
    { origin: { kind: "empty", original: fixture.genesis } }, { verified: true }, { genesis: undefined }, { origin: null },
  ]) {
    rejectWire(JSON.stringify({ ...fixture, ...patch }));
    rejectData({ ...data(), ...patch });
  }
});

test("rejects invalid UTF-8, BOM, duplicate decoded keys, and excess nesting", () => {
  const text = JSON.stringify(wire());
  for (const raw of [
    `\ufeff${text}`, text.replace('"phase"', '"phase":"committed","ph\\u0061se"'),
    text.replace('"encoding"', '"encod\\u0069ng":"base64","encoding"'),
    text.replace('"kind"', '"kind":"empty","kind"'),
    text.replace('"prepared"', '['.repeat(13) + '"prepared"' + ']'.repeat(13)),
    text + '{}',
  ]) rejectWire(raw);
  const bad = utf8(text);
  bad[2] = 0xfe;
  rejectWire(bad);
  for (const bytes of [utf8(`\ufeff${new TextDecoder().decode(json(root))}`), Uint8Array.of(0xff)]) {
    rejectWire(JSON.stringify(wire(bytes)));
    rejectData(data(bytes));
  }
});

test("rejects dishonest or noncanonical blob metadata before accepting the embedded registry", () => {
  const genesis = utf8(new TextDecoder().decode(json(root)).padEnd(550, " "));
  const fixture = wire(genesis);
  assert.equal(fixture.genesis.data.slice(-4), "IA==");
  for (const patch of [
    { encoding: "hex" }, { sha256: fixture.genesis.sha256.toUpperCase() }, { sha256: "0".repeat(64) }, { sha256: fixture.genesis.sha256 + "\n" },
    { byteLength: genesis.length - 1 }, { byteLength: genesis.length + 0.5 }, { byteLength: Number.MAX_SAFE_INTEGER + 1 }, { byteLength: "550" },
    { data: fixture.genesis.data.replace(/=$/, "") }, { data: fixture.genesis.data.replace(/IA==$/, "IB==") },
    { data: fixture.genesis.data.replace(/IA==$/, "I_==") }, { data: fixture.genesis.data.replace(/IA==$/, "I-==") },
    { data: fixture.genesis.data.replace(/IA==$/, "I ==") }, { data: fixture.genesis.data + "\n" }, { ignored: true },
  ]) rejectWire(JSON.stringify({ ...fixture, genesis: { ...fixture.genesis, ...patch } }));
  const text = JSON.stringify(fixture);
  rejectWire(text.replace('"byteLength":550', '"byteLength":550.000000000000000001'));
  rejectWire(text.replace('"version":1', '"version":1.000000000000000001'));
  assert.equal(serializeFleetBootstrap(parse(text.replace('"byteLength":550', '"byteLength":5.50e2'))), text);
});

test("bounds raw bytes including whitespace and each decoded payload", () => {
  const mib = 1024 * 1024;
  const fixture = utf8(JSON.stringify(wire()));
  const oversizedOuter = new Uint8Array(24 * mib + 1).fill(0x20);
  oversizedOuter.set(fixture);
  rejectWire(oversizedOuter);
  const oversizedPayload = new Uint8Array(8 * mib + 1).fill(0x20);
  oversizedPayload.set(json(root));
  rejectData(data(oversizedPayload));
  rejectWire(JSON.stringify(wire(oversizedPayload)));
  const forged = wire(oversizedPayload);
  rejectWire(JSON.stringify({ ...forged, genesis: { ...forged.genesis, byteLength: 8 * mib } }));
  oversizedPayload.set(json(legacy));
  rejectData(data(json(imported), legacyOrigin(oversizedPayload)));
  rejectWire(JSON.stringify(wire(json(imported), legacyOrigin(oversizedPayload))));
});

test("requires clean revision-one genesis and an empty workspace and tombstone set for empty origin", () => {
  const tombstone = { reservation, purgedAt: workspace.createdAt, jobId };
  for (const genesis of [
    { ...root, version: 1 }, { ...root, revision: 2 }, { ...root, recoveryRequiredJobId: jobId },
    { ...root, workspaces: { lab: row } }, { ...root, tombstones: [tombstone] },
  ]) {
    rejectWire(JSON.stringify(wire(json(genesis))));
    rejectData(data(json(genesis)));
  }
  const active = json({ ...imported, workspaces: { lab: { ...row, activeJobId: jobId } } });
  rejectWire(JSON.stringify(wire(active, legacyOrigin())));
  rejectData(data(active, legacyOrigin()));
});

test("accepts legacy omission and preserves explicitly false accountCreated", () => {
  const legacyRow = { ...workspace, accountCreated: false };
  const original = json({ version: 1, domain: root.domain, nextPort: root.nextPort, workspaces: { lab: legacyRow } });
  const genesis = json({ ...root, workspaces: { lab: { ...row, accountCreated: false } } });
  const input = data(genesis, legacyOrigin(original));
  assert.deepEqual(parse(serializeFleetBootstrap(input)), input);
});

test("requires legacy genesis to describe the same pure import result", () => {
  const release = {
    version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "fixture", architecture: "arm64", url: "https://fleet.example/release.tgz",
    sha256: "b".repeat(64), bytes: 1, dataSchema: 1, readableSchemas: [1],
  };
  for (const genesis of [
    { ...imported, nextPort: 9130 }, { ...imported, operator: undefined }, { ...imported, workspaces: {} },
    { ...imported, workspaces: { lab: { ...row, status: "running" } } },
    { ...imported, workspaces: { lab: { ...row, accountCreated: false } } },
    { ...imported, workspaces: { lab: { ...row, currentRelease: release } } },
    { ...imported, workspaces: { lab: { ...row, port: 9190, reservation: { ...reservation, port: 9190 } } } },
    { ...imported, workspaces: { lab: { ...row, reservation: { ...reservation, home: "/synthetic/lab" } } } },
  ]) {
    rejectWire(JSON.stringify(wire(json(genesis), legacyOrigin())));
    rejectData(data(json(genesis), legacyOrigin()));
  }
  const original = utf8(new TextDecoder().decode(json(legacy)).replace('"version": 1', '"version": 2, "versi\\u006fn": 1'));
  rejectWire(JSON.stringify(wire(json(imported), legacyOrigin(original))));
  rejectData(data(json(imported), legacyOrigin(original)));
});

test("rejects caller hooks and other non-data object shapes without invoking them", () => {
  let hits = 0;
  const hook = () => { hits++; throw new Error("caller hook ran"); };
  const trap = { get: hook, ownKeys: hook, getPrototypeOf: hook, getOwnPropertyDescriptor: hook };
  const cyclic = { ...data(), origin: { kind: "legacy-v1", original: {} } };
  cyclic.origin.original = cyclic;
  for (const input of [
    new Proxy(data(), trap), Object.defineProperty({ ...data() }, "genesis", { get: hook, enumerable: true }),
    Object.assign(Object.create({ toJSON: hook }), data()), { ...data(), toJSON: hook },
    { ...data(), origin: new Proxy(empty, trap) }, { ...data(), origin: Object.create(empty) },
    Object.defineProperty({ ...data() }, "hidden", { value: true }), { ...data(), [Symbol()]: true }, cyclic,
  ]) rejectData(input);
  assert.equal(hits, 0);
});

test("rejects views with unsafe backing stores or custom properties without invoking hooks", () => {
  let hits = 0;
  const hook = () => { hits++; throw new Error("caller hook ran"); };
  class CustomBytes extends Uint8Array {}
  const detached = new Uint8Array(new ArrayBuffer(16));
  const hookedBacking = json(root);
  Object.defineProperty(hookedBacking.buffer, "resizable", { get: hook });
  structuredClone(detached.buffer, { transfer: [detached.buffer] });
  for (const bytes of [
    new Proxy(json(root), { get: hook, getPrototypeOf: hook, ownKeys: hook }), new CustomBytes(json(root)),
    new Uint8Array(new SharedArrayBuffer(16)), new Uint8Array(Reflect.construct(ArrayBuffer, [16, { maxByteLength: 32 }]) as ArrayBuffer), detached,
    Object.defineProperty(json(root), "buffer", { get: hook }), Object.defineProperty(json(root), "toJSON", { value: hook }),
    Object.assign(json(root), { [Symbol()]: true }), hookedBacking,
  ]) {
    rejectData(data(bytes));
    rejectData(data(json(imported), legacyOrigin(bytes)));
    rejectWire(bytes);
  }
  assert.equal(hits, 0);
});
