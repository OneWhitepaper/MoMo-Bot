import { describe, expect, it } from "vitest";
import {
  assertSameReservation,
  FleetRegistryImportBlockedError,
  inspectFleetRegistryImport,
  migrateFleetRegistry,
  parseFleetRegistryV2,
  type FleetRegistryImportInput,
  type FleetRegistryRelease,
  type FleetRegistryV2,
  type FleetReservation,
} from "./fleet-registry.ts";

const alphaId = "11111111-1111-4111-8111-111111111111";
const betaId = "22222222-2222-4222-8222-222222222222";
const hostId = "33333333-3333-4333-8333-333333333333";
const generation = "44444444-4444-4444-8444-444444444444";
const jobId = "55555555-5555-4555-8555-555555555555";
const at = "2026-11-22T01:02:03.004Z";
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const reservation = (slug = "alpha", workspaceId = alphaId, uid = 50001, port = 8810): FleetReservation => ({
  workspaceId, slug, unixUser: `omb-${slug}`, uid, gid: uid,
  home: `/var/lib/openmausbot/${slug}`, dataDir: `/var/lib/openmausbot/${slug}/.openmausbot`, port, webhookPort: port + 1,
});
const release = (): FleetRegistryRelease => ({
  version: "1.2.3-rc.1+build.7", sourceCommit: "a".repeat(40), buildId: "momo_linux-123",
  architecture: "arm64", url: "https://releases.example.test/momo/1.2.3/runtime.tar.gz",
  sha256: "b".repeat(64), bytes: 123456, dataSchema: 2, readableSchemas: [1, 2],
});
const v2 = (): FleetRegistryV2 => ({
  version: 2, revision: 1, hostId, generation, recoveryRequiredJobId: null,
  domain: "example.test", nextPort: 8830, nextUid: 50003, operator: "momo_operator",
  workspaces: { alpha: {
    slug: "alpha", host: "alpha.example.test", port: 8810, webhookPort: 8811, status: "retained", createdAt: at,
    reservation: reservation(), currentRelease: null, previousRelease: null, activeJobId: null,
  } }, tombstones: [],
});
const input = (): FleetRegistryImportInput => ({
  raw: JSON.stringify({ version: 1, domain: "example.test", nextPort: 8820, operator: "momo_operator", workspaces: {
    alpha: { slug: "alpha", host: "alpha.example.test", port: 8810, webhookPort: 8811, status: "retained", createdAt: at },
  } }), hostId, generation, nextUid: 50002, workspaceIds: { alpha: alphaId },
  accounts: [{ name: "omb-alpha", uid: 50001, gid: 50001, home: "/var/lib/openmausbot/alpha" }],
});
function changeLegacy(source: FleetRegistryImportInput, change: (value: Record<string, unknown>) => void): FleetRegistryImportInput {
  const raw = JSON.parse(source.raw) as Record<string, unknown>;
  change(raw);
  return { ...source, raw: JSON.stringify(raw) };
}
function parsed(value: unknown): FleetRegistryV2 { return parseFleetRegistryV2(JSON.stringify(value)); }

