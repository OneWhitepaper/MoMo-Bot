import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { validateBackupComponentWitnesses, validateBackupSet } from "./backup-set.ts";

const emptyPendingSha256 = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";
const paymentPendingSha256 = "53bf9ef439b379eb6bd3594b3275e43d1ad0426c7ad44a6da9fdac9420b75edc";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const assurance = {
  scope: "offline_manifest_only",
  authorities: "caller_supplied_not_authenticated",
  archives: "bytes_not_read",
  revocationFreshness: "external_confirmation_required",
  productionAdmission: "not_controlled",
};

function fixture() {
  const states: Record<string, Record<string, string | number | boolean>> = {
    platform_database: {},
    native_database: { financialAuthority: "new-api" },
    runtime_state: { configurationSha256: digest("config"), usageSha256: digest("usage"), alertsSha256: digest("alerts") },
    fleet_state: { reservationsSha256: digest("reservations"), journalSha256: digest("journal"), releaseSha256: digest("fixed release") },
    private_material: { encrypted: true, restricted: true, itemCount: 2, keyReferenceSha256: digest("synthetic key reference") },
  };
  const components = Object.entries(states).map(([name, state]) => ({
    name,
    backupSetId: "backup-7",
    quiescenceOperationId: "quiescence-7",
    cutoverWatermark: "9007199254740993",
    writerState: "stopped",
    archive: { sha256: digest(`${name} archive`), bytes: 100 },
    binding: {
      sourceSha256: digest(`${name} source`),
      artifactSha256: digest(`${name} artifact`),
      schemaSha256: digest(`${name} schema`),
      ...(name === "platform_database" ? { migrationReceiptsSha256: digest("platform migrations") } : {}),
    },
    state,
  }));
  const manifest = {
    kind: "momo-coordinated-backup-set",
    version: 1,
    admission: "closed",
    backupSetId: "backup-7",
    quiescence: { operationId: "quiescence-7", cutoverWatermark: "9007199254740993" },
    revocations: { authorityId: "revocation-authority-1", epoch: "epoch-2", watermark: "9007199254740993" },
    pendingOperations: [] as Array<{ kind: string; operationId: string; nativeOperationId?: string; nativeOrderId?: string }>,
    pendingOperationsSha256: emptyPendingSha256,
    components,
  };
  const policy = {
    kind: "momo-backup-restore-policy",
    version: 1,
    components: components.map(component => ({ name: component.name, compatible: [structuredClone(component.binding)] })),
    privateMaterial: { itemCount: 2, keyReferenceSha256: digest("synthetic key reference") },
  };
  const observation = {
    kind: "momo-backup-observation",
    version: 1,
    backupSetId: "backup-7",
    components: components.map(({ name, archive, binding, state }) => ({ name, archive: structuredClone(archive), binding: structuredClone(binding), state: structuredClone(state) })),
    pendingOperationsSha256: emptyPendingSha256,
    revocations: structuredClone(manifest.revocations) as typeof manifest.revocations | null,
  };
  return { manifest, policy, observation };
}

type Fixture = ReturnType<typeof fixture>;
const run = ({ manifest, policy, observation }: Fixture) => validateBackupSet(manifest, policy, observation);
function requiresOperator(input: Fixture, code: string) {
  const result = run(input);
  assert.equal(result.status, "operator_required");
  assert.equal(result.admission, "closed");
  assert.ok(result.reasonCodes.some(actual => actual === code), `${code} missing from ${JSON.stringify(result)}`);
  assert.deepEqual(result.assurance, assurance);
}

test("compatible five-component set remains closed and requires external authority confirmation", () => {
  assert.deepEqual(run(fixture()), {
    status: "ready_for_reconciliation",
    admission: "closed",
    reasonCodes: [],
    counts: { components: 5, pendingOperations: 0 },
    assurance,
  });
});

test("each required component must exist in all three independent documents", () => {
  for (const document of ["manifest", "policy", "observation"] as const) {
    for (let index = 0; index < 5; index++) {
      const input = fixture();
      input[document].components.splice(index, 1);
      requiresOperator(input, "missing_component");
    }
  }
});

test("duplicate components cannot replace a missing component", () => {
  for (const document of ["manifest", "policy", "observation"] as const) {
    const input = fixture();
    input[document].components[4] = structuredClone(input[document].components[0]);
    requiresOperator(input, "duplicate_component");
    requiresOperator(input, "missing_component");
  }
});

test("components from another set or quiescence cannot qualify together", () => {
  for (const [field, value, code] of [
    ["backupSetId", "backup-6", "backup_set_mismatch"],
    ["quiescenceOperationId", "quiescence-6", "quiescence_mismatch"],
    ["cutoverWatermark", "9007199254740992", "quiescence_mismatch"],
  ]) {
    const input = fixture();
    Object.assign(input.manifest.components[3], { [field]: value });
    requiresOperator(input, code);
  }
  const input = fixture();
  input.observation.backupSetId = "backup-6";
  requiresOperator(input, "backup_set_mismatch");
});

