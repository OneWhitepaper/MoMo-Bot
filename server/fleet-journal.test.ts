import { describe, expect, it } from "vitest";
import { assertFleetCommandReplay, createFleetCommandIdentity, fingerprintFleetCommand, parseFleetHostCommand } from "./fleet-journal.ts";

const operationId = "11111111-1111-4111-8111-111111111111";
const hostId = "22222222-2222-4222-8222-222222222222";
const generation = "33333333-3333-4333-8333-333333333333";
const workspaceId = "44444444-4444-4444-8444-444444444444";
const secondWorkspaceId = "55555555-5555-4555-8555-555555555555";
const sourceOperationId = "66666666-6666-4666-8666-666666666666";
const digest = "a".repeat(64);
const invalidMessage = "Invalid fleet command input";
const conflictMessage = "Fleet command identity conflict";
const literalFingerprint = "524a62715f30a1ba5db9aeb5d8cc5771dd9f722b790278d7585f1fa5f3c4df76";

function release(): Record<string, unknown> {
  return { version: "1.2.3-rc.1+build.2", sourceCommit: "a".repeat(40), buildId: "momo-1.2.3", architecture: "arm64",
    url: "https://releases.example.invalid/v1.2.3/momo.tar.gz", sha256: digest, bytes: 1234, dataSchema: 2, readableSchemas: [1, 2] };
}

function command(action = "suspend", kind = "remote"): Record<string, unknown> {
  const base = { version: 1, kind, operationId, hostId, generation, action, expectedRevision: action === "init" ? 0 : 7 };
  if (kind === "maintenance") return { ...base, ...(["users", "providers"].includes(action) ? { workspaceId } : {}),
    localInputFile: `/run/openmausbot/inputs/${operationId}.json`, localInputSha256: digest };
  return { ...base, workspaceIds: [workspaceId], ...(["provision", "upgrade"].includes(action) ? { release: release() } : {}),
    ...(action === "provision" ? { workspaceSlug: "alpha", createdAt: "2026-11-23T01:02:03.004Z" } : {}),
    ...(["provision", "resume"].includes(action) ? { seedRef: "seed_momo-1", seedSha256: digest } : {}),
    ...(["recover", "rollback"].includes(action) ? { sourceOperationId } : {}) };
}

const cases = [
  ...["provision", "resume", "suspend", "retain", "purge", "upgrade", "recover", "rollback"].map((action) => ["remote", action] as const),
  ...["init", "migrate-registry", "users", "providers"].map((action) => ["maintenance", action] as const),
];

function expectInvalid(value: unknown): void {
  expect(() => fingerprintFleetCommand(value)).toThrow(invalidMessage);
  expect(() => createFleetCommandIdentity(value)).toThrow(invalidMessage);
  expect(() => assertFleetCommandReplay(createFleetCommandIdentity(command()), value)).toThrow(invalidMessage);
}

