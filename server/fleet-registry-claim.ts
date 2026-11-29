import { createHash } from "node:crypto";
import { types } from "node:util";
import { createFleetJournalRecord } from "./fleet-journal-record.ts";
import { FLEET_PORT_STRIDE, fleetLayout, fleetUser, workspaceDataDir, workspaceHome } from "./fleet.ts";
import {
  assertSameReservation,
  parseFleetRegistryV2,
  type FleetRegistryRelease,
  type FleetRegistryV2,
  type FleetRegistryWorkspace,
  type FleetReservation,
} from "./fleet-registry.ts";

export interface FleetRegistryRevisionDigest {
  revision: number;
  sha256: string;
}

export interface FleetRegistryMetadataClaim {
  registry: FleetRegistryV2;
  bytes: Uint8Array;
  base: FleetRegistryRevisionDigest;
  claim: FleetRegistryRevisionDigest;
}

const conflictSentinel = Symbol();
const unsupportedSentinel = Symbol();
const acceptedErrors = new Set(["Invalid fleet journal input", "Invalid fleet registry input", "Invalid fleet command input", "Fleet journal conflict", "Fleet command identity conflict"]);

function invalid(): never { throw new Error("Invalid fleet registry claim input"); }

function boundary<T>(work: () => T): T {
  try { return work(); }
  catch (error) {
    if (error === conflictSentinel) throw new Error("Fleet registry claim conflict");
    if (error === unsupportedSentinel) throw new Error("Unsupported fleet registry claim action");
    if (!types.isProxy(error) && types.isNativeError(error)) {
      const descriptor = Object.getOwnPropertyDescriptor(error, "message");
      if (descriptor && "value" in descriptor && typeof descriptor.value === "string" && acceptedErrors.has(descriptor.value)) throw new Error(descriptor.value);
    }
    invalid();
  }
}

function ownedCommand(input: unknown): unknown {
  const ancestors = new Set<object>();
  let nodes = 0;
  const copy = (value: unknown, depth: number): unknown => {
    if (++nodes > 100000) invalid();
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
    if (!value || typeof value !== "object" || types.isProxy(value) || depth > 32 || ancestors.has(value)) invalid();
    ancestors.add(value);
    let result: unknown;
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) invalid();
      const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > 10000 || Reflect.ownKeys(value).length !== length + 1) invalid();
      const array: unknown[] = [];
      for (let index = 0; index < length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
        array.push(copy(descriptor.value, depth + 1));
      }
      result = array;
    } else {
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) invalid();
      const record: Record<string, unknown> = Object.create(null);
      for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== "string" || !descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
        record[key] = copy(descriptor.value, depth + 1);
      }
      result = record;
    }
    ancestors.delete(value);
    return result;
  };
  return copy(input, 1);
}

function losslessText(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 8 * 1024 * 1024) invalid();
  for (let index = 0; index < raw.length; index++) {
    const unit = raw.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = raw.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) invalid();
    } else if (unit >= 0xdc00 && unit <= 0xdfff) invalid();
  }
  return raw;
}

function reservationData(value: FleetReservation): FleetReservation {
  return { workspaceId: value.workspaceId, slug: value.slug, unixUser: value.unixUser, uid: value.uid, gid: value.gid,
    home: value.home, dataDir: value.dataDir, port: value.port, webhookPort: value.webhookPort };
}

function releaseData(value: FleetRegistryRelease | null): FleetRegistryRelease | null {
  return value === null ? null : { version: value.version, sourceCommit: value.sourceCommit, buildId: value.buildId, architecture: value.architecture,
    url: value.url, sha256: value.sha256, bytes: value.bytes, dataSchema: value.dataSchema, readableSchemas: [...value.readableSchemas] };
}

function workspaceData(value: FleetRegistryWorkspace): FleetRegistryWorkspace {
  return { slug: value.slug, host: value.host, port: value.port, webhookPort: value.webhookPort, status: value.status, createdAt: value.createdAt,
    ...(Object.hasOwn(value, "accountCreated") ? { accountCreated: value.accountCreated } : {}),
    reservation: reservationData(value.reservation), currentRelease: releaseData(value.currentRelease), previousRelease: releaseData(value.previousRelease), activeJobId: value.activeJobId };
}

function registryText(value: FleetRegistryV2): string {
  const workspaces: Record<string, FleetRegistryWorkspace> = Object.create(null);
  for (const slug of Object.keys(value.workspaces).sort()) workspaces[slug] = workspaceData(value.workspaces[slug]!);
  return JSON.stringify({ version: value.version, revision: value.revision, hostId: value.hostId, generation: value.generation,
    recoveryRequiredJobId: value.recoveryRequiredJobId, domain: value.domain, nextPort: value.nextPort, nextUid: value.nextUid,
    ...(Object.hasOwn(value, "operator") ? { operator: value.operator } : {}), workspaces,
    tombstones: value.tombstones.map((row) => ({ reservation: reservationData(row.reservation), purgedAt: row.purgedAt, jobId: row.jobId })) });
}