test("schema, release artifact, source and platform receipt compatibility all gate restoration", () => {
  for (const index of [0, 1, 2, 3, 4]) {
    for (const field of ["sourceSha256", "artifactSha256", "schemaSha256"]) {
      const input = fixture();
      Object.assign(input.manifest.components[index].binding, { [field]: digest("incompatible") });
      requiresOperator(input, "incompatible_component");
    }
  }
  const input = fixture();
  input.manifest.components[0].binding.migrationReceiptsSha256 = digest("different platform receipts");
  requiresOperator(input, "incompatible_component");
});

test("native schema has an independent fingerprint without an invented platform migration ledger", () => {
  const input = fixture();
  input.manifest.components[1].binding.migrationReceiptsSha256 = digest("invented native ledger");
  requiresOperator(input, "invalid_manifest");
});

test("inspected archive size, digest and component metadata must match the manifest", () => {
  for (const field of ["sha256", "bytes"]) {
    const input = fixture();
    Object.assign(input.observation.components[1].archive, { [field]: field === "sha256" ? digest("other archive") : 101 });
    requiresOperator(input, "archive_mismatch");
  }
  const input = fixture();
  input.observation.components[1].binding.schemaSha256 = digest("different inspected native schema");
  requiresOperator(input, "observed_binding_mismatch");
});

test("runtime configuration, usage and alert digests and Fleet reservations, journal and release stay bound", () => {
  for (const [index, fields] of [[2, ["configurationSha256", "usageSha256", "alertsSha256"]], [3, ["reservationsSha256", "journalSha256", "releaseSha256"]]] as const) {
    for (const field of fields) {
      const input = fixture();
      input.observation.components[index].state[field] = digest("other snapshot");
      requiresOperator(input, "state_digest_mismatch");
    }
  }
});

test("private material remains encrypted, restricted, separately fingerprinted and reviewed by count", () => {
  for (const field of ["encrypted", "restricted"]) {
    const input = fixture();
    input.manifest.components[4].state[field] = false;
    requiresOperator(input, "invalid_manifest");
  }
  const observed = fixture();
  observed.observation.components[4].state.keyReferenceSha256 = digest("other key reference");
  requiresOperator(observed, "state_digest_mismatch");
  const reviewed = fixture();
  reviewed.policy.privateMaterial.itemCount = 1;
  requiresOperator(reviewed, "private_material_mismatch");
});

test("unrecorded in-flight writers cannot qualify an empty pending inventory", () => {
  const input = fixture();
  input.manifest.components[1].writerState = "pending_recorded";
  requiresOperator(input, "pending_inventory_mismatch");
});

test("original payment IDs stay unresolved without emitting or replaying those identifiers", () => {
  const input = fixture();
  input.manifest.pendingOperations.push({ kind: "payment", operationId: "operation-7", nativeOperationId: "native-operation-7", nativeOrderId: "native-order-7" });
  input.manifest.pendingOperationsSha256 = paymentPendingSha256;
  input.observation.pendingOperationsSha256 = paymentPendingSha256;
  input.manifest.components[1].writerState = "pending_recorded";
  const before = structuredClone(input);
  requiresOperator(input, "unresolved_operations");
  assert.deepEqual(input, before);
  assert.doesNotMatch(JSON.stringify(run(input)), /operation-7|native-order-7/u);
});

test("pending inventory omissions, changed IDs and duplicate original IDs require an operator", () => {
  const omitted = fixture();
  omitted.observation.pendingOperationsSha256 = paymentPendingSha256;
  requiresOperator(omitted, "pending_inventory_mismatch");
  const changed = fixture();
  changed.manifest.pendingOperations.push({ kind: "payment", operationId: "changed-operation", nativeOperationId: "native-operation-7", nativeOrderId: "native-order-7" });
  changed.manifest.pendingOperationsSha256 = paymentPendingSha256;
  changed.observation.pendingOperationsSha256 = paymentPendingSha256;
  requiresOperator(changed, "pending_inventory_mismatch");
  const duplicate = fixture();
  duplicate.manifest.pendingOperations.push({ kind: "revoke", operationId: "same-operation" }, { kind: "fleet", operationId: "same-operation" });
  requiresOperator(duplicate, "duplicate_pending_operation");
});