describe("fleet command schema", () => {
  it.each(cases)("accepts only the %s/%s fields and creates owned commands", (kind, action) => {
    const input = command(action, kind);
    const parsed = parseFleetHostCommand(JSON.stringify(input));
    expect(parsed).toEqual(input);
    expect(createFleetCommandIdentity(input).command).toEqual(input);
    expect(parsed).not.toBe(input);
  });

  it.each(cases)("rejects each missing required %s/%s field", (kind, action) => {
    const input = command(action, kind);
    for (const field of Object.keys(input)) {
      const missing = { ...input };
      delete missing[field];
      expectInvalid(missing);
      expectInvalid({ ...input, [field]: null });
      expect(() => parseFleetHostCommand(JSON.stringify(missing))).toThrow(invalidMessage);
    }
  });

  it.each(cases)("rejects branch-incompatible and unknown %s/%s fields", (kind, action) => {
    const input = command(action, kind);
    const extras = { workspaceIds: [workspaceId], workspaceId, release: release(), seedRef: "seed", seedSha256: digest,
      sourceOperationId, localInputFile: `/run/openmausbot/inputs/${operationId}.json`, localInputSha256: digest,
      shell: "synthetic-private-input", argv: [], provider: {}, key: "synthetic-private-input", email: "fixture@example.invalid", config: {} };
    for (const [field, value] of Object.entries(extras)) if (!Object.hasOwn(input, field)) expectInvalid({ ...input, [field]: value });
  });

  it.each(["operationId", "hostId", "generation"])("requires canonical bounded %s UUIDs", (field) => {
    for (const value of ["", null, 1, "A1111111-1111-4111-8111-111111111111", "11111111-1111-0111-8111-111111111111",
      "11111111-1111-9111-8111-111111111111", "11111111-1111-4111-7111-111111111111", `${operationId}\n`]) expectInvalid({ ...command(), [field]: value });
    for (const version of [1, 8]) expect(createFleetCommandIdentity({ ...command(), [field]: `11111111-1111-${version}111-b111-111111111111` }).command).toBeDefined();
  });

  it("restricts revision zero to maintenance init and requires safe integers", () => {
    for (const [kind, action] of cases) {
      expectInvalid({ ...command(action, kind), expectedRevision: action === "init" ? -1 : 0 });
      for (const value of [1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "7"]) expectInvalid({ ...command(action, kind), expectedRevision: value });
      expect(createFleetCommandIdentity({ ...command(action, kind), expectedRevision: Number.MAX_SAFE_INTEGER }).command.expectedRevision).toBe(Number.MAX_SAFE_INTEGER);
    }
    expectInvalid({ ...command(), version: 2 });
    expectInvalid({ ...command(), kind: "local" });
    expectInvalid({ ...command(), action: "users" });
    expectInvalid(command("suspend", "maintenance"));
  });

  it("bounds ordered distinct workspace targets for each remote action", () => {
    for (const action of ["provision", "resume", "suspend", "retain", "purge"]) {
      for (const value of [[], [workspaceId, secondWorkspaceId], [operationId, operationId], ["invalid"], null]) expectInvalid({ ...command(action), workspaceIds: value });
    }
    const maximum = Array.from({ length: 1000 }, (_, i) => `${(i + 1).toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`);
    for (const action of ["upgrade", "recover", "rollback"]) {
      expect(createFleetCommandIdentity({ ...command(action), workspaceIds: maximum }).command).toBeDefined();
      for (const value of [[], [...maximum, secondWorkspaceId], [workspaceId, workspaceId], ["invalid"]]) expectInvalid({ ...command(action), workspaceIds: value });
    }
    for (const action of ["recover", "rollback"]) {
      expectInvalid({ ...command(action), sourceOperationId: operationId });
      expectInvalid({ ...command(action), sourceOperationId: "invalid" });
    }
    for (const action of ["users", "providers"]) expectInvalid({ ...command(action, "maintenance"), workspaceId: "invalid" });
  });

  it("bounds seed references and validates lowercase content commitments", () => {
    for (const action of ["provision", "resume"]) {
      expect(createFleetCommandIdentity({ ...command(action), seedRef: "a".repeat(96) }).command).toBeDefined();
      for (const seedRef of ["", "a".repeat(97), "../seed", "a b", "猫", "a\n"]) expectInvalid({ ...command(action), seedRef });
      for (const seedSha256 of ["", "A".repeat(64), "a".repeat(63), `${digest}\n`]) expectInvalid({ ...command(action), seedSha256 });
    }
  });

  it.each(cases.filter(([kind]) => kind === "maintenance"))("binds %s/%s spool metadata to the operation", (kind, action) => {
    for (const localInputFile of ["/tmp/input.json", `/run/openmausbot/inputs/${sourceOperationId}.json`,
      `/run/openmausbot/inputs/../inputs/${operationId}.json`, `/run/openmausbot/inputs/${operationId}.json\n`]) expectInvalid({ ...command(action, kind), localInputFile });
    for (const localInputSha256 of ["A".repeat(64), "0".repeat(63), "", null]) expectInvalid({ ...command(action, kind), localInputSha256 });
  });
});

