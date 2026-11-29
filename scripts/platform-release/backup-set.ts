import { createHash } from "node:crypto";
import { isProxy } from "node:util/types";

const componentNames = ["platform_database", "native_database", "runtime_state", "fleet_state", "private_material"] as const;
type ComponentName = typeof componentNames[number];
type Archive = { sha256: string; bytes: number };
type Binding = { sourceSha256: string; artifactSha256: string; schemaSha256: string; migrationReceiptsSha256?: string };
type State = Record<string, string | number | boolean>;
type Revocations = { authorityId: string; epoch: string; watermark: string };
type PendingOperation = { kind: "payment"; operationId: string; nativeOperationId: string; nativeOrderId: string }
  | { kind: "revoke" | "fleet"; operationId: string };
export type BackupComponentWitness = { name: ComponentName; archive: Archive; binding: Partial<Binding>; state: State };
type ObservedComponent = BackupComponentWitness & { binding: Binding };
type Component = ObservedComponent & {
  backupSetId: string;
  quiescenceOperationId: string;
  cutoverWatermark: string;
  writerState: "stopped" | "drained" | "pending_recorded";
};
type Manifest = {
  backupSetId: string;
  quiescence: { operationId: string; cutoverWatermark: string };
  revocations: Revocations;
  pendingOperations: PendingOperation[];
  pendingOperationsSha256: string;
  components: Component[];
};
type Policy = {
  components: Array<{ name: ComponentName; compatible: Binding[] }>;
  privateMaterial: { itemCount: number; keyReferenceSha256: string };
};
type Observation = {
  backupSetId: string;
  components: ObservedComponent[];
  pendingOperationsSha256: string;
  revocations: Revocations | null;
};

type WitnessComparisonCode = "missing_component" | "duplicate_component" | "archive_mismatch" | "observed_binding_mismatch" | "state_digest_mismatch";
export type BackupSetReasonCode = WitnessComparisonCode | "invalid_manifest" | "invalid_policy" | "invalid_observation"
  | "backup_set_mismatch" | "quiescence_mismatch" | "incompatible_component"
  | "private_material_mismatch" | "pending_inventory_mismatch" | "duplicate_pending_operation"
  | "unresolved_operations" | "missing_revocation_observation" | "revocation_authority_mismatch"
  | "revocation_watermark_behind" | "revocation_observation_behind";

const assurance = {
  scope: "offline_manifest_only",
  authorities: "caller_supplied_not_authenticated",
  archives: "bytes_not_read",
  revocationFreshness: "external_confirmation_required",
  productionAdmission: "not_controlled",
} as const;

/** Offline declarations and caller-supplied witnesses cannot authenticate durable authority or open service admission. */
export type BackupSetValidation = {
  status: "operator_required" | "ready_for_reconciliation";
  admission: "closed";
  reasonCodes: BackupSetReasonCode[];
  counts: { components: number; pendingOperations: number };
  assurance: typeof assurance;
};

function invalid(): never {
  throw new Error("Invalid backup-set document");
}

function record(value: unknown, fields: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== "object" || value === null || isProxy(value) || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.length < fields.length || keys.length > fields.length + optional.length) invalid();
  if (keys.some(key => typeof key !== "string" || !(fields.includes(key) || optional.includes(key)))) invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const field of [...fields, ...optional.filter(field => keys.includes(field))]) {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
    result[field] = descriptor.value;
  }
  return result;
}

function list(value: unknown, max: number, min = 0): unknown[] {
  if (typeof value !== "object" || value === null || isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid();
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value as unknown;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < min || length > max) invalid();
  if (Reflect.ownKeys(value).length !== length + 1) invalid();
  const result: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
    result.push(descriptor.value);
  }
  return result;
}

function oneOf<const T extends readonly string[]>(value: unknown, allowed: T): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) invalid();
  return value;
}

function exact<T extends string | number | boolean>(value: unknown, expected: T): T {
  if (value !== expected) invalid();
  return expected;
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || value.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u.test(value)) invalid();
  return value;
}

function digest(value: unknown): string {
  if (typeof value !== "string" || value.length !== 64 || !/^[a-f0-9]{64}$/u.test(value)) invalid();
  return value;
}

function watermark(value: unknown): string {
  if (typeof value !== "string" || value.length > 40 || !/^(0|[1-9][0-9]*)$/u.test(value)) invalid();
  return value;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value;
}

