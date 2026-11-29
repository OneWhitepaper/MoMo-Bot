import { posix } from "node:path";
import { assertDomain, assertSlug, assertUnixUser, fleetLayout, fleetUser, workspaceDataDir, workspaceHome, type FleetWorkspace } from "./fleet.ts";

export interface FleetReservation {
  workspaceId: string;
  slug: string;
  unixUser: string;
  uid: number;
  gid: number;
  home: string;
  dataDir: string;
  port: number;
  webhookPort: number;
}

export interface FleetRegistryRelease {
  version: string;
  sourceCommit: string;
  buildId: string;
  architecture: "arm64" | "x64";
  url: string;
  sha256: string;
  bytes: number;
  dataSchema: number;
  readableSchemas: number[];
}

export interface FleetRegistryWorkspace extends FleetWorkspace {
  reservation: FleetReservation;
  currentRelease: FleetRegistryRelease | null;
  previousRelease: FleetRegistryRelease | null;
  activeJobId: string | null;
}

export interface FleetRegistryV2 {
  version: 2;
  revision: number;
  hostId: string;
  generation: string;
  recoveryRequiredJobId: string | null;
  domain: string;
  nextPort: number;
  nextUid: number;
  operator?: string;
  workspaces: Record<string, FleetRegistryWorkspace>;
  tombstones: Array<{ reservation: FleetReservation; purgedAt: string; jobId: string }>;
}

export interface FleetRegistryAccount {
  name: string;
  uid: number;
  gid: number;
  home: string;
}

export interface FleetRegistryImportInput {
  raw: string;
  hostId: string;
  generation: string;
  workspaceIds: Record<string, string>;
  accounts: FleetRegistryAccount[];
  nextUid: number;
}

export type FleetRegistryImportIssue = "workspace_unmapped" | "account_missing" | "account_home_mismatch" | "numeric_identity_conflict";

export interface FleetRegistryImportEntry {
  slug: string;
  workspaceId: string | null;
  unixUser: string;
  home: string;
  dataDir: string;
  port: number;
  webhookPort: number;
  status: FleetWorkspace["status"];
  createdAt: string;
  accountCreated: boolean | null;
  account: { uid: number; gid: number; home: string } | null;
  issues: FleetRegistryImportIssue[];
}

export type FleetRegistryImportResult =
  | { status: "ready"; registry: FleetRegistryV2; report: FleetRegistryImportEntry[] }
  | { status: "blocked"; registry: null; report: FleetRegistryImportEntry[] };

export class FleetRegistryImportBlockedError extends Error {
  readonly report: FleetRegistryImportEntry[];
  constructor(report: FleetRegistryImportEntry[]) {
    super("Fleet registry import blocked");
    this.name = "FleetRegistryImportBlockedError";
    this.report = report.map((row) => ({ ...row, account: row.account ? { ...row.account } : null, issues: [...row.issues] }));
  }
}

const maximumEntries = 10000;
const maximumUid = 4294967294;
const layout = fleetLayout();
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const semverPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const workspaceFields = ["slug", "host", "port", "webhookPort", "status", "createdAt"];
const reservationFields = ["workspaceId", "slug", "unixUser", "uid", "gid", "home", "dataDir", "port", "webhookPort"] as const;

function invalid(): never { throw new Error("Invalid fleet registry input"); }

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid();
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== "string" || !descriptor.enumerable || !("value" in descriptor)) invalid();
  }
  return value as Record<string, unknown>;
}

function shape(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  const record = object(value);
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !Object.hasOwn(record, key)) || Object.keys(record).some((key) => !allowed.has(key))) invalid();
  return record;
}

function array(value: unknown, maximum: number, minimum = 0): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid();
  const length = integer(Object.getOwnPropertyDescriptor(value, "length")?.value, minimum, maximum);
  const keys = Reflect.ownKeys(value);
  if (keys.length !== length + 1) invalid();
  const result: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) invalid();
    result[index] = descriptor.value;
  }
  return result;
}

function integer(value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) invalid();
  return value;
}

function text(value: unknown, maximum = 4096): string {
  if (typeof value !== "string" || !value || value.length > maximum) invalid();
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) invalid();
  }
  return value;
}

function uuid(value: unknown): string {
  const result = text(value, 36);
  if (!uuidPattern.test(result)) invalid();
  return result;
}