describe("fleet release commitment validation", () => {
  it("accepts canonical release bounds and independent schema arrays", () => {
    const value = release();
    const accepted = createFleetCommandIdentity({ ...command("upgrade"), release: value });
    expect(accepted.command).toMatchObject({ release: value });
    expect(createFleetCommandIdentity({ ...command("upgrade"), release: { ...value, architecture: "x64", version: "0.0.0", buildId: "a", bytes: Number.MAX_SAFE_INTEGER } }).command).toBeDefined();
    expect(createFleetCommandIdentity({ ...command("upgrade"), release: { ...value, readableSchemas: Array.from({ length: 64 }, (_, i) => i + 1) } }).command).toBeDefined();
  });

  it("rejects missing, unknown and malformed release fields", () => {
    const input = release();
    for (const field of Object.keys(input)) {
      const missing = { ...input };
      delete missing[field];
      expectInvalid({ ...command("upgrade"), release: missing });
      expectInvalid({ ...command("upgrade"), release: { ...input, [field]: null } });
    }
    const invalidFields: Record<string, unknown[]> = {
      version: ["01.2.3", "1.2", "1.2.3-01", "v1.2.3", "1.2.3" + "+a".repeat(64), "1.2.3\n"],
      sourceCommit: ["A".repeat(40), "a".repeat(39)], buildId: ["-momo", "a/b", "a".repeat(129)], architecture: ["amd64"],
      url: ["http://releases.example.invalid/v1", "https://user:pass@releases.example.invalid/v1", "https://releases.example.invalid/v1?x=1",
        "https://releases.example.invalid/v1#x", "https://releases.example.invalid/Latest/x", "https://releases.example.invalid/%6catest/x",
        "https://releases.example.invalid/x\\y", "https://releases.example.invalid/a b", "https://releases.example.invalid/%zz", "https://x.invalid/" + "a".repeat(2048)],
      sha256: ["A".repeat(64), "a".repeat(65)], bytes: [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1],
      dataSchema: [0, 1.5, 3], readableSchemas: [[], [1, 1, 2], [1], [0, 2], [1.5, 2], Array.from({ length: 65 }, (_, i) => i + 1)],
      unexpected: ["synthetic-private-input"],
    };
    for (const [field, values] of Object.entries(invalidFields)) for (const value of values) expectInvalid({ ...command("upgrade"), release: { ...input, [field]: value } });
  });
});