test("revocation and Fleet operation inventories remain unresolved with their original IDs", () => {
  for (const [kind, operationId, sha256] of [
    ["revoke", "revoke-7", "ea4bef94ab80655a23fce1fbc6fb1c825aa31052d37b80795842b21f64146ab7"],
    ["fleet", "fleet-7", "c61ea562c4c902e0849f72e0d6cdcba1a502ef955c1fad1faf74d30bc2be8a2e"],
  ]) {
    const input = fixture();
    input.manifest.pendingOperations.push({ kind, operationId });
    input.manifest.pendingOperationsSha256 = sha256;
    input.observation.pendingOperationsSha256 = sha256;
    requiresOperator(input, "unresolved_operations");
    assert.deepEqual(run(input).reasonCodes, ["unresolved_operations"]);
  }
});

test("two platform operations cannot conceal reuse of one native payment operation or order", () => {
  for (const duplicateField of ["nativeOperationId", "nativeOrderId"]) {
    const input = fixture();
    input.manifest.pendingOperations.push(
      { kind: "payment", operationId: "operation-7", nativeOperationId: "native-operation-7", nativeOrderId: "native-order-7" },
      { kind: "payment", operationId: "operation-8", nativeOperationId: "native-operation-8", nativeOrderId: "native-order-8", [duplicateField]: duplicateField === "nativeOperationId" ? "native-operation-7" : "native-order-7" },
    );
    requiresOperator(input, "duplicate_pending_operation");
  }
});

test("a missing original native order is malformed rather than a reason to create another payment", () => {
  const input = fixture();
  input.manifest.pendingOperations.push({ kind: "payment", operationId: "operation-7", nativeOperationId: "native-operation-7" });
  requiresOperator(input, "invalid_manifest");
});

test("newer revocation authority keeps a prior backup closed above JS safe integers", () => {
  const input = fixture();
  input.observation.revocations!.watermark = "9007199254740994";
  requiresOperator(input, "revocation_watermark_behind");
  input.observation.revocations!.watermark = "9007199254740992";
  requiresOperator(input, "revocation_observation_behind");
});

test("revocation observations must exist and match both authority identity and epoch", () => {
  const missing = fixture();
  missing.observation.revocations = null;
  requiresOperator(missing, "missing_revocation_observation");
  for (const field of ["authorityId", "epoch"]) {
    const input = fixture();
    Object.assign(input.observation.revocations!, { [field]: "different-authority" });
    requiresOperator(input, "revocation_authority_mismatch");
  }
});

test("malformed documents never echo arbitrary fields or private secret values", () => {
  const sentinel = "SYNTHETIC-PRIVATE-SECRET-DO-NOT-REFLECT";
  for (const document of ["manifest", "policy", "observation"] as const) {
    const input = fixture();
    Object.assign(input[document], { privateKey: sentinel });
    requiresOperator(input, `invalid_${document}`);
    assert.doesNotMatch(JSON.stringify(run(input)), new RegExp(sentinel, "u"));
  }
  for (const value of ["0", "01", "-1", "9007199254740993.5", "1e20", "9".repeat(41), 9007199254740992]) {
    const input = fixture();
    Object.assign(input.manifest.quiescence, { cutoverWatermark: value });
    if (value === "0") assert.equal(run(input).status, "operator_required");
    else requiresOperator(input, "invalid_manifest");
  }
});

test("unknown document versions, open admission and missing migration receipts are refused", () => {
  const version = fixture();
  version.manifest.version = 2;
  requiresOperator(version, "invalid_manifest");
  const open = fixture();
  open.manifest.admission = "open";
  requiresOperator(open, "invalid_manifest");
  const missing = fixture();
  Reflect.deleteProperty(missing.manifest.components[0].binding, "migrationReceiptsSha256");
  requiresOperator(missing, "invalid_manifest");
});

test("compatibility allowlists compare whole tuples rather than mixing source and artifact from different releases", () => {
  const input = fixture();
  input.policy.components[1].compatible.push({ ...input.policy.components[1].compatible[0], sourceSha256: digest("other source"), artifactSha256: digest("other artifact") });
  input.manifest.components[1].binding.artifactSha256 = digest("other artifact");
  requiresOperator(input, "incompatible_component");
});

test("zero is a canonical watermark when the complete cutover and authority agree", () => {
  const input = fixture();
  input.manifest.quiescence.cutoverWatermark = "0";
  for (const component of input.manifest.components) component.cutoverWatermark = "0";
  input.manifest.revocations.watermark = "0";
  input.observation.revocations!.watermark = "0";
  assert.equal(run(input).status, "ready_for_reconciliation");
  assert.equal(run(input).admission, "closed");
});

test("oversized component inventories and policy allowlists are refused before element access", () => {
  for (const document of ["manifest", "policy", "observation"] as const) {
    const input = fixture();
    input[document].components.length = 1_000_000;
    requiresOperator(input, `invalid_${document}`);
  }
  const input = fixture();
  input.policy.components[1].compatible.length = 1_000_000;
  requiresOperator(input, "invalid_policy");
});