function nullableUuid(value: unknown): string | null { return value === null ? null : uuid(value); }

function timestamp(value: unknown): string {
  const result = text(value, 24);
  if (!/^(?:19[7-9][0-9]|[2-9][0-9]{3})-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(result)) invalid();
  const parsed = new Date(result);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== result) invalid();
  return result;
}

function slug(value: unknown): string {
  const result = text(value, 31);
  try { assertSlug(result); } catch { invalid(); }
  return result;
}

function domain(value: unknown): string {
  const result = text(value, 253);
  try { assertDomain(result); } catch { invalid(); }
  return result;
}

function unixUser(value: unknown): string {
  const result = text(value, 32);
  try { assertUnixUser(result); } catch { invalid(); }
  return result;
}

function path(value: unknown): string {
  const result = text(value);
  if (!result.startsWith("/") || posix.normalize(result) !== result) invalid();
  return result;
}

function rawObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > 8 * 1024 * 1024) invalid();
  let cursor = 0;
  const whitespace = () => { while (cursor < raw.length && /[\t\n\r ]/.test(raw[cursor]!)) cursor++; };
  const string = (): string => {
    const start = cursor++;
    while (cursor < raw.length) {
      const char = raw[cursor++]!;
      if (char === '"') {
        try { return JSON.parse(raw.slice(start, cursor)) as string; } catch { invalid(); }
      }
      if (char === "\\") cursor++;
    }
    invalid();
  };
  const value = (depth: number): void => {
    whitespace();
    const char = raw[cursor];
    if (char === "{" || char === "[") {
      if (depth >= 32) invalid();
      cursor++;
      whitespace();
      const closing = char === "{" ? "}" : "]";
      if (raw[cursor] === closing) { cursor++; return; }
      const keys = new Set<string>();
      for (;;) {
        if (char === "{") {
          if (raw[cursor] !== '"') invalid();
          const key = string();
          if (keys.has(key)) invalid();
          keys.add(key);
          whitespace();
          if (raw[cursor++] !== ":") invalid();
        }
        value(depth + 1);
        whitespace();
        if (raw[cursor] === closing) { cursor++; return; }
        if (raw[cursor++] !== ",") invalid();
        whitespace();
      }
    }
    if (char === '"') { string(); return; }
    const start = cursor;
    while (cursor < raw.length && !/[\t\n\r ,}\]]/.test(raw[cursor]!)) cursor++;
    if (!/^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)$/.test(raw.slice(start, cursor))) invalid();
  };
  value(0);
  whitespace();
  if (cursor !== raw.length) invalid();
  try { return object(JSON.parse(raw)); } catch { invalid(); }
}

