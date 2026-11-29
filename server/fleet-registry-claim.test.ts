import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFleetRegistryMetadataClaim } from "./fleet-registry-claim.ts";
import { parseFleetRegistryV2, type FleetRegistryV2, type FleetRegistryWorkspace } from "./fleet-registry.ts";

const targetId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const hostId = "33333333-3333-4333-8333-333333333333";
const generation = "44444444-4444-4444-8444-444444444444";
const operationId = "55555555-5555-4555-8555-555555555555";
const oldId = "66666666-6666-4666-8666-666666666666";
const at = "2026-11-22T01:02:03.004Z";
const baseRaw = '{"version":2,"revision":7,"hostId":"33333333-3333-4333-8333-333333333333","generation":"44444444-4444-4444-8444-444444444444","recoveryRequiredJobId":null,"domain":"example.test","nextPort":8840,"nextUid":50004,"workspaces":{"alpha":{"slug":"alpha","host":"alpha.example.test","port":8810,"webhookPort":8811,"status":"running","createdAt":"2026-11-22T01:02:03.004Z","reservation":{"workspaceId":"11111111-1111-4111-8111-111111111111","slug":"alpha","unixUser":"omb-alpha","uid":50001,"gid":50001,"home":"/var/lib/openmausbot/alpha","dataDir":"/var/lib/openmausbot/alpha/.openmausbot","port":8810,"webhookPort":8811},"currentRelease":null,"previousRelease":null,"activeJobId":null}},"tombstones":[]}';
const claimRaw = '{"version":2,"revision":8,"hostId":"33333333-3333-4333-8333-333333333333","generation":"44444444-4444-4444-8444-444444444444","recoveryRequiredJobId":"55555555-5555-4555-8555-555555555555","domain":"example.test","nextPort":8840,"nextUid":50004,"workspaces":{"alpha":{"slug":"alpha","host":"alpha.example.test","port":8810,"webhookPort":8811,"status":"running","createdAt":"2026-11-22T01:02:03.004Z","reservation":{"workspaceId":"11111111-1111-4111-8111-111111111111","slug":"alpha","unixUser":"omb-alpha","uid":50001,"gid":50001,"home":"/var/lib/openmausbot/alpha","dataDir":"/var/lib/openmausbot/alpha/.openmausbot","port":8810,"webhookPort":8811},"currentRelease":null,"previousRelease":null,"activeJobId":"55555555-5555-4555-8555-555555555555"}},"tombstones":[]}';
const baseDigest = "3db1940357cbf29c98afaa032c5696e35d10fa526f7c2082f174fbb928d40a18";
const claimDigest = "b066a8dca0a713c81034757c6b51f72e18df1363393d21f2aaa6f851e9dec716";
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const release = () => ({ version: "1.2.3", sourceCommit: "a".repeat(40), buildId: "momo_123", architecture: "arm64" as const,
  url: "https://releases.example.test/momo/1.2.3/runtime.tar.gz", sha256: "b".repeat(64), bytes: 12345, dataSchema: 2, readableSchemas: [3, 2, 1] });
function command(action = "suspend"): Record<string, unknown> {
  const common = { version: 1, operationId, hostId, generation, expectedRevision: 7 };
  if (["users", "providers", "init", "migrate-registry"].includes(action)) return { ...common, kind: "maintenance", action,
    ...(action === "init" ? { expectedRevision: 0 } : {}),
    ...(["users", "providers"].includes(action) ? { workspaceId: targetId } : {}),
    localInputFile: `/run/openmausbot/inputs/${operationId}.json`, localInputSha256: "c".repeat(64) };
  return { ...common, kind: "remote", action, workspaceIds: [targetId],
    ...(action === "provision" ? { workspaceSlug: "alpha", createdAt: "2026-11-23T01:02:03.004Z" } : {}),
    ...(["provision", "resume"].includes(action) ? { seedRef: "seed_123", seedSha256: "d".repeat(64) } : {}),
    ...(["provision", "upgrade"].includes(action) ? { release: release() } : {}),
    ...(["recover", "rollback"].includes(action) ? { sourceOperationId: oldId } : {}) };
}
function workspace(slug: string, workspaceId: string, uid: number, port: number): FleetRegistryWorkspace {
  return { slug, host: `${slug}.example.test`, port, webhookPort: port + 1, status: "suspended", createdAt: at,
    reservation: { workspaceId, slug, unixUser: `omb-${slug}`, uid, gid: uid, home: `/var/lib/openmausbot/${slug}`,
      dataDir: `/var/lib/openmausbot/${slug}/.openmausbot`, port, webhookPort: port + 1 }, currentRelease: release(), previousRelease: null, activeJobId: null };
}
function richBase(): FleetRegistryV2 {
  const source = parseFleetRegistryV2(baseRaw);
  source.operator = "momo_operator";
  source.workspaces.alpha!.accountCreated = false;
  source.workspaces.alpha!.currentRelease = release();
  source.workspaces.alpha!.previousRelease = { ...release(), version: "1.2.2", readableSchemas: [2, 1] };
  source.workspaces.beta = workspace("beta", otherId, 50002, 8820);
  source.tombstones = [{ reservation: workspace("old", oldId, 50003, 8830).reservation, purgedAt: at, jobId: otherId }];
  return source;
}