export function createFleetRegistryMetadataClaim(baseRegistryRaw: string, command: unknown): FleetRegistryMetadataClaim {
  return boundary(() => {
    const raw = losslessText(baseRegistryRaw);
    const base = parseFleetRegistryV2(raw);
    const admitted = createFleetJournalRecord(ownedCommand(command)).command;
    let workspaceId: string;
    if (admitted.kind === "remote" && (admitted.action === "suspend" || admitted.action === "retain" || admitted.action === "provision")) workspaceId = admitted.workspaceIds[0]!;
    else if (admitted.kind === "maintenance" && (admitted.action === "users" || admitted.action === "providers")) workspaceId = admitted.workspaceId;
    else throw unsupportedSentinel;
    const targets = Object.values(base.workspaces);
    const target = targets.find((row) => row.reservation.workspaceId === workspaceId);
    if (admitted.hostId !== base.hostId || admitted.generation !== base.generation || admitted.expectedRevision !== base.revision
      || base.revision > Number.MAX_SAFE_INTEGER - 2 || base.recoveryRequiredJobId !== null || targets.some((row) => row.activeJobId !== null)
      ) throw conflictSentinel;
    const claimed = parseFleetRegistryV2(raw);
    claimed.revision = base.revision + 1;
    claimed.recoveryRequiredJobId = admitted.operationId;
    if (admitted.kind === "remote" && admitted.action === "provision") {
      const slug = admitted.workspaceSlug, reservations = [...targets.map(row => row.reservation), ...base.tombstones.map(row => row.reservation)];
      const layout = fleetLayout(), unixUser = fleetUser(slug), home = workspaceHome(layout, slug), dataDir = workspaceDataDir(layout, slug);
      if (reservations.some(row => row.workspaceId === workspaceId || row.slug === slug || row.unixUser === unixUser || row.home === home || row.dataDir === dataDir)) throw conflictSentinel;
      const identities = new Set(reservations.flatMap(row => [row.uid, row.gid]));
      const ports = new Set(reservations.flatMap(row => [row.port, row.webhookPort]));
      let uid = base.nextUid, port = base.nextPort;
      while (identities.has(uid) && uid < 4294967295) uid++;
      while ((ports.has(port) || ports.has(port + 1)) && port <= 65535) port += FLEET_PORT_STRIDE;
      if (uid < 1000 || uid > 4294967294 || port > 65535 - FLEET_PORT_STRIDE + 1) throw conflictSentinel;
      const reservation = { workspaceId, slug, unixUser, uid, gid: uid, home, dataDir, port, webhookPort: port + 1 };
      claimed.nextUid = uid + 1; claimed.nextPort = port + FLEET_PORT_STRIDE;
      claimed.workspaces[slug] = { slug, host: `${slug}.${base.domain}`, port, webhookPort: port + 1, status: "provisioning", createdAt: admitted.createdAt,
        accountCreated: false, reservation, currentRelease: null, previousRelease: null, activeJobId: admitted.operationId };
    } else {
      if (!target || (target.status !== "running" && target.status !== "suspended")) throw conflictSentinel;
      claimed.workspaces[target.slug]!.activeJobId = admitted.operationId;
    }
    const text = registryText(claimed);
    const registry = parseFleetRegistryV2(text);
    for (const row of targets) assertSameReservation(row.reservation, registry.workspaces[row.slug]!.reservation);
    const bytes = new Uint8Array(Buffer.from(text, "utf8"));
    return { registry, bytes,
      base: { revision: base.revision, sha256: createHash("sha256").update(raw, "utf8").digest("hex") },
      claim: { revision: registry.revision, sha256: createHash("sha256").update(bytes).digest("hex") } };
  });
}

export function createFleetRegistryPendingRecoveryClaim(baseRegistryRaw: string, sourceCommand: unknown, recoveryCommand: unknown): FleetRegistryMetadataClaim {
  return boundary(() => {
    const raw = losslessText(baseRegistryRaw), base = parseFleetRegistryV2(raw);
    const source = createFleetJournalRecord(ownedCommand(sourceCommand)).command;
    const recovery = createFleetJournalRecord(ownedCommand(recoveryCommand)).command;
    if (source.kind !== "remote" || source.action !== "provision" || source.expectedRevision !== 1
      || recovery.kind !== "remote" || recovery.action !== "recover" || !recovery.sourceObservationSha256
      || recovery.sourceOperationId !== source.operationId || recovery.expectedRevision !== 2 || base.revision !== 2
      || recovery.workspaceIds.length !== 1 || recovery.workspaceIds[0] !== source.workspaceIds[0]
      || source.hostId !== base.hostId || recovery.hostId !== base.hostId || source.generation !== base.generation || recovery.generation !== base.generation
      || base.recoveryRequiredJobId !== source.operationId || Object.keys(base.workspaces).length !== 1 || base.tombstones.length !== 0) throw conflictSentinel;
    const row = base.workspaces[source.workspaceSlug];
    if (!row || row.reservation.workspaceId !== source.workspaceIds[0] || row.activeJobId !== source.operationId || row.status !== "provisioning"
      || row.accountCreated !== false || row.createdAt !== source.createdAt || row.currentRelease !== null || row.previousRelease !== null) throw conflictSentinel;
    const claimed = parseFleetRegistryV2(raw);
    claimed.revision = 3;
    claimed.recoveryRequiredJobId = recovery.operationId;
    claimed.workspaces[source.workspaceSlug]!.activeJobId = recovery.operationId;
    const bytes = new Uint8Array(Buffer.from(registryText(claimed), "utf8")), registry = parseFleetRegistryV2(Buffer.from(bytes).toString("utf8"));
    assertSameReservation(row.reservation, registry.workspaces[source.workspaceSlug]!.reservation);
    return { registry, bytes, base: { revision: 2, sha256: createHash("sha256").update(raw, "utf8").digest("hex") },
      claim: { revision: 3, sha256: createHash("sha256").update(bytes).digest("hex") } };
  });
}