function readArchive(value: unknown): Archive {
  const input = record(value, ["sha256", "bytes"]);
  return { sha256: digest(input.sha256), bytes: integer(input.bytes, 1, Number.MAX_SAFE_INTEGER) };
}

function bindingFields(name: ComponentName): string[] {
  const fields = ["sourceSha256", "artifactSha256", "schemaSha256"];
  if (name === "platform_database") fields.push("migrationReceiptsSha256");
  return fields;
}

function readBinding(value: unknown, name: ComponentName): Binding {
  const input = record(value, bindingFields(name));
  return {
    sourceSha256: digest(input.sourceSha256),
    artifactSha256: digest(input.artifactSha256),
    schemaSha256: digest(input.schemaSha256),
    ...(name === "platform_database" ? { migrationReceiptsSha256: digest(input.migrationReceiptsSha256) } : {}),
  };
}

function readPrivateMaterial(value: unknown): Policy["privateMaterial"] {
  const input = record(value, ["itemCount", "keyReferenceSha256"]);
  return { itemCount: integer(input.itemCount, 0, 1_000_000), keyReferenceSha256: digest(input.keyReferenceSha256) };
}

function readState(value: unknown, name: ComponentName): State {
  if (name === "platform_database") {
    record(value, []);
    return {};
  }
  if (name === "native_database") {
    const input = record(value, ["financialAuthority"]);
    return { financialAuthority: exact(input.financialAuthority, "new-api") };
  }
  if (name === "private_material") {
    const input = record(value, ["encrypted", "restricted", "itemCount", "keyReferenceSha256"]);
    return {
      encrypted: exact(input.encrypted, true), restricted: exact(input.restricted, true),
      itemCount: integer(input.itemCount, 0, 1_000_000), keyReferenceSha256: digest(input.keyReferenceSha256),
    };
  }
  const fields = name === "runtime_state" ? ["configurationSha256", "usageSha256", "alertsSha256"] : ["reservationsSha256", "journalSha256", "releaseSha256"];
  const input = record(value, fields);
  return Object.fromEntries(fields.map(field => [field, digest(input[field])]));
}

function readRevocations(value: unknown): Revocations {
  const input = record(value, ["authorityId", "epoch", "watermark"]);
  return { authorityId: identifier(input.authorityId), epoch: identifier(input.epoch), watermark: watermark(input.watermark) };
}

function readPendingOperation(value: unknown): PendingOperation {
  const nameDescriptor = typeof value === "object" && value !== null && !isProxy(value) ? Object.getOwnPropertyDescriptor(value, "kind") : undefined;
  const kind = oneOf(nameDescriptor && "value" in nameDescriptor ? nameDescriptor.value : undefined, ["payment", "revoke", "fleet"]);
  const input = record(value, kind === "payment" ? ["kind", "operationId", "nativeOperationId", "nativeOrderId"] : ["kind", "operationId"]);
  const operationId = identifier(input.operationId);
  return kind === "payment"
    ? { kind, operationId, nativeOperationId: identifier(input.nativeOperationId), nativeOrderId: identifier(input.nativeOrderId) }
    : { kind, operationId };
}

function readComponent(value: unknown, full: true): Component;
function readComponent(value: unknown, full: false): ObservedComponent;
function readComponent(value: unknown, full: boolean): Component | ObservedComponent {
  const fields = ["name", "archive", "binding", "state"];
  if (full) fields.push("backupSetId", "quiescenceOperationId", "cutoverWatermark", "writerState");
  const input = record(value, fields);
  const name = oneOf(input.name, componentNames);
  const common = { name, archive: readArchive(input.archive), binding: readBinding(input.binding, name), state: readState(input.state, name) };
  return full ? {
    ...common,
    backupSetId: identifier(input.backupSetId),
    quiescenceOperationId: identifier(input.quiescenceOperationId),
    cutoverWatermark: watermark(input.cutoverWatermark),
    writerState: oneOf(input.writerState, ["stopped", "drained", "pending_recorded"]),
  } : common;
}

function readManifest(value: unknown): Manifest {
  const input = record(value, ["kind", "version", "admission", "backupSetId", "quiescence", "revocations", "pendingOperations", "pendingOperationsSha256", "components"]);
  exact(input.kind, "momo-coordinated-backup-set");
  exact(input.version, 1);
  exact(input.admission, "closed");
  const quiescence = record(input.quiescence, ["operationId", "cutoverWatermark"]);
  return {
    backupSetId: identifier(input.backupSetId),
    quiescence: { operationId: identifier(quiescence.operationId), cutoverWatermark: watermark(quiescence.cutoverWatermark) },
    revocations: readRevocations(input.revocations),
    pendingOperations: list(input.pendingOperations, 256).map(readPendingOperation),
    pendingOperationsSha256: digest(input.pendingOperationsSha256),
    components: list(input.components, 10).map(component => readComponent(component, true)),
  };
}