test("input bounds are checked before traversing large arrays or reading accessors", () => {
  const oversized = fixture();
  let reads = 0;
  const operations: unknown[] = [];
  operations.length = 1_000_000;
  Object.defineProperty(operations, 0, { get() { reads++; throw new Error("must not read"); }, enumerable: true });
  Object.assign(oversized.manifest, { pendingOperations: operations });
  requiresOperator(oversized, "invalid_manifest");
  assert.equal(reads, 0);
  const accessor = fixture();
  Object.defineProperty(accessor.manifest, "components", { get() { reads++; throw new Error("must not read"); }, enumerable: true });
  requiresOperator(accessor, "invalid_manifest");
  assert.equal(reads, 0);
});

test("non-JSON prototypes, symbols, sparse arrays and proxies cannot bypass input validation", () => {
  const prototype = fixture();
  Object.setPrototypeOf(prototype.manifest, { admission: "closed" });
  requiresOperator(prototype, "invalid_manifest");
  const symbol = fixture();
  Object.assign(symbol.manifest, { [Symbol("secret")]: "private" });
  requiresOperator(symbol, "invalid_manifest");
  const sparse = fixture();
  Reflect.deleteProperty(sparse.manifest.components, "2");
  requiresOperator(sparse, "invalid_manifest");
  const proxy = fixture();
  let traps = 0;
  proxy.manifest = new Proxy(proxy.manifest, { getPrototypeOf() { traps++; throw new Error("must not enter proxy"); } });
  requiresOperator(proxy, "invalid_manifest");
  assert.equal(traps, 0);
});

function fiveComponentWitnesses() {
  const rows = fixture().observation.components.map(({ name, archive, state }) => ({
    name, archive, state, binding: {} as Record<string, string>,
  }));
  rows.find(row => row.name === "platform_database")!.binding.migrationReceiptsSha256 = digest("platform migration receipts");
  rows.find(row => row.name === "runtime_state")!.binding.artifactSha256 = digest("runtime package");
  return rows;
}

test("matched measured witnesses leave production admission and missing authorities unqualified", () => {
  const source = fiveComponentWitnesses();
  const result = validateBackupComponentWitnesses(source, structuredClone(source));
  assert.deepEqual(result, {
    status: "witnesses_match", admission: "closed", reasonCodes: [], counts: { source: 5, restored: 5 },
    uncheckedProductionGates: ["compatibility_policy", "pending_operation_inventory", "current_revocation_authority"],
  });
});

test("scoped checks refuse changed or omitted evidence without accepting partial full manifests", () => {
  const source = fiveComponentWitnesses();
  for (const [field, code] of [["migrationReceiptsSha256", "observed_binding_mismatch"], ["configurationSha256", "state_digest_mismatch"],
    ["alertsSha256", "state_digest_mismatch"], ["usageSha256", "state_digest_mismatch"], ["archive", "archive_mismatch"], ["omit", "missing_component"]] as const) {
    const changed = structuredClone(source);
    const runtime = changed.find(row => row.name === "runtime_state")!;
    if (field === "omit") changed.pop();
    else if (field === "archive") runtime.archive.bytes++;
    else if (field === "migrationReceiptsSha256") delete changed.find(row => row.name === "platform_database")!.binding[field];
    else runtime.state[field] = digest("changed measured state");
    const result = validateBackupComponentWitnesses(source, changed);
    assert.equal(result.status, "operator_required");
    assert.equal(result.admission, "closed");
    assert.deepEqual(result.reasonCodes, [code]);
  }
  const full = fixture();
  full.observation.components = source as typeof full.observation.components;
  assert.deepEqual(run(full).reasonCodes, ["invalid_observation"]);
});

test("scoped witness parser refuses omitted required state and unknown binding fields without disclosure", () => {
  const source = fiveComponentWitnesses(), changed = structuredClone(source);
  Object.defineProperty(changed[0]!.binding, "sourceSha256", { enumerable: true, get() { assert.fail("accessor was called"); } });
  assert.deepEqual(validateBackupComponentWitnesses(source, changed).reasonCodes, ["invalid_restored_witnesses"]);
  changed[0]!.binding = { privateValue: "not an observation" };
  assert.deepEqual(validateBackupComponentWitnesses(source, changed).reasonCodes, ["invalid_restored_witnesses"]);
  delete source.find(row => row.name === "runtime_state")!.state.alertsSha256;
  assert.deepEqual(validateBackupComponentWitnesses(source, structuredClone(source)).reasonCodes,
    ["invalid_restored_witnesses", "invalid_source_witnesses"]);
});
