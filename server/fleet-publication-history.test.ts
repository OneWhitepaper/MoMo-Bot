import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "vitest";
import { analyzeFleetPublicationHistory as analyze, type FleetPublicationHistoryInput } from "./fleet-publication-history.ts";
import { createFleetJournalRecord, transitionFleetJournal } from "./fleet-journal-record.ts";
import type { FleetPublicationEnvelope as Envelope } from "./fleet-publication.ts";
import type { FleetRegistryV2 } from "./fleet-registry.ts";

const uuid = (i: number) => `00000000-1111-4111-8111-${String(i).padStart(12, "0")}`;
const [hostId, generation, alpha, beta, A, R, K] = [1, 2, 3, 4, 5, 6, 7].map(uuid) as [string, string, string, string, string, string, string];
const encode = (raw: string) => Buffer.from(raw, "utf8");
const bytes = (obj: unknown) => encode(JSON.stringify(obj));
const hash = (raw: Uint8Array) => createHash("sha256").update(raw).digest("hex");
const vertex = (image: FleetRegistryV2) => ({ revision: image.revision, sha256: hash(bytes(image)) });
function row(slug: string, workspaceId: string, n: number) {
  const home = `/var/lib/openmausbot/${slug}`, port = 8800 + n * 2;
  return { slug, host: `${slug}.example.test`, port, webhookPort: port + 1, status: "running" as const,
    createdAt: "2026-11-22T00:00:00.000Z", reservation: { workspaceId, slug, unixUser: `omb-${slug}`, uid: 50000 + n, gid: 50000 + n,
      home, dataDir: `${home}/.openmausbot`, port, webhookPort: port + 1 }, currentRelease: null, previousRelease: null, activeJobId: null };
}
function image(revision: number, owner: string | null = null): FleetRegistryV2 {
  return { version: 2, hostId, generation, revision, domain: "example.test", nextPort: 8890, nextUid: 50900, recoveryRequiredJobId: owner,
    workspaces: { alpha: { ...row("alpha", alpha, 1), activeJobId: owner }, beta: row("beta", beta, 2) },
    tombstones: [{ reservation: row("expired", uuid(8), 3).reservation, jobId: uuid(9), purgedAt: "2026-11-22T00:00:00.000Z" }] };
}
const genesis = image(1);
type JobFile = FleetPublicationHistoryInput["jobs"][number];
type Phase = Envelope["publication"]["phase"];
interface Options {
  id?: string; base?: FleetRegistryV2; claim?: FleetRegistryV2; final?: FleetRegistryV2; phase?: Phase;
  outcome?: "succeeded" | "blocked"; source?: JobFile; action?: string; targets?: string[]; recovering?: boolean;
}
function envelope(o: Options = {}): Envelope {
  const { id = A, base = genesis, claim = image(base.revision + 1, id), phase = "prepared", outcome = "succeeded", source, targets = [alpha] } = o;
  const action = o.action ?? (source ? "recover" : "suspend");
  const common = { version: 1, operationId: id, expectedRevision: action === "init" ? 0 : base.revision, action, hostId, generation };
  const maintenance = ["users", "providers", "init", "migrate-registry"].includes(action);
  const command = maintenance ? { ...common, kind: "maintenance", localInputFile: `/run/openmausbot/inputs/${id}.json`, localInputSha256: "a".repeat(64),
    ...(["users", "providers"].includes(action) && { workspaceId: targets[0] }) } : { ...common, kind: "remote", workspaceIds: targets,
    ...(action === "provision" && { workspaceSlug: "newalpha", createdAt: "2026-11-23T01:02:03.004Z" }),
    ...(source && { sourceOperationId: source.operationId }), ...(["resume", "provision"].includes(action) && { seedRef: "seed", seedSha256: "a".repeat(64) }),
    ...(["provision", "upgrade"].includes(action) && { release: { version: "1.0.0", sourceCommit: "a".repeat(40), buildId: "synthetic", architecture: "x64",
      url: "https://example.test/v1", sha256: "b".repeat(64), bytes: 1, dataSchema: 1, readableSchemas: [1] } }) };
  let record = createFleetJournalRecord(command);
  if (phase !== "prepared") record = transitionFleetJournal(record, "running", null);
  const terminal = phase === "committed" || phase === "finalizing";
  if (terminal) record = transitionFleetJournal(record, outcome === "succeeded" ? "succeeded" : "failed", outcome === "succeeded" ? null : "execution_failed");
  else if (o.recovering) record = transitionFleetJournal(record, "recovering", "operator_required");
  return { storageVersion: 1, record, publication: { phase, base: { ...vertex(base), revision: common.expectedRevision },
    claim: { ...vertex(claim), revision: common.expectedRevision + 1 }, final: terminal ? vertex(o.final ?? image(base.revision + 2, outcome === "blocked" ? id : null)) : null,
    outcome: terminal ? outcome : null, source: source ? { operationId: source.operationId, storageSha256: hash(source.bytes) } : null } };
}
const file = (e: Envelope): JobFile => ({ operationId: e.record.command.operationId, bytes: bytes(e) });
const job = (o?: Options) => file(envelope(o));
const inspect = (current: FleetRegistryV2, jobs: JobFile[], origin = genesis) => analyze({ current: bytes(current), genesis: bytes(origin), jobs });
const reason = (current: FleetRegistryV2, jobs: JobFile[], origin = genesis) => inspect(current, jobs, origin).reason;
const take = (current: FleetRegistryV2, jobs: JobFile[], origin = genesis) => {
  const answer = inspect(current, jobs, origin);
  assert.ok("leaf" in answer, answer.reason);
  return answer;
};
const matrix: [Phase, "succeeded" | "blocked", boolean, string[]][] = [
  ["prepared", "succeeded", false, ["base", "claim"]], ["claimed", "succeeded", false, ["claim"]], ["claimed", "succeeded", true, ["claim"]],
  ["finalizing", "succeeded", false, ["claim", "final"]], ["finalizing", "blocked", false, ["claim", "final"]],
  ["committed", "succeeded", false, ["final"]], ["committed", "blocked", false, ["final"]],
];
for (const [phase, outcome, recovering, allowed] of matrix) {
  for (const pos of ["base", "claim", "final"]) {
    it(`${phase}/${outcome}${recovering ? "/recovering" : ""} at ${pos}: observed matrix and source choice`, () => {
      const source = job({ phase, outcome, recovering });
      const owner = pos === "claim" || pos === "final" && outcome === "blocked" ? A : null;
      const current = image(pos === "base" ? 1 : pos === "claim" ? 2 : 3, owner);
      const success = phase === "committed" && outcome === "succeeded";
      assert.equal(reason(current, [source]), allowed.includes(pos) ? success ? "successful_leaf" : "pending_leaf" : "leaf_vertex");
      const child = job({ id: R, source, base: current });
      const answer = inspect(current, [child, source]);
      if (allowed.includes(pos) && !success) {
        assert.ok("leaf" in answer); assert.equal(answer.observed.pointerOwner, owner); assert.equal(answer.observed.position, "base");
        assert.equal(answer.episodes[0]!.cuts[0]!.through, pos); assert.deepEqual(answer.frozenSourceIds, [A]);
        assert.deepEqual(answer.episodes[0]!.coveredSourceIds, []);
      } else assert.equal(answer.reason, "source_vertex");
    });
  }
}
for (const action of ["suspend", "retain", "users", "providers"]) it(`admits an ordinary ${action} base at either supported lifecycle`, () => {
  for (const status of ["running", "suspended"] as const) {
    const base = image(1); base.workspaces.alpha!.status = status;
    assert.equal(reason(base, [job({ action, base })], base), "pending_leaf");
  }
});
for (const action of ["purge", "resume", "upgrade", "init", "migrate-registry"]) it(`blocks ${action} even as a recovery ancestor`, () => {
  const source = job({ action }); assert.equal(reason(genesis, [job({ id: R, source }), source]), "unsupported_action");
});
it("refuses provision that attempts to reserve an existing UUID", () => {
  const source = job({ action: "provision" }); assert.equal(reason(genesis, [source]), "missing_target");
});
it("checks complete current profiles even with matching byte commitments", () => {
  for (const [phase, outcome, pos] of [["prepared", "succeeded", "claim"], ["claimed", "succeeded", "claim"], ["finalizing", "blocked", "final"],
    ["finalizing", "succeeded", "final"], ["committed", "succeeded", "final"], ["committed", "blocked", "final"]] as const) {
    const expected = pos === "claim" || outcome === "blocked" ? A : null;
    for (const part of ["root", "target", "other"]) {
      const current = image(pos === "claim" ? 2 : 3, expected);
      if (part === "root") current.recoveryRequiredJobId = R;
      else if (part === "target") current.workspaces.alpha!.activeJobId = R;
      else current.workspaces.beta!.activeJobId = A;
      assert.equal(reason(current, [job({ phase, outcome, [pos]: current })]), "pointer_profile");
    }
  }
});
it("cuts only pending rev3/a or rev3/b, inherits ancestral ownership, and covers only at committed success", () => {
  const at2 = image(2, A), at3a = image(3), at3b = image(3, R);
  const source = job({ phase: "finalizing", final: at3a }), recovery = job({ id: R, source, base: at2, claim: at3b });
  for (const current of [at2, at3b]) {
    const third = job({ id: K, source: recovery, base: current, action: "rollback" });
    const answer = take(current, [third, source, recovery]);
    assert.equal(answer.observed.pointerOwner, current.recoveryRequiredJobId);
    assert.deepEqual(answer.episodes[0]!.cuts.map(c => [c.through, c.discarded]), [["claim", [vertex(at3a)]],
      current === at2 ? ["base", [vertex(at3b)]] : ["claim", []]]);
    assert.deepEqual(answer.episodes[0]!.coveredSourceIds, []);
    for (const phase of ["finalizing", "committed"] as const) {
      const final = image(current.revision + 2), j = job({ id: K, source: recovery, base: current, phase, final });
      const result = take(final, [j, recovery, source]);
      assert.deepEqual(result.episodes[0]!.chain, [A, R, K]); assert.deepEqual(result.frozenSourceIds, [A, R]);
      assert.deepEqual(result.episodes[0]!.coveredSourceIds, phase === "committed" ? [A, R] : []);
      assert.equal(result.classification, phase === "committed" ? "closed" : "unresolved");
    }
  }
  assert.equal(reason(at3a, [source, recovery]), "leaf_vertex");
});
it("retains a blocked target in a recovery base; ordinary checks every retained base", () => {
  const blockedFinal = image(3, A); blockedFinal.workspaces.alpha!.status = "error";
  const source = job({ phase: "committed", outcome: "blocked", final: blockedFinal });
  assert.equal(reason(blockedFinal, [source, job({ source, id: R, base: blockedFinal })]), "pending_leaf");
  const bad = image(1); bad.workspaces.alpha!.status = "retained";
  assert.equal(reason(image(2, A), [job({ base: bad })], bad), "ordinary_lifecycle");
});
it("rejects missing/tombstoned targets and partially mismatched recovery scopes", () => {
  const source = job();
  for (const target of [uuid(8), uuid(999)]) assert.equal(reason(genesis, [job({ targets: [target] })]), "missing_target");
  for (const targets of [[beta], [alpha, beta], [beta, alpha]]) assert.equal(reason(genesis, [source, job({ id: R, source, targets })]), "scope_mismatch");
  const e = envelope({ source, id: R }); if (e.record.command.kind === "remote") e.record.command.workspaceIds = [];
  assert.equal(reason(genesis, [source, file(e)]), "invalid_publication");
  const absent = image(2, A); delete absent.workspaces.alpha;
  assert.equal(reason(absent, [job({ claim: absent })]), "missing_target");
});
it("binds original bytes, input ID, command host/generation, and each exact source ID/hash", () => {
  const plain = job(), padded = { ...plain, bytes: Buffer.concat([encode(" \n"), plain.bytes]) };
  const child = job({ id: R, source: padded });
  assert.equal(reason(genesis, [child, padded]), "pending_leaf"); assert.equal(reason(genesis, [plain, child]), "source_digest");
  assert.equal(reason(genesis, [child]), "unknown_source"); assert.equal(reason(genesis, [plain, plain]), "duplicate_id");
  assert.equal(reason(genesis, [{ ...plain, operationId: R }]), "identity_mismatch");
  for (const key of ["hostId", "generation"] as const) {
    const e = envelope(); e.record = createFleetJournalRecord({ ...e.record.command, [key]: uuid(20) });
    assert.equal(reason(genesis, [file(e)]), "identity_mismatch");
    const current = image(1); current[key] = uuid(20); assert.equal(reason(current, []), "identity_mismatch");
  }
  const altered = envelope({ id: R, source: padded }); altered.publication.source!.operationId = uuid(12);
  assert.equal(reason(genesis, [padded, file(altered)]), "invalid_publication");
  const b = encode(`\n${JSON.stringify(genesis)}\n`), e = envelope(); e.publication.base.sha256 = hash(b);
  assert.equal(analyze({ current: b, genesis: b, jobs: [file(e)] }).reason, "pending_leaf");
  assert.equal(analyze({ current: bytes(genesis), genesis: b, jobs: [file(e)] }).reason, "leaf_vertex");
});
it("uses exact successful episode edges independent of order and refuses siblings, forks, gaps and cycles", () => {
  const final = image(3), root = job({ phase: "committed" }), next = job({ id: R, base: final });
  const answer = take(final, [next, root]); assert.deepEqual(answer.episodes.map(e => e.chain), [[A], [R]]);
  assert.equal(reason(final, [root, next, job({ id: K, base: final })]), "fork");
  assert.equal(reason(final, [root, job({ id: R, base: image(4) })]), "gap");
  const other3 = image(3); other3.nextPort++; assert.equal(reason(final, [root, job({ id: R, base: other3 })]), "gap");
  assert.equal(reason(final, [next, job({ phase: "finalizing" })]), "unresolved_predecessor");
  const unresolved = job(), child = job({ source: unresolved, id: R });
  assert.equal(reason(genesis, [child, job({ source: unresolved, id: K }), unresolved]), "sibling");
  const fakeBack = job({ source: child, id: A }); assert.equal(reason(genesis, [fakeBack, child]), "cycle");
  const different = image(1); different.nextPort++; assert.equal(reason(genesis, [job({ base: different })]), "disconnected_origin");
});
it("requires explicit clean revision-one bytes even without any jobs", () => {
  assert.equal(analyze({ jobs: [] }).reason, "missing_registry"); assert.equal(analyze({ current: bytes(genesis), jobs: [] }).reason, "missing_genesis");
  assert.equal(reason(genesis, []), "genesis_only"); assert.equal(reason(image(2), []), "disconnected_origin");
  assert.equal(reason(image(2), [], image(2)), "invalid_genesis");
  const dirty = image(1); dirty.workspaces.beta!.activeJobId = R; assert.equal(reason(dirty, [], dirty), "invalid_genesis");
});
it("distinguishes a strictly valid legacy current from malformed data with explicit V2 genesis", () => {
  const { slug, host, port, webhookPort, createdAt, status } = row("alpha", alpha, 1);
  const workspace = { slug, host, port, webhookPort, createdAt, status };
  const legacy = { version: 1, domain: "example.test", nextPort: 8830, workspaces: { alpha: workspace } };
  const read = (current: Uint8Array) => analyze({ genesis: bytes(genesis), current, jobs: [] });
  for (const workspaces of [{}, legacy.workspaces]) {
    assert.deepEqual(read(bytes({ ...legacy, workspaces })), { classification: "uninitialized", reason: "legacy_registry" });
  }
  for (const current of [bytes({ ...legacy, version: 2 }), bytes({ ...legacy, nextPort: Number.MAX_SAFE_INTEGER + 1 }),
    bytes({ ...legacy, workspaces: { alpha: { ...workspace, host: "elsewhere.example.test" } } }),
    encode(JSON.stringify(legacy).replace('"version":1', '"version":1,"\\u0076ersion":1')),
    Buffer.concat([Buffer.from([239, 187, 191]), bytes(legacy)]), Buffer.concat([bytes(legacy), Buffer.from([255])])]) {
    assert.deepEqual(read(current), { classification: "blocked", reason: "invalid_registry" });
  }
});
it("refuses bad encodings, raw limits, duplicate escaped keys, deep data and unsafe revisions", () => {
  const raw = bytes(genesis), j = job();
  const malformed = [Buffer.from([255]), Buffer.concat([Buffer.from([239, 187, 191]), raw]), encode('['.repeat(40) + ']'.repeat(40)),
    encode(JSON.stringify(genesis).replace('"version":2', '"version":2,"\\u0076ersion":2'))];
  for (const current of malformed) assert.equal(analyze({ current, genesis: raw, jobs: [] }).reason, "invalid_registry");
  for (const data of [Buffer.from([255]), Buffer.concat([Buffer.from([239, 187, 191]), j.bytes]), encode('['.repeat(40) + ']'.repeat(40)),
    encode(Buffer.from(j.bytes).toString().replace('"storageVersion":1', '"storageVersion":1,"\\u0073torageVersion":1'))]) {
    assert.equal(analyze({ current: raw, genesis: raw, jobs: [{ ...j, bytes: data }] }).reason, "invalid_publication");
  }
  for (const n of [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
    const e = envelope({ base: image(n) }); assert.equal(reason(genesis, [file(e)]), "invalid_publication");
  }
  const unsafe = image(Number.MAX_SAFE_INTEGER + 1); assert.equal(reason(unsafe, []), "invalid_registry");
  assert.equal(analyze({ current: new Uint8Array(8 * 1024 ** 2 + 1), genesis: raw, jobs: [] }).reason, "input_limit");
  const kit = (n: number) => ({ ...j, bytes: new Uint8Array(n) });
  assert.equal(analyze({ current: raw, genesis: raw, jobs: [kit(8 * 1024 ** 2 + 8193)] }).reason, "input_limit");
  const slab = kit(8 * 1024 ** 2);
  assert.equal(analyze({ current: raw, genesis: raw, jobs: [...Array<JobFile>(8).fill(slab), kit(1)] }).reason, "input_limit");
  assert.equal(analyze({ current: raw, genesis: raw, jobs: Array<JobFile>(10001).fill(j) }).reason, "input_limit");
});
it("does not invoke caller traps, descriptors, conversion hooks or typed-array overrides", () => {
  let calls = 0;
  const trap = () => { calls++; throw new Error("private detail"); };
  const input = { current: bytes(genesis), genesis: bytes(genesis), jobs: [job()] };
  const proxy = new Proxy({}, { get: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap, ownKeys: trap });
  const badList = [job()]; Object.defineProperty(badList, "0", { get: trap });
  const detached = new ArrayBuffer(1), view = new Uint8Array(detached); structuredClone(detached, { transfer: [detached] });
  for (const bad of [proxy, { ...input, jobs: proxy }, { ...input, jobs: [proxy] }, { ...input, current: proxy }, { ...input, get jobs() { return trap(); } },
    { ...input, jobs: badList }, { ...input, jobs: [{ operationId: A, get bytes() { return trap(); } }] }, { ...input, jobs: Array(1) },
    { ...input, jobs: [{ operationId: { [Symbol.toPrimitive]: trap }, bytes: input.current }] }, { ...input, current: { toJSON: trap } },
    { ...input, current: view }, { ...input, current: new Uint8Array(new SharedArrayBuffer(32)) },
    { ...input, current: new Uint8Array(Reflect.construct(ArrayBuffer, [1, { maxByteLength: 10 }]) as ArrayBuffer) }, { ...input, scanComplete: true }]) {
    assert.throws(() => analyze(bad as FleetPublicationHistoryInput), /^Error: Invalid fleet history input$/);
  }
  const wrapped = new Uint8Array(input.current);
  for (const key of ["buffer", "byteLength", "byteOffset", "constructor", Symbol.iterator]) Object.defineProperty(wrapped, key, { get: trap });
  const good = analyze({ ...input, current: wrapped }); assert.equal(good.reason, "pending_leaf"); assert.equal(calls, 0);
  assert.ok("leaf" in good); good.leaf.scope.splice(0); good.observed.vertex.revision = -1; wrapped.fill(0);
  assert.deepEqual(take(genesis, input.jobs).leaf.scope, [alpha]); assert.equal(take(genesis, input.jobs).observed.vertex.revision, 1);
});
it("folds ten thousand prepared envelopes iteratively without electing by array order", () => {
  const jobs = [job()];
  for (let i = 1; i < 10000; i++) jobs.push(job({ id: uuid(20000 + i), source: jobs.at(-1)! }));
  const answer = take(genesis, jobs.reverse()); assert.equal(answer.leaf.operationId, uuid(29999));
  assert.equal(answer.episodes.length, 1); assert.equal(answer.episodes[0]!.chain.length, 10000);
  assert.equal(answer.frozenSourceIds.length, 9999); assert.equal(answer.observed.pointerOwner, null);
}, 30000);