function readPolicy(value: unknown): Policy {
  const input = record(value, ["kind", "version", "components", "privateMaterial"]);
  exact(input.kind, "momo-backup-restore-policy");
  exact(input.version, 1);
  return {
    components: list(input.components, 10).map(component => {
      const item = record(component, ["name", "compatible"]);
      const name = oneOf(item.name, componentNames);
      return { name, compatible: list(item.compatible, 16, 1).map(binding => readBinding(binding, name)) };
    }),
    privateMaterial: readPrivateMaterial(input.privateMaterial),
  };
}

function readObservation(value: unknown): Observation {
  const input = record(value, ["kind", "version", "backupSetId", "components", "pendingOperationsSha256", "revocations"]);
  exact(input.kind, "momo-backup-observation");
  exact(input.version, 1);
  return {
    backupSetId: identifier(input.backupSetId),
    components: list(input.components, 10).map(component => readComponent(component, false)),
    pendingOperationsSha256: digest(input.pendingOperationsSha256),
    revocations: input.revocations === null ? null : readRevocations(input.revocations),
  };
}

function parse<T, Code extends string>(value: unknown, reader: (input: unknown) => T, failure: Code, codes: Set<Code>): T | undefined {
  try { return reader(value); }
  catch { codes.add(failure); return undefined; }
}

function indexComponents<T extends { name: ComponentName }>(components: T[], codes: { add(code: WitnessComparisonCode): void }): Map<ComponentName, T> {
  const index = new Map<ComponentName, T>();
  for (const component of components) {
    if (index.has(component.name)) codes.add("duplicate_component");
    else index.set(component.name, component);
  }
  if (componentNames.some(name => !index.has(name))) codes.add("missing_component");
  return index;
}

function sameBinding(left: Partial<Binding>, right: Partial<Binding>): boolean {
  return left.sourceSha256 === right.sourceSha256 && left.artifactSha256 === right.artifactSha256
    && left.schemaSha256 === right.schemaSha256 && left.migrationReceiptsSha256 === right.migrationReceiptsSha256;
}

function sameState(left: State, right: State): boolean {
  return Object.keys(left).every(key => left[key] === right[key]);
}

function compareWitnesses(saved: BackupComponentWitness, observed: BackupComponentWitness, codes: { add(code: WitnessComparisonCode): void }) {
  if (saved.archive.sha256 !== observed.archive.sha256 || saved.archive.bytes !== observed.archive.bytes) codes.add("archive_mismatch");
  if (!sameBinding(saved.binding, observed.binding)) codes.add("observed_binding_mismatch");
  if (!sameState(saved.state, observed.state)) codes.add("state_digest_mismatch");
}

type WitnessReasonCode = WitnessComparisonCode | "invalid_source_witnesses" | "invalid_restored_witnesses";
const uncheckedProductionGates = ["compatibility_policy", "pending_operation_inventory", "current_revocation_authority"] as const;

/** Compares measured metadata only. A matching subset cannot qualify a production restore or open admission. */
export function validateBackupComponentWitnesses(sourceInput: unknown, restoredInput: unknown) {
  const read = (value: unknown) => list(value, 10).map((row): BackupComponentWitness => {
    const item = record(row, ["name", "archive", "binding", "state"]);
    const name = oneOf(item.name, componentNames);
    const binding = Object.fromEntries(Object.entries(record(item.binding, [], bindingFields(name))).map(([key, value]) => [key, digest(value)]));
    return { name, archive: readArchive(item.archive), binding, state: readState(item.state, name) };
  });
  const codes = new Set<WitnessReasonCode>();
  const source = parse(sourceInput, read, "invalid_source_witnesses", codes);
  const restored = parse(restoredInput, read, "invalid_restored_witnesses", codes);
  if (source && restored) {
    const originals = indexComponents(source, codes), observations = indexComponents(restored, codes);
    for (const name of componentNames) {
      const saved = originals.get(name), observed = observations.get(name);
      if (saved && observed) compareWitnesses(saved, observed, codes);
    }
  }
  return { status: codes.size ? "operator_required" as const : "witnesses_match" as const, admission: "closed" as const,
    reasonCodes: [...codes].sort(), counts: { source: source?.length ?? 0, restored: restored?.length ?? 0 },
    uncheckedProductionGates: [...uncheckedProductionGates] };
}