describe("strict raw and in-memory data", () => {
  it("rejects duplicate decoded root and nested keys before JSON collapse", () => {
    const raw = JSON.stringify(command());
    for (const extra of [`"operationId":"${operationId}"`, `"operati\\u006fnId":"${operationId}"`, `"workspaceIds":["${workspaceId}"]`]) {
      expect(() => parseFleetHostCommand(raw.replace("{", `{${extra},`))).toThrow(invalidMessage);
    }
    const upgrade = JSON.stringify(command("upgrade"));
    expect(() => parseFleetHostCommand(upgrade.replace('"release":{', '"release":{"ver\\u0073ion":"1.2.3",'))).toThrow(invalidMessage);
  });

  it("enforces UTF8 raw size, valid JSON and bounded nesting", () => {
    const raw = JSON.stringify(command());
    expect(parseFleetHostCommand(raw + " ".repeat(256 * 1024 - Buffer.byteLength(raw)))).toEqual(command());
    for (const invalid of [raw + " ".repeat(256 * 1024 - Buffer.byteLength(raw) + 1), '"' + "猫".repeat(90000) + '"',
      "[".repeat(33) + "0" + "]".repeat(33), "{", raw + "x", raw.replace('"expectedRevision":7', '"expectedRevision":1e999'),
      raw.replace('"suspend"', '"suspend\\x20"'), raw.replace('"suspend"', '"suspend\n"'), raw.replace('"version":1', '"version":01'),
      raw.replace('"version":1', '"version":true'), raw.replace('"version":1', '"version":null'), raw + ",", "null", "[]", ""]) {
      expect(() => parseFleetHostCommand(invalid)).toThrow(invalidMessage);
    }
    expect(() => parseFleetHostCommand(null as unknown as string)).toThrow(invalidMessage);
  });

  it("rejects accessors, symbols, non-data prototypes and hidden object fields without reading getters", () => {
    let reads = 0;
    const getter = { ...command() };
    Object.defineProperty(getter, "hostId", { enumerable: true, get: () => { reads++; return hostId; } });
    const hidden = { ...command() };
    Object.defineProperty(hidden, "private", { value: "synthetic-private-input" });
    for (const value of [getter, hidden, Object.assign(Object.create({}), command()), { ...command(), [Symbol("private")]: 1 },
      new Date(), undefined, null, 1, "command"]) expectInvalid(value);
    expect(reads).toBe(0);
    expect(createFleetCommandIdentity(Object.assign(Object.create(null), command())).command).toEqual(command());
  });

  it("copies only ordinary dense own-data arrays and never invokes injected map or iteration", () => {
    let calls = 0;
    const sparse = Array(1);
    const hidden = [workspaceId];
    Object.defineProperty(hidden, "0", { value: workspaceId, enumerable: false });
    const getter = [workspaceId];
    Object.defineProperty(getter, "0", { enumerable: true, get: () => { calls++; return workspaceId; } });
    const ownMap = [workspaceId];
    Object.defineProperty(ownMap, "map", { value: () => { calls++; return [workspaceId]; } });
    const ownIterator = [workspaceId];
    Object.defineProperty(ownIterator, Symbol.iterator, { value: () => { calls++; return [workspaceId][Symbol.iterator](); } });
    const inheritedMap = [workspaceId];
    Object.setPrototypeOf(inheritedMap, Object.assign(Object.create(Array.prototype), { map: () => { calls++; return [workspaceId]; } }));
    const inheritedIterator = [workspaceId];
    Object.setPrototypeOf(inheritedIterator, Object.assign(Object.create(Array.prototype), { [Symbol.iterator]: () => { calls++; return [workspaceId][Symbol.iterator](); } }));
    class CustomArray extends Array<string> {}
    for (const value of [sparse, hidden, getter, ownMap, ownIterator, inheritedMap, inheritedIterator, new CustomArray(workspaceId),
      Object.assign([workspaceId], { extra: 1 }), Object.create(Array.prototype)]) expectInvalid({ ...command(), workspaceIds: value });
    for (const value of [sparse, getter, ownMap, inheritedMap, ownIterator, inheritedIterator]) expectInvalid({ ...command("upgrade"), release: { ...release(), readableSchemas: value } });
    expect(calls).toBe(0);
  });

  it("returns fixed invalid errors without incorporating input or thrown trap text", () => {
    const marker = "synthetic-private-input";
    const proxy = new Proxy({}, { getPrototypeOf() { throw new Error(marker); } });
    const thrownProxy = new Proxy({}, { getPrototypeOf() { throw new Error(marker); } });
    const proxyThrowingProxy = new Proxy({}, { getPrototypeOf() { throw thrownProxy; } });
    for (const value of [{ ...command(), key: marker }, proxy, proxyThrowingProxy]) {
      for (const call of [() => fingerprintFleetCommand(value), () => createFleetCommandIdentity(value),
        () => assertFleetCommandReplay(value, command()), () => assertFleetCommandReplay(createFleetCommandIdentity(command()), value)]) {
        try { call(); expect.fail("Expected invalid input"); } catch (error) { expect((error as Error).message).toBe(invalidMessage); }
      }
    }
  });
});