function mapEntries(value: unknown): Array<[string, unknown]> {
  const entries = Object.entries(object(value));
  if (entries.length > maximumEntries) invalid();
  return entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

function legacyWorkspace(value: unknown, key: string, registryDomain: string, extended = false): FleetWorkspace {
  const record = shape(value, extended ? [...workspaceFields, "reservation", "currentRelease", "previousRelease", "activeJobId"] : workspaceFields, ["accountCreated"]);
  const name = slug(record.slug);
  const host = text(record.host, 285);
  if (name !== key || host !== `${name}.${registryDomain}`) invalid();
  const port = integer(record.port, 1024, 65535);
  const webhookPort = integer(record.webhookPort, 1024, 65535);
  if (port === webhookPort) invalid();
  if (!["running", "suspended", "provisioning", "error", "retained"].includes(record.status as string)) invalid();
  if (Object.hasOwn(record, "accountCreated") && typeof record.accountCreated !== "boolean") invalid();
  return {
    slug: name, host, port, webhookPort, status: record.status as FleetWorkspace["status"], createdAt: timestamp(record.createdAt),
    ...(Object.hasOwn(record, "accountCreated") ? { accountCreated: record.accountCreated as boolean } : {}),
  };
}

function reservation(value: unknown): FleetReservation {
  const record = shape(value, reservationFields);
  const name = slug(record.slug);
  const user = unixUser(record.unixUser);
  const home = path(record.home);
  const dataDir = path(record.dataDir);
  if (user !== fleetUser(name) || home !== workspaceHome(layout, name) || dataDir !== workspaceDataDir(layout, name)) invalid();
  const port = integer(record.port, 1024, 65535);
  const webhookPort = integer(record.webhookPort, 1024, 65535);
  if (port === webhookPort) invalid();
  return { workspaceId: uuid(record.workspaceId), slug: name, unixUser: user, uid: integer(record.uid, 1, maximumUid), gid: integer(record.gid, 1, maximumUid), home, dataDir, port, webhookPort };
}

function release(value: unknown): FleetRegistryRelease | null {
  if (value === null) return null;
  const record = shape(value, ["version", "sourceCommit", "buildId", "architecture", "url", "sha256", "bytes", "dataSchema", "readableSchemas"]);
  const version = text(record.version, 128);
  const sourceCommit = text(record.sourceCommit, 40);
  const buildId = text(record.buildId, 128);
  const digest = text(record.sha256, 64);
  if (!semverPattern.test(version) || !/^[0-9a-f]{40}$/.test(sourceCommit) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(buildId) || !/^[0-9a-f]{64}$/.test(digest)) invalid();
  if (record.architecture !== "arm64" && record.architecture !== "x64") invalid();
  const address = text(record.url, 2048);
  try {
    const parsed = new URL(address);
    if (!address.startsWith("https://") || /[\s?#\\]/.test(address) || parsed.protocol !== "https:" || parsed.username || parsed.password || !parsed.hostname) invalid();
    if (decodeURIComponent(parsed.pathname).split("/").some((segment) => segment.toLowerCase() === "latest")) invalid();
  } catch { invalid(); }
  const dataSchema = integer(record.dataSchema, 1);
  const readableSchemas = array(record.readableSchemas, 64, 1).map((schema) => integer(schema, 1));
  if (new Set(readableSchemas).size !== readableSchemas.length || !readableSchemas.includes(dataSchema)) invalid();
  return { version, sourceCommit, buildId, architecture: record.architecture, url: address, sha256: digest,
    bytes: integer(record.bytes, 1), dataSchema, readableSchemas };
}

function unique(values: readonly (string | number)[]): void {
  if (new Set(values).size !== values.length) invalid();
}

function uniqueActive(reservations: FleetReservation[]): void {
  for (const field of ["workspaceId", "slug", "unixUser", "home", "dataDir", "uid", "gid"] as const) unique(reservations.map((row) => row[field]));
  unique(reservations.flatMap((row) => [row.port, row.webhookPort]));
}

export function parseFleetRegistryV2(raw: string): FleetRegistryV2 {
  const record = shape(rawObject(raw), ["version", "revision", "hostId", "generation", "recoveryRequiredJobId", "domain", "nextPort", "nextUid", "workspaces", "tombstones"], ["operator"]);
  if (record.version !== 2) invalid();
  const registryDomain = domain(record.domain);
  const workspaces: Record<string, FleetRegistryWorkspace> = Object.create(null);
  for (const [key, value] of mapEntries(record.workspaces)) {
    const base = legacyWorkspace(value, key, registryDomain, true);
    const row = object(value);
    const identity = reservation(row.reservation);
    if (identity.slug !== base.slug || identity.port !== base.port || identity.webhookPort !== base.webhookPort) invalid();
    workspaces[key] = { ...base, reservation: identity, currentRelease: release(row.currentRelease), previousRelease: release(row.previousRelease), activeJobId: nullableUuid(row.activeJobId) };
  }
  uniqueActive(Object.values(workspaces).map((row) => row.reservation));
  const tombstones = array(record.tombstones, maximumEntries).map((value) => {
    const row = shape(value, ["reservation", "purgedAt", "jobId"]);
    return { reservation: reservation(row.reservation), purgedAt: timestamp(row.purgedAt), jobId: uuid(row.jobId) };
  });
  unique([...Object.values(workspaces).map((row) => row.reservation.workspaceId), ...tombstones.map((row) => row.reservation.workspaceId)]);
  return {
    version: 2, revision: integer(record.revision, 1), hostId: uuid(record.hostId), generation: uuid(record.generation),
    recoveryRequiredJobId: nullableUuid(record.recoveryRequiredJobId), domain: registryDomain,
    nextPort: integer(record.nextPort, 1024, 65536), nextUid: integer(record.nextUid, 1, maximumUid + 1),
    ...(Object.hasOwn(record, "operator") ? { operator: unixUser(record.operator) } : {}), workspaces, tombstones,
  };
}

export function inspectFleetRegistryImport(input: FleetRegistryImportInput): FleetRegistryImportResult {
  const parameters = shape(input, ["raw", "hostId", "generation", "workspaceIds", "accounts", "nextUid"]);
  const selectedHost = uuid(parameters.hostId);
  const selectedGeneration = uuid(parameters.generation);
  const nextUid = integer(parameters.nextUid, 1, maximumUid + 1);
  const record = shape(rawObject(parameters.raw), ["version", "domain", "nextPort", "workspaces"], ["operator"]);
  if (record.version !== 1) invalid();
  const registryDomain = domain(record.domain);
  const nextPort = integer(record.nextPort, 1024, 65536);
  const operator = Object.hasOwn(record, "operator") ? unixUser(record.operator) : undefined;
  const legacy = mapEntries(record.workspaces).map(([key, value]) => legacyWorkspace(value, key, registryDomain));
  unique(legacy.flatMap((row) => [row.port, row.webhookPort]));
  const legacySlugs = new Set(legacy.map((row) => row.slug));
  const mapping = new Map(mapEntries(parameters.workspaceIds).map(([key, value]) => {
    if (!legacySlugs.has(key)) invalid();
    return [key, uuid(value)] as const;
  }));
  unique([...mapping.values()]);
  const accounts = array(parameters.accounts, maximumEntries).map((value) => {
    const row = shape(value, ["name", "uid", "gid", "home"]);
    return { name: unixUser(row.name), uid: integer(row.uid, 1, maximumUid), gid: integer(row.gid, 1, maximumUid), home: path(row.home) };
  });
  unique(accounts.map((row) => row.name));
  unique(accounts.map((row) => row.uid));
  const byName = new Map(accounts.map((row) => [row.name, row]));
  const gidCounts = new Map<number, number>();
  for (const row of accounts) gidCounts.set(row.gid, (gidCounts.get(row.gid) ?? 0) + 1);
  const report: FleetRegistryImportEntry[] = legacy.map((row) => {
    const user = fleetUser(row.slug);
    const home = workspaceHome(layout, row.slug);
    const account = byName.get(user);
    const issues: FleetRegistryImportIssue[] = [];
    const workspaceId = mapping.get(row.slug) ?? null;
    if (workspaceId === null) issues.push("workspace_unmapped");
    if (!account) issues.push("account_missing");
    if (account && account.home !== home) issues.push("account_home_mismatch");
    if (account && gidCounts.get(account.gid)! > 1) issues.push("numeric_identity_conflict");
    return { slug: row.slug, workspaceId, unixUser: user, home, dataDir: workspaceDataDir(layout, row.slug), port: row.port, webhookPort: row.webhookPort,
      status: row.status, createdAt: row.createdAt, accountCreated: row.accountCreated ?? null,
      account: account ? { uid: account.uid, gid: account.gid, home: account.home } : null, issues };
  });
  if (report.some((row) => row.issues.length > 0)) return { status: "blocked", registry: null, report };
  const workspaces: Record<string, FleetRegistryWorkspace> = Object.create(null);
  for (const row of legacy) {
    const account = byName.get(fleetUser(row.slug))!;
    const identity: FleetReservation = { workspaceId: mapping.get(row.slug)!, slug: row.slug, unixUser: account.name,
      uid: account.uid, gid: account.gid, home: account.home, dataDir: workspaceDataDir(layout, row.slug), port: row.port, webhookPort: row.webhookPort };
    workspaces[row.slug] = { ...row, reservation: identity, currentRelease: null, previousRelease: null, activeJobId: null };
  }
  return { status: "ready", registry: { version: 2, revision: 1, hostId: selectedHost, generation: selectedGeneration,
    recoveryRequiredJobId: null, domain: registryDomain, nextPort, nextUid, ...(operator === undefined ? {} : { operator }), workspaces, tombstones: [] }, report };
}

export function migrateFleetRegistry(input: FleetRegistryImportInput): FleetRegistryV2 {
  const result = inspectFleetRegistryImport(input);
  if (result.status === "blocked") throw new FleetRegistryImportBlockedError(result.report);
  return result.registry;
}

export function assertSameReservation(a: FleetReservation, b: FleetReservation): void {
  for (const field of reservationFields) if (a[field] !== b[field]) throw new Error("Fleet reservation identity conflict");
}
