import { verify, type KeyObject } from "node:crypto";

export type FixtureRevocationScope = { backupSetId: string; archiveSha256: string; authorityId: string; epoch: string; afterWatermark: string; throughWatermark: string };
type Receipt = { watermark: string; auditId: string; actorId: string };
export type FixtureRevocation = Receipt & (
  { kind: "organization_member_removed"; organizationId: string; userId: string; authorizationVersion: number }
  | { kind: "installation_revoked"; installationId: string }
);
export type FixtureRevocationJournal = FixtureRevocationScope & { kind: "momo-fixture-revocations"; version: 1; events: FixtureRevocation[] };
type Reason = "invalid_journal" | "invalid_signature" | "scope_mismatch" | "checkpoint_mismatch" | "incomplete_journal";

const isUuid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const isWatermark = (value: unknown): value is string => typeof value === "string" && /^(?:0|[1-9][0-9]{0,39})$/u.test(value);

function hasExactKeys<K extends string>(value: unknown, keys: readonly K[]): value is Record<K, unknown> {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function readEvent(value: unknown): FixtureRevocation | undefined {
  if (typeof value !== "object" || value === null || !("kind" in value)) return;
  const identity = ["kind", "watermark", "auditId", "actorId"] as const;
  if (value.kind === "organization_member_removed" && hasExactKeys(value, [...identity, "organizationId", "userId", "authorizationVersion"])) {
    const { watermark, auditId, actorId, organizationId, userId, authorizationVersion } = value;
    if (isWatermark(watermark) && isUuid(auditId) && isUuid(actorId) && isUuid(organizationId) && isUuid(userId)
      && typeof authorizationVersion === "number" && Number.isInteger(authorizationVersion) && authorizationVersion > 0 && authorizationVersion <= 2_147_483_647) {
      return { kind: value.kind, watermark, auditId, actorId, organizationId, userId, authorizationVersion };
    }
  }
  if (value.kind === "installation_revoked" && hasExactKeys(value, [...identity, "installationId"])) {
    const { watermark, auditId, actorId, installationId } = value;
    if (isWatermark(watermark) && isUuid(auditId) && isUuid(actorId) && isUuid(installationId)) return { kind: value.kind, watermark, auditId, actorId, installationId };
  }
}

/** A trusted fixture key and independently supplied head bind the record; the caller still controls all service admission. */
export function validateFixtureRevocations(payload: Buffer, signature: Buffer, trust: FixtureRevocationScope & { publicKey: KeyObject }) {
  const deny = (reason: Reason) => ({ status: "operator_required", reason, admission: "closed" } as const);
  if (!payload.length || payload.length > 65_536) return deny("invalid_journal");
  if (signature.length !== 64 || trust.publicKey.type !== "public" || trust.publicKey.asymmetricKeyType !== "ed25519"
    || !verify(null, payload, trust.publicKey, signature)) return deny("invalid_signature");
  let input: unknown;
  try { input = JSON.parse(payload.toString("utf8")); }
  catch { return deny("invalid_journal"); }
  if (!hasExactKeys(input, ["kind", "version", "backupSetId", "archiveSha256", "authorityId", "epoch", "afterWatermark", "throughWatermark", "events"])
    || input.kind !== "momo-fixture-revocations" || input.version !== 1 || !payload.equals(Buffer.from(JSON.stringify(input)))
    || !isUuid(input.backupSetId) || !isUuid(input.authorityId) || !isUuid(input.epoch) || !isDigest(input.archiveSha256)
    || !isWatermark(input.afterWatermark) || !isWatermark(input.throughWatermark) || !Array.isArray(input.events) || input.events.length > 128) return deny("invalid_journal");
  if (input.backupSetId !== trust.backupSetId || input.archiveSha256 !== trust.archiveSha256 || input.authorityId !== trust.authorityId || input.epoch !== trust.epoch) return deny("scope_mismatch");
  if (input.afterWatermark !== trust.afterWatermark || input.throughWatermark !== trust.throughWatermark) return deny("checkpoint_mismatch");
  const first = BigInt(input.afterWatermark), last = BigInt(input.throughWatermark);
  if (last < first || last - first !== BigInt(input.events.length)) return deny("incomplete_journal");
  const events: FixtureRevocation[] = [], auditIds = new Set<string>(), targets = new Set<string>();
  for (const item of input.events) {
    const event = readEvent(item);
    if (!event) return deny("invalid_journal");
    const target = event.kind === "organization_member_removed" ? `${event.organizationId}/${event.userId}` : event.installationId;
    if (BigInt(event.watermark) !== first + BigInt(events.length + 1) || auditIds.has(event.auditId) || targets.has(target)) return deny("incomplete_journal");
    auditIds.add(event.auditId); targets.add(target); events.push(event);
  }
  return { status: "ready_for_fixture_replay", admission: "closed", events } as const;
}