describe("deterministic command identity and replay", () => {
  it("matches the independently supplied fixed domain-separated SHA256 vector", () => {
    expect(fingerprintFleetCommand(command())).toBe(literalFingerprint);
    expect(createFleetCommandIdentity(command())).toEqual({ command: command(), inputSha256: literalFingerprint });
  });

  it("ignores JSON whitespace and recursively sorts object fields while preserving targets", () => {
    const input = command("upgrade");
    const reordered = Object.fromEntries(Object.entries(input).reverse());
    reordered.release = Object.fromEntries(Object.entries(input.release as Record<string, unknown>).reverse());
    expect(fingerprintFleetCommand(parseFleetHostCommand(JSON.stringify(input, null, 3)))).toBe(fingerprintFleetCommand(reordered));
    expect(fingerprintFleetCommand({ ...input, workspaceIds: [workspaceId, secondWorkspaceId] })).not.toBe(fingerprintFleetCommand({ ...input, workspaceIds: [secondWorkspaceId, workspaceId] }));
  });

  it("commits every admitted field and detects exact metadata replay conflicts", () => {
    const variants: Array<[Record<string, unknown>, Record<string, unknown>]> = [];
    for (const [kind, action] of cases) {
      const input = command(action, kind);
      for (const field of ["hostId", "generation"]) variants.push([input, { ...input, [field]: sourceOperationId }]);
      variants.push([input, { ...input, expectedRevision: 8 }]);
      variants.push([input, { ...input, operationId: secondWorkspaceId, ...(kind === "maintenance" ? { localInputFile: `/run/openmausbot/inputs/${secondWorkspaceId}.json` } : {}) }]);
      if (kind === "remote") variants.push([input, { ...input, workspaceIds: [secondWorkspaceId] }]);
      if (Object.hasOwn(input, "workspaceId")) variants.push([input, { ...input, workspaceId: secondWorkspaceId }]);
      if (Object.hasOwn(input, "seedRef")) {
        variants.push([input, { ...input, seedRef: "seed_2" }], [input, { ...input, seedSha256: "b".repeat(64) }]);
      }
      if (Object.hasOwn(input, "localInputSha256")) variants.push([input, { ...input, localInputSha256: "b".repeat(64) }]);
      if (Object.hasOwn(input, "sourceOperationId")) variants.push([input, { ...input, sourceOperationId: secondWorkspaceId }]);
    }
    const initial = command("upgrade");
    for (const [field, value] of Object.entries({ version: "1.2.4", sourceCommit: "b".repeat(40), buildId: "momo-2", architecture: "x64",
      url: "https://releases.example.invalid/v2/momo.tar.gz", sha256: "b".repeat(64), bytes: 1235, dataSchema: 1, readableSchemas: [2, 1] })) {
      variants.push([initial, { ...initial, release: { ...release(), [field]: value } }]);
    }
    variants.push([command("suspend"), command("retain")], [command("users", "maintenance"), command("providers", "maintenance")]);
    for (const [input, changed] of variants) {
      const identity = createFleetCommandIdentity(input);
      expect(fingerprintFleetCommand(changed)).not.toBe(identity.inputSha256);
      expect(() => assertFleetCommandReplay(identity, changed)).toThrow(conflictMessage);
    }
  });

  it("validates the exact stored identity and refuses corrupt digests before replay", () => {
    const identity = createFleetCommandIdentity(command());
    const accessor = { ...identity };
    Object.defineProperty(accessor, "inputSha256", { enumerable: true, get() { throw new Error("synthetic-private-input"); } });
    for (const value of [null, {}, { command: command() }, { inputSha256: digest }, { ...identity, extra: true },
      { ...identity, inputSha256: "A".repeat(64) }, { ...identity, inputSha256: digest }, { ...identity, command: { ...command(), version: 2 } }, accessor]) {
      expect(() => assertFleetCommandReplay(value, command())).toThrow(invalidMessage);
    }
    expect(assertFleetCommandReplay(identity, command())).toEqual(identity);
    expect(assertFleetCommandReplay(identity, command())).not.toBe(identity);
  });

  it("returns independent nested copies across input, parse, creation and replay", () => {
    const input = command("upgrade");
    const identity = createFleetCommandIdentity(input);
    const replay = assertFleetCommandReplay(identity, input);
    const secondReplay = assertFleetCommandReplay(identity, input);
    const parsed = parseFleetHostCommand(JSON.stringify(input));
    expect(identity.command).not.toBe(input);
    if (identity.command.kind !== "remote" || identity.command.action !== "upgrade" || replay.command.kind !== "remote" || replay.command.action !== "upgrade" || secondReplay.command.kind !== "remote" || secondReplay.command.action !== "upgrade" || parsed.kind !== "remote" || parsed.action !== "upgrade") throw new Error("Fixture branch mismatch");
    identity.command.workspaceIds.push(secondWorkspaceId);
    identity.command.release.readableSchemas.push(3);
    identity.command.release.url = "https://releases.example.invalid/changed";
    expect(input.workspaceIds).toEqual([workspaceId]);
    expect(input.release).toEqual(release());
    for (const value of [replay.command, secondReplay.command, parsed]) {
      expect(value.workspaceIds).toEqual([workspaceId]);
      expect(value.release).toEqual(release());
    }
    replay.command.release.readableSchemas.push(4);
    replay.command.workspaceIds.push(sourceOperationId);
    expect(secondReplay.command.release.readableSchemas).toEqual([1, 2]);
    expect(secondReplay.command.workspaceIds).toEqual([workspaceId]);
    (input.release as Record<string, unknown>).readableSchemas = [99];
    expect(secondReplay.command.release.readableSchemas).toEqual([1, 2]);
  });
});