describe("fleet registry identity", () => {
  it("preserves a retained numeric identity and rejects every changed reservation field", () => {
    const original = reservation();
    expect(() => assertSameReservation(original, clone(original))).not.toThrow();
    const changes: Array<Partial<FleetReservation>> = [
      { workspaceId: betaId }, { slug: "beta" }, { unixUser: "omb-beta" }, { uid: 50002 }, { gid: 50002 },
      { home: "/var/lib/openmausbot/beta" }, { dataDir: "/var/lib/openmausbot/beta/.openmausbot" },
      { port: 8820 }, { webhookPort: 8821 },
    ];
    for (const change of changes) expect(() => assertSameReservation(original, { ...original, ...change })).toThrow();
    expect(original).toEqual(reservation());
  });

  it("parses complete v2 data into independent owned values", () => {
    const original = v2();
    original.workspaces.alpha!.currentRelease = release();
    original.workspaces.alpha!.previousRelease = release();
    original.workspaces.alpha!.activeJobId = jobId;
    original.recoveryRequiredJobId = betaId;
    const first = parsed(original);
    const second = parsed(original);
    expect(first).toEqual(original);
    first.workspaces.alpha!.reservation.uid = 9;
    first.workspaces.alpha!.currentRelease!.readableSchemas.push(3);
    expect(second).toEqual(original);
  });

  it("retains all lifecycle/checkpoint values without manufacturing a release", () => {
    const source = input();
    const raw = JSON.parse(source.raw);
    const statuses = ["running", "suspended", "provisioning", "error", "retained"] as const;
    raw.workspaces = {};
    source.accounts = [];
    source.workspaceIds = {};
    statuses.forEach((status, n) => {
      const slug = `tenant${n}`;
      const id = `${n + 1}1111111-1111-4111-8111-111111111111`;
      raw.workspaces[slug] = { slug, host: `${slug}.example.test`, port: 8810 + n * 10, webhookPort: 8811 + n * 10, status, createdAt: at,
        ...(n % 2 === 0 ? { accountCreated: n === 0 } : {}) };
      source.accounts.push({ name: `omb-${slug}`, uid: 51001 + n, gid: 51001 + n, home: `/var/lib/openmausbot/${slug}` });
      source.workspaceIds[slug] = id;
    });
    source.raw = JSON.stringify(raw);
    const before = clone(source);
    const result = inspectFleetRegistryImport(source);
    expect(result.status).toBe("ready");
    expect(result.report.map((row) => [row.slug, row.status, row.accountCreated, row.issues])).toEqual([
      ["tenant0", "running", true, []], ["tenant1", "suspended", null, []], ["tenant2", "provisioning", false, []],
      ["tenant3", "error", null, []], ["tenant4", "retained", false, []],
    ]);
    expect(result.registry?.revision).toBe(1);
    expect(result.registry?.nextPort).toBe(8820);
    expect(result.registry?.nextUid).toBe(50002);
    expect(result.registry?.hostId).toBe(hostId);
    expect(result.registry?.generation).toBe(generation);
    for (const [slug, old] of Object.entries(raw.workspaces)) {
      expect(result.registry?.workspaces[slug]).toEqual({ ...old as object,
        reservation: reservation(slug, source.workspaceIds[slug], source.accounts.find((a) => a.name === `omb-${slug}`)!.uid,
          (old as { port: number }).port), currentRelease: null, previousRelease: null, activeJobId: null });
    }
    expect(source).toEqual(before);
    expect(migrateFleetRegistry(source)).toEqual(result.registry);
  });

  it("reports every blocked legacy entry in slug order without a usable partial registry", () => {
    const source = input();
    source.raw = JSON.stringify({ version: 1, domain: "example.test", nextPort: 8830, workspaces: {
      beta: { slug: "beta", host: "beta.example.test", port: 8820, webhookPort: 8821, status: "provisioning", createdAt: at, accountCreated: false },
      alpha: { slug: "alpha", host: "alpha.example.test", port: 8810, webhookPort: 8811, status: "retained", createdAt: at },
    } });
    source.accounts[0]!.home = "/srv/unrelated";
    source.accounts.push({ name: "someone", uid: 99, gid: 50001, home: "/srv/someone" });
    const result = inspectFleetRegistryImport(source);
    expect(result.status).toBe("blocked");
    expect(result.registry).toBeNull();
    expect(result.report).toEqual([
      { slug: "alpha", workspaceId: alphaId, unixUser: "omb-alpha", home: "/var/lib/openmausbot/alpha", dataDir: "/var/lib/openmausbot/alpha/.openmausbot",
        port: 8810, webhookPort: 8811, status: "retained", createdAt: at, accountCreated: null,
        account: { uid: 50001, gid: 50001, home: "/srv/unrelated" }, issues: ["account_home_mismatch", "numeric_identity_conflict"] },
      { slug: "beta", workspaceId: null, unixUser: "omb-beta", home: "/var/lib/openmausbot/beta", dataDir: "/var/lib/openmausbot/beta/.openmausbot",
        port: 8820, webhookPort: 8821, status: "provisioning", createdAt: at, accountCreated: false,
        account: null, issues: ["workspace_unmapped", "account_missing"] },
    ]);
    let error: unknown;
    try { migrateFleetRegistry(source); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(FleetRegistryImportBlockedError);
    expect((error as FleetRegistryImportBlockedError).report).toEqual(result.report);
    (error as FleetRegistryImportBlockedError).report[0]!.issues.length = 0;
    (error as FleetRegistryImportBlockedError).report[0]!.account!.uid = 7;
    expect(inspectFleetRegistryImport(source)).toEqual(result);
    expect(String(error)).not.toContain("/srv/unrelated");
  });

  it.each(["running", "suspended", "provisioning", "error", "retained"])("never invents a missing %s account", (status) => {
    const source = changeLegacy(input(), (raw) => { (raw.workspaces as Record<string, Record<string, unknown>>).alpha!.status = status; });
    source.accounts = [];
    const result = inspectFleetRegistryImport(source);
    expect(result.registry).toBeNull();
    expect(result.report[0]!.issues).toEqual(["account_missing"]);
  });

  it.each([false, undefined])("reconciles an existing account despite checkpoint %s", (checkpoint) => {
    const source = changeLegacy(input(), (raw) => {
      const row = (raw.workspaces as Record<string, Record<string, unknown>>).alpha!;
      row.status = "provisioning";
      if (checkpoint !== undefined) row.accountCreated = checkpoint;
    });
    const result = inspectFleetRegistryImport(source);
    expect(result.status).toBe("ready");
    expect(result.registry?.workspaces.alpha!.reservation.uid).toBe(50001);
    expect(result.report[0]!.accountCreated).toBe(checkpoint ?? null);
    expect(Object.hasOwn(result.registry!.workspaces.alpha!, "accountCreated")).toBe(checkpoint !== undefined);
  });

  it("separates active resource uniqueness from historical tombstone reuse", () => {
    const data = v2();
    data.tombstones = [
      { reservation: reservation("alpha", betaId), purgedAt: at, jobId },
      { reservation: reservation("alpha", generation), purgedAt: at, jobId },
    ];
    expect(parsed(data)).toEqual(data);
    data.tombstones[0]!.reservation.workspaceId = alphaId;
    expect(() => parsed(data)).toThrow();
    data.tombstones[0]!.reservation.workspaceId = generation;
    expect(() => parsed(data)).toThrow();
  });

  it("allows shared active job references and a different historical recovery job", () => {
    const data = v2();
    data.workspaces.beta = { ...data.workspaces.alpha!, slug: "beta", host: "beta.example.test", port: 8820, webhookPort: 8821,
      reservation: reservation("beta", betaId, 50002, 8820), activeJobId: jobId };
    data.workspaces.alpha!.activeJobId = jobId;
    data.recoveryRequiredJobId = generation;
    expect(parsed(data)).toEqual(data);
    for (const change of [{ uid: 50001 }, { gid: 50001 }, { port: 8811 }, { webhookPort: 8810 }, { workspaceId: alphaId }]) {
      const bad = clone(data);
      Object.assign(bad.workspaces.beta!.reservation, change);
      if ("port" in change) bad.workspaces.beta!.port = change.port!;
      if ("webhookPort" in change) bad.workspaces.beta!.webhookPort = change.webhookPort!;
      expect(() => parsed(bad)).toThrow();
    }
  });

  it("accepts exhausted cursors and rejects overflow without allocating", () => {
    const data = v2();
    data.nextUid = 4294967295;
    data.nextPort = 65536;
    expect(parsed(data)).toEqual(data);
    const source = input();
    source.nextUid = 4294967295;
    expect(migrateFleetRegistry(source).nextUid).toBe(4294967295);
    for (const [field, values] of Object.entries({ nextUid: [0, -1, 1.5, 4294967296], nextPort: [1023, 65537, 2.5], revision: [0, -1, Number.MAX_SAFE_INTEGER + 1] })) {
      for (const value of values) expect(() => parsed({ ...data, [field]: value })).toThrow();
    }
  });

  it("accepts representable numeric ID endpoints and exact timestamp endpoints", () => {
    for (const uid of [1, 4294967294]) {
      const data = v2();
      data.workspaces.alpha!.reservation.uid = uid;
      data.workspaces.alpha!.reservation.gid = uid;
      expect(parsed(data).workspaces.alpha!.reservation.uid).toBe(uid);
    }
    for (const date of ["1970-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z", "2024-02-29T00:00:00.000Z"]) {
      const data = v2(); data.workspaces.alpha!.createdAt = date;
      expect(parsed(data).workspaces.alpha!.createdAt).toBe(date);
    }
    for (const date of ["2026-02-29T00:00:00.000Z", "2026-11-22T01:02:03Z", "2026-11-22T01:02:03.004+00:00", "1969-12-31T23:59:59.999Z", "2026-11-22T24:00:00.000Z", ""]) {
      const data = v2(); data.workspaces.alpha!.createdAt = date;
      expect(() => parsed(data)).toThrow();
      expect(() => inspectFleetRegistryImport(changeLegacy(input(), (raw) => {
        (raw.workspaces as Record<string, Record<string, unknown>>).alpha!.createdAt = date;
      }))).toThrow();
    }
  });

  it("rejects malformed v2 shape, identity, paths and retained resource edits", () => {
    const mutations: Array<(data: FleetRegistryV2) => void> = [
      (d) => { Object.assign(d, { version: 3 }); }, (d) => { Object.assign(d, { unknown: true }); }, (d) => { Object.assign(d, { workspaces: [] }); }, (d) => { Object.assign(d, { tombstones: {} }); },
      (d) => { d.domain = "bad/domain"; }, (d) => { d.operator = "root;id"; }, (d) => { d.hostId = hostId.toUpperCase().replace("33333333", "AAAAAAAA"); },
      (d) => { d.generation = "00000000-0000-0000-0000-000000000000"; }, (d) => { d.recoveryRequiredJobId = "job"; },
      (d) => { d.workspaces.alpha.slug = "beta"; }, (d) => { d.workspaces.alpha.host = "other.example.test"; },
      (d) => { Object.assign(d.workspaces.alpha!, { status: "deleted" }); }, (d) => { Object.assign(d.workspaces.alpha!, { accountCreated: 1 }); },
      (d) => { d.workspaces.alpha.reservation.workspaceId = "11111111-1111-0111-8111-111111111111"; },
      (d) => { d.workspaces.alpha.reservation.uid = 0; }, (d) => { d.workspaces.alpha.reservation.gid = 4294967295; },
      (d) => { d.workspaces.alpha.reservation.unixUser = "omb-beta"; },
      (d) => { d.workspaces.alpha.reservation.home = "/var/lib/openmausbot/./alpha"; },
      (d) => { d.workspaces.alpha.reservation.dataDir = "/var/lib/openmausbot/alpha/../beta"; },
      (d) => { d.workspaces.alpha.reservation.webhookPort = 8810; }, (d) => { d.workspaces.alpha.port = 8820; },
      (d) => { Object.assign(d.workspaces.alpha!.reservation, { extra: 1 }); }, (d) => { d.workspaces.alpha.activeJobId = "bad"; },
    ];
    for (const mutate of mutations) { const data = v2(); mutate(data); expect(() => parsed(data)).toThrow(); }
    for (const raw of ["null", "[]", "{}", "true", '"x"']) expect(() => parseFleetRegistryV2(raw)).toThrow();
  });

  it("validates strict release identity rather than treating a URL as artifact proof", () => {
    const invalid: Array<Partial<FleetRegistryRelease> | Record<string, unknown>> = [
      { version: "v1.2.3" }, { version: "1.02.3" }, { version: "1.2.3-01" }, { version: "1.2.3/evil" },
      { version: "1.2.3+" }, { version: "1." + "2".repeat(127) + ".3" }, { sourceCommit: "A".repeat(40) },
      { sourceCommit: "a".repeat(39) }, { buildId: "../build" }, { architecture: "amd64" },
      { sha256: "B".repeat(64) }, { bytes: 0 }, { bytes: Number.MAX_SAFE_INTEGER + 1 }, { dataSchema: 0 },
      { readableSchemas: [] }, { readableSchemas: [1] }, { readableSchemas: [2, 2] }, { readableSchemas: Array.from({ length: 65 }, (_, i) => i + 1) },
      { url: "http://releases.example.test/1.tar" }, { url: "https://user@releases.example.test/1.tar" },
      { url: "https://releases.example.test/latest/1.tar" }, { url: "https://releases.example.test/%6catest/1.tar" },
      { url: "https://releases.example.test/1.tar?" }, { url: "https://releases.example.test/1.tar#" },
      { url: "https://releases.example.test/1.tar?q=1" }, { url: "https://releases.example.test/1.tar#part" },
      { url: "https://releases.example.test/" + "a".repeat(2048) }, { extra: "ignored" },
    ];
    for (const fields of invalid) {
      const data = v2(); data.workspaces.alpha!.currentRelease = { ...release(), ...fields } as FleetRegistryRelease;
      expect(() => parsed(data)).toThrow();
    }
    const data = v2(); data.workspaces.alpha!.currentRelease = release();
    expect(parsed(data).workspaces.alpha!.currentRelease).toEqual(release());
  });

  it("rejects malformed mappings and account records before constructing a report", () => {
    const changes: Array<(source: FleetRegistryImportInput) => void> = [
      (s) => { Object.assign(s, { unknown: 1 }); }, (s) => { s.workspaceIds.beta = betaId; }, (s) => { s.workspaceIds.alpha = "BAD"; },
      (s) => { s.accounts.push(clone(s.accounts[0])); },
      (s) => { s.accounts.push({ name: "another", uid: 50001, gid: 7, home: "/srv/another" }); },
      (s) => { s.accounts[0].uid = 0; }, (s) => { s.accounts[0].name = "bad name"; },
      (s) => { s.accounts[0].home = "relative"; }, (s) => { Object.assign(s.accounts[0]!, { extra: true }); },
      (s) => { s.nextUid = 0; }, (s) => { Reflect.deleteProperty(s, "nextUid"); }, (s) => { Object.assign(s, { accounts: {} }); },
    ];
    for (const change of changes) { const source = input(); change(source); expect(() => inspectFleetRegistryImport(source)).toThrow(); }
    const twice = input();
    twice.raw = JSON.stringify({ ...JSON.parse(twice.raw), workspaces: {
      ...JSON.parse(twice.raw).workspaces,
      beta: { slug: "beta", host: "beta.example.test", port: 8820, webhookPort: 8821, status: "error", createdAt: at },
    } });
    twice.workspaceIds.beta = alphaId;
    expect(() => inspectFleetRegistryImport(twice)).toThrow();
  });

  it("keeps prototype-sensitive valid slugs as ordinary owned map entries", () => {
    const source = input();
    source.raw = JSON.stringify({ version: 1, domain: "example.test", nextPort: 8820, workspaces: {
      constructor: { slug: "constructor", host: "constructor.example.test", port: 8810, webhookPort: 8811, status: "running", createdAt: at },
    } });
    source.workspaceIds = { constructor: alphaId };
    source.accounts = [{ name: "omb-constructor", uid: 50001, gid: 50001, home: "/var/lib/openmausbot/constructor" }];
    const result = migrateFleetRegistry(source);
    expect(Object.hasOwn(result.workspaces, "constructor")).toBe(true);
    const ownedKey = String("constructor");
    expect(result.workspaces[ownedKey]!.reservation.workspaceId).toBe(alphaId);
    expect(parsed(result)).toEqual(result);
    const getterInput = input();
    Object.defineProperty(getterInput.workspaceIds, "alpha", { get() { throw new Error("getter ran"); }, enumerable: true });
    expect(() => inspectFleetRegistryImport(getterInput)).toThrow("Invalid fleet registry input");
  });

  it("rejects duplicate decoded raw JSON keys at every identity boundary", () => {
    const raw = JSON.stringify(v2());
    const duplicates = [
      raw.replace('"version":2', '"version":1,"version":2'),
      raw.replace(`"uid":50001`, '"uid":50002,"uid":50001'),
      raw.replace('"slug":"alpha"', '"sl\\u0075g":"beta","slug":"alpha"'),
      raw.replace('"alpha":{', '"alpha":{},"alpha":{'),
      raw.replace('"alpha":{', '"al\\u0070ha":{},"alpha":{'),
    ];
    for (const value of duplicates) expect(() => parseFleetRegistryV2(value)).toThrow("Invalid fleet registry input");
    const source = input();
    source.raw = source.raw.replace('"alpha":{', '"al\\u0070ha":{},"alpha":{');
    expect(() => inspectFleetRegistryImport(source)).toThrow("Invalid fleet registry input");
    expect(parseFleetRegistryV2(` \n ${raw} \t `)).toEqual(v2());
  });

  it("supports empty registries without initializing any external state", () => {
    const data = v2(); data.workspaces = {};
    expect(parsed(data)).toEqual(data);
    const source = input();
    source.raw = JSON.stringify({ version: 1, domain: "example.test", nextPort: 65536, workspaces: {} });
    source.workspaceIds = {}; source.accounts = []; source.nextUid = 4294967295;
    expect(inspectFleetRegistryImport(source)).toEqual({ status: "ready", report: [], registry: {
      version: 2, revision: 1, hostId, generation, recoveryRequiredJobId: null, domain: "example.test", nextPort: 65536,
      nextUid: 4294967295, workspaces: {}, tombstones: [],
    } });
  });

  it("allows occupied cursors and every valid UUID version without granting readiness", () => {
    for (const version of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const data = v2();
      data.hostId = `33333333-3333-${version}333-8333-333333333333`;
      data.nextUid = 50001; data.nextPort = 8810;
      expect(parsed(data)).toEqual(data);
    }
    for (const port of [1024, 65535]) {
      const data = v2(); data.workspaces.alpha!.port = port; data.workspaces.alpha!.reservation.port = port;
      expect(parsed(data).workspaces.alpha!.port).toBe(port);
    }
  });

  it("keeps caller, ready report, registry and blocked error copies independent", () => {
    const source = input();
    const result = inspectFleetRegistryImport(source);
    expect(result.status).toBe("ready");
    source.accounts[0]!.uid = 99;
    result.report[0]!.account!.uid = 12;
    result.report[0]!.issues.push("account_missing");
    expect(result.registry!.workspaces.alpha!.reservation.uid).toBe(50001);
    const error = new FleetRegistryImportBlockedError(result.report);
    result.report[0]!.account!.uid = 1;
    result.report[0]!.issues.length = 0;
    expect(error.report[0]!.account!.uid).toBe(12);
    expect(error.report[0]!.issues).toEqual(["account_missing"]);
  });

  it("blocks every candidate sharing a primary group and rejects duplicate account UIDs", () => {
    const source = input();
    const raw = JSON.parse(source.raw);
    raw.workspaces.beta = { slug: "beta", host: "beta.example.test", port: 8820, webhookPort: 8821, status: "error", createdAt: at };
    source.raw = JSON.stringify(raw); source.workspaceIds.beta = betaId;
    source.accounts.push({ name: "omb-beta", uid: 50002, gid: 50001, home: "/var/lib/openmausbot/beta" });
    const result = inspectFleetRegistryImport(source);
    expect(result.status).toBe("blocked");
    expect(result.report.map((row) => row.issues)).toEqual([["numeric_identity_conflict"], ["numeric_identity_conflict"]]);
    source.accounts[1]!.uid = 50001;
    expect(() => inspectFleetRegistryImport(source)).toThrow("Invalid fleet registry input");
  });

  it("rejects invalid legacy history, endpoints and non-data input shapes", () => {
    for (const change of [
      (raw: Record<string, unknown>) => { raw.extra = true; },
      (raw: Record<string, unknown>) => { raw.nextPort = 65537; },
      (raw: Record<string, unknown>) => { raw.workspaces = []; },
      (raw: Record<string, unknown>) => { Object.assign((raw.workspaces as Record<string, object>).alpha!, { port: 1023 }); },
      (raw: Record<string, unknown>) => { Object.assign((raw.workspaces as Record<string, object>).alpha!, { accountCreated: "yes" }); },
      (raw: Record<string, unknown>) => { Object.assign((raw.workspaces as Record<string, object>).alpha!, { host: "wrong.example.test" }); },
    ]) expect(() => inspectFleetRegistryImport(changeLegacy(input(), change))).toThrow();
    const inherited = input(); inherited.workspaceIds = Object.create({ alpha: alphaId });
    expect(() => inspectFleetRegistryImport(inherited)).toThrow();
    const symbolic = input(); Object.defineProperty(symbolic, Symbol("unknown"), { value: 1, enumerable: true });
    expect(() => inspectFleetRegistryImport(symbolic)).toThrow();
    const sparse = input(); sparse.accounts = []; sparse.accounts.length = 1;
    expect(() => inspectFleetRegistryImport(sparse)).toThrow();
  });

  it.each(["map", "iterator"])("rejects caller-controlled array %s before unchecked accounts can enter a ready registry", (method) => {
    const source = input();
    type Account = FleetRegistryImportInput["accounts"][number];
    const invalidAccount: Account = { name: "omb-alpha", uid: 0, gid: 0, home: "/var/lib/openmausbot/alpha" };
    let methodCalls = 0;
    class NonDataAccounts extends Array<Account> {
      override map<U>(): U[] {
        methodCalls++;
        return [invalidAccount] as unknown as U[];
      }
    }
    class NonDataIterator extends Array<Account> {
      override [Symbol.iterator](): ArrayIterator<Account> {
        methodCalls++;
        return [invalidAccount][Symbol.iterator]();
      }
    }
    const supplied = method === "map" ? new NonDataAccounts() : new NonDataIterator();
    supplied.push(source.accounts[0]!);
    source.accounts = supplied;
    expect(() => inspectFleetRegistryImport(source)).toThrow("Invalid fleet registry input");
    expect(methodCalls).toBe(0);
    const ordinary = input();
    const result = inspectFleetRegistryImport(ordinary);
    expect(result.status).toBe("ready");
    expect(result.registry!.workspaces.alpha!.reservation.uid).toBe(50001);
    expect(result.registry!.workspaces.alpha!.reservation.gid).toBe(50001);
    expect(parsed(result.registry)).toEqual(result.registry);
    expect(ordinary.accounts[0]!.uid).toBe(50001);
  });

  it("bounds raw bytes, nesting, collections and malformed JSON with stable errors", () => {
    for (const raw of ['{"a":[}', '{"a":"\\uZZZZ"}', '{"a":01}', JSON.stringify(v2()).slice(0, -1), "[".repeat(10000) + "0" + "]".repeat(10000), '"' + "猫".repeat(3 * 1024 * 1024) + '"']) {
      expect(() => parseFleetRegistryV2(raw)).toThrow("Invalid fleet registry input");
    }
    const data = v2();
    data.tombstones = Array.from({ length: 10001 }, () => ({ reservation: reservation(), purgedAt: at, jobId }));
    expect(() => parsed(data)).toThrow();
    const source = input();
    source.accounts = Array.from({ length: 10001 }, (_, n) => ({ name: `user${n}`, uid: n + 1, gid: n + 1, home: `/srv/user${n}` }));
    expect(() => inspectFleetRegistryImport(source)).toThrow();
    const many = input();
    many.workspaceIds = Object.fromEntries(Array.from({ length: 10001 }, (_, n) => [`tenant${n}`, alphaId]));
    expect(() => inspectFleetRegistryImport(many)).toThrow();
    many.raw = JSON.stringify({ version: 1, domain: "example.test", nextPort: 8820, workspaces:
      Object.fromEntries(Array.from({ length: 10001 }, (_, n) => [`tenant${n}`, {}])) });
    expect(() => inspectFleetRegistryImport(many)).toThrow();
  });
});