describe("fleet ordinary metadata claims", () => {
  it("binds supplied base text and exact deterministic claim bytes to independent literal digests", () => {
    const result = createFleetRegistryMetadataClaim(baseRaw, command());
    expect(Buffer.from(result.bytes).toString("utf8")).toBe(claimRaw);
    expect(result.base).toEqual({ revision: 7, sha256: baseDigest });
    expect(result.claim).toEqual({ revision: 8, sha256: claimDigest });
    expect(result.registry).toEqual(JSON.parse(claimRaw));
    expect(Object.hasOwn(result.registry, "operator")).toBe(false);
    expect(Object.hasOwn(result.registry.workspaces.alpha!, "accountCreated")).toBe(false);
  });

  it.each(["suspend", "retain", "users", "providers"].flatMap((action) => ["running", "suspended"].map((status) => [action, status])))
  ("claims %s in %s without lifecycle or unrelated metadata edits", (action, status) => {
    const source = richBase();
    source.workspaces.alpha!.status = status as "running" | "suspended";
    const expected = clone(source);
    expected.revision = 8;
    expected.recoveryRequiredJobId = operationId;
    expected.workspaces.alpha!.activeJobId = operationId;
    const result = createFleetRegistryMetadataClaim(JSON.stringify(source), command(action));
    expect(result.registry).toEqual(expected);
    expect(parseFleetRegistryV2(Buffer.from(result.bytes).toString("utf8"))).toEqual(expected);
  });

  it.each(["resume", "purge", "upgrade", "recover", "rollback", "init", "migrate-registry"])
  ("refuses the unsupported %s producer", (action) => {
    expect(() => createFleetRegistryMetadataClaim(baseRaw, command(action))).toThrow(/Unsupported fleet registry claim action/);
  });

  it.each<[string, (source: FleetRegistryV2, input: Record<string, unknown>) => void]>([
    ["host", (_source, input) => { input.hostId = otherId; }],
    ["generation", (_source, input) => { input.generation = otherId; }],
    ["revision", (_source, input) => { input.expectedRevision = 6; }],
    ["absent UUID", (_source, input) => { input.workspaceIds = [operationId]; }],
    ["tombstoned UUID", (_source, input) => { input.workspaceIds = [oldId]; }],
    ["root fence", (source) => { source.recoveryRequiredJobId = otherId; }],
    ["target pointer", (source) => { source.workspaces.alpha!.activeJobId = otherId; }],
    ["unrelated pointer", (source) => { source.workspaces.beta!.activeJobId = otherId; }],
    ["retained", (source) => { source.workspaces.alpha!.status = "retained"; }],
    ["provisioning", (source) => { source.workspaces.alpha!.status = "provisioning"; }],
    ["error", (source) => { source.workspaces.alpha!.status = "error"; }],
  ])("rejects a conflicting %s", (_label, change) => {
    const source = richBase(), input = command();
    change(source, input);
    expect(() => createFleetRegistryMetadataClaim(JSON.stringify(source), input)).toThrow(/Fleet registry claim conflict/);
  });

  it("reserves both increments at the safe-integer boundary", () => {
    const source = JSON.parse(baseRaw), input = command();
    source.revision = Number.MAX_SAFE_INTEGER - 2;
    input.expectedRevision = source.revision;
    expect(createFleetRegistryMetadataClaim(JSON.stringify(source), input).claim.revision).toBe(Number.MAX_SAFE_INTEGER - 1);
    for (const revision of [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
      source.revision = revision;
      input.expectedRevision = revision;
      expect(() => createFleetRegistryMetadataClaim(JSON.stringify(source), input)).toThrow(/Fleet registry claim conflict/);
    }
  });

  it("keeps original base formatting in its hash and rejects a claimed registry as a fresh base", () => {
    const spaced = `\n${baseRaw}\t `;
    const result = createFleetRegistryMetadataClaim(spaced, command());
    expect(result.base.sha256).toBe(createHash("sha256").update(spaced, "utf8").digest("hex"));
    expect(result.base.sha256).not.toBe(baseDigest);
    expect(result.claim.sha256).toBe(claimDigest);
    expect(() => createFleetRegistryMetadataClaim(Buffer.from(result.bytes).toString("utf8"), command())).toThrow(/conflict/);
  });

  it("returns separate owned data and byte projections on deterministic retries", () => {
    const source = richBase(), input = command();
    const text = JSON.stringify(source), before = clone(input);
    const first = createFleetRegistryMetadataClaim(text, input), second = createFleetRegistryMetadataClaim(text, input);
    expect(first).toEqual(second);
    first.bytes.fill(0);
    first.base.sha256 = "e".repeat(64);
    first.registry.workspaces.alpha!.reservation.uid = 99;
    first.registry.workspaces.alpha!.currentRelease!.readableSchemas.push(99);
    first.registry.tombstones[0]!.reservation.port = 9999;
    expect(second).toEqual(createFleetRegistryMetadataClaim(text, input));
    expect(input).toEqual(before);
    expect(source).toEqual(richBase());
  });

  it("orders workspace keys safely while preserving prototype-sensitive slugs", () => {
    const source = richBase();
    const slug = String("constructor");
    source.workspaces[slug] = workspace(slug, operationId, 50004, 8840);
    const result = createFleetRegistryMetadataClaim(JSON.stringify(source), command());
    expect(Object.keys(result.registry.workspaces)).toEqual(["alpha", "beta", "constructor"]);
    expect(result.registry.workspaces[slug]!.reservation.workspaceId).toBe(operationId);
  });

  it("does not invoke command Proxy traps, getters or conversion hooks", () => {
    let calls = 0;
    const hook = () => { calls++; throw { toString: () => { throw 9; } }; };
    for (const input of [new Proxy(command(), { getPrototypeOf: hook }),
      { ...command(), get workspaceIds() { return hook(); } },
      { ...command(), workspaceIds: new Proxy([targetId], { ownKeys: hook }) },
      { ...command(), toJSON: hook }]) {
      expect(() => createFleetRegistryMetadataClaim(baseRaw, input)).toThrow();
    }
    expect(calls).toBe(0);
  });

  it("rejects hidden, symbolic, sparse, cyclic and proof-decorated command data", () => {
    const hidden = command(); Object.defineProperty(hidden, "proof", { value: true });
    const symbol = command(); Object.defineProperty(symbol, Symbol(), { value: true, enumerable: true });
    const cyclic = command(); cyclic.workspaceIds = [cyclic];
    const decorated = [targetId]; Object.defineProperty(decorated, "toJSON", { value: () => [targetId], enumerable: true });
    for (const input of [hidden, symbol, cyclic, { ...command(), workspaceIds: Array(1) },
      { ...command(), workspaceIds: decorated }, { ...command(), verified: true }]) {
      expect(() => createFleetRegistryMetadataClaim(baseRaw, input)).toThrow();
    }
  });

  it("rejects non-lossless raw UTF16, BOM, duplicate base keys and non-string coercion", () => {
    let calls = 0;
    const fake = { toString() { calls++; return baseRaw; } };
    for (const text of [baseRaw.replace("alpha.example", "a\ud800lpha.example"), `\ufeff${baseRaw}`,
      baseRaw.replace('"revision":7', '"revision":7,"revi\\u0073ion":7'), fake]) {
      expect(() => createFleetRegistryMetadataClaim(text as string, command())).toThrow();
    }
    expect(calls).toBe(0);
  });

  it("refuses raw unpaired surrogates that F1 would otherwise lossily admit in a release URL", () => {
    const raw = JSON.stringify(richBase()).replace("runtime.tar.gz", "run\ud800time.tar.gz");
    expect(() => parseFleetRegistryV2(raw)).not.toThrow();
    expect(() => createFleetRegistryMetadataClaim(raw, command())).toThrow(/Invalid fleet registry claim input/);
    const paired = JSON.stringify(richBase()).replace("runtime.tar.gz", "猫😀.tar.gz");
    const result = createFleetRegistryMetadataClaim(paired, command());
    expect(result.base.sha256).toBe(createHash("sha256").update(paired, "utf8").digest("hex"));
    expect(result.registry.workspaces.alpha!.currentRelease!.url).toContain("猫😀.tar.gz");
  });

  it("counts original raw base whitespace at the exact 8 MiB boundary", () => {
    const padded = baseRaw + " ".repeat(8 * 1024 * 1024 - Buffer.byteLength(baseRaw));
    expect(createFleetRegistryMetadataClaim(padded, command()).claim.sha256).toBe(claimDigest);
    expect(() => createFleetRegistryMetadataClaim(padded + " ", command())).toThrow();
  });

  it("rejects generated claim bytes that exceed F1 even when compact base fits exactly", () => {
    const source = parseFleetRegistryV2(baseRaw);
    source.workspaces = Object.create(null) as Record<string, FleetRegistryWorkspace>;
    for (let index = 0; index < 4000; index++) {
      const id = index === 0 ? targetId : `${index.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`;
      source.workspaces[`t${index}`] = workspace(`t${index}`, id, 51000 + index, 10000 + index * 2);
    }
    const rows = Object.values(source.workspaces);
    const room = 8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(source));
    const each = Math.floor(room / rows.length), remainder = room % rows.length;
    rows.forEach((row, index) => { row.currentRelease!.url += "x".repeat(each + (index < remainder ? 1 : 0)); });
    const text = JSON.stringify(source);
    expect(Buffer.byteLength(text)).toBe(8 * 1024 * 1024);
    expect(() => parseFleetRegistryV2(text)).not.toThrow();
    expect(() => createFleetRegistryMetadataClaim(text, command())).toThrow();
  });
});