function pendingDigest(operations: PendingOperation[]): string {
  const sorted = [...operations].sort((left, right) => {
    const a = `${left.kind}:${left.operationId}`, b = `${right.kind}:${right.operationId}`;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

function checkPending(manifest: Manifest, observation: Observation, codes: Set<BackupSetReasonCode>) {
  const operationIds = new Set<string>(), nativeOperationIds = new Set<string>(), nativeOrderIds = new Set<string>();
  for (const operation of manifest.pendingOperations) {
    if (operationIds.has(operation.operationId)) codes.add("duplicate_pending_operation");
    operationIds.add(operation.operationId);
    if (operation.kind === "payment") {
      if (nativeOperationIds.has(operation.nativeOperationId) || nativeOrderIds.has(operation.nativeOrderId)) codes.add("duplicate_pending_operation");
      nativeOperationIds.add(operation.nativeOperationId);
      nativeOrderIds.add(operation.nativeOrderId);
    }
  }
  const calculated = pendingDigest(manifest.pendingOperations);
  if (manifest.pendingOperationsSha256 !== calculated || observation.pendingOperationsSha256 !== calculated) codes.add("pending_inventory_mismatch");
  if (manifest.pendingOperations.length > 0) codes.add("unresolved_operations");
  else if (manifest.components.some(component => component.writerState === "pending_recorded")) codes.add("pending_inventory_mismatch");
}

function checkRevocations(manifest: Manifest, observation: Observation, codes: Set<BackupSetReasonCode>) {
  const current = observation.revocations;
  if (current === null) { codes.add("missing_revocation_observation"); return; }
  const saved = manifest.revocations;
  if (saved.authorityId !== current.authorityId || saved.epoch !== current.epoch) { codes.add("revocation_authority_mismatch"); return; }
  if (BigInt(saved.watermark) < BigInt(current.watermark)) codes.add("revocation_watermark_behind");
  if (BigInt(saved.watermark) > BigInt(current.watermark)) codes.add("revocation_observation_behind");
}

/** All outcomes preserve closed admission; the caller must separately authenticate observations and reconcile restored services. */
export function validateBackupSet(manifestInput: unknown, policyInput: unknown, observationInput: unknown): BackupSetValidation {
  const codes = new Set<BackupSetReasonCode>();
  const manifest = parse(manifestInput, readManifest, "invalid_manifest", codes);
  const policy = parse(policyInput, readPolicy, "invalid_policy", codes);
  const observation = parse(observationInput, readObservation, "invalid_observation", codes);
  const result = (): BackupSetValidation => ({
    status: codes.size > 0 ? "operator_required" : "ready_for_reconciliation",
    admission: "closed",
    reasonCodes: [...codes].sort(),
    counts: { components: manifest?.components.length ?? 0, pendingOperations: manifest?.pendingOperations.length ?? 0 },
    assurance: { ...assurance },
  });
  if (!manifest || !policy || !observation) return result();
  const components = indexComponents(manifest.components, codes);
  const policies = indexComponents(policy.components, codes);
  const observations = indexComponents(observation.components, codes);
  if (manifest.backupSetId !== observation.backupSetId) codes.add("backup_set_mismatch");
  for (const name of componentNames) {
    const component = components.get(name), accepted = policies.get(name), observed = observations.get(name);
    if (!component || !accepted || !observed) continue;
    if (component.backupSetId !== manifest.backupSetId) codes.add("backup_set_mismatch");
    if (component.quiescenceOperationId !== manifest.quiescence.operationId || component.cutoverWatermark !== manifest.quiescence.cutoverWatermark) codes.add("quiescence_mismatch");
    if (!accepted.compatible.some(binding => sameBinding(binding, component.binding))) codes.add("incompatible_component");
    compareWitnesses(component, observed, codes);
    if (name === "private_material" && (component.state.itemCount !== policy.privateMaterial.itemCount || component.state.keyReferenceSha256 !== policy.privateMaterial.keyReferenceSha256)) codes.add("private_material_mismatch");
  }
  checkPending(manifest, observation, codes);
  checkRevocations(manifest, observation, codes);
  return result();
}
