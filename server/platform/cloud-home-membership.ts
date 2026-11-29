import type { CloudHomeModelSnapshot, CloudHomeRoster, CloudHomeSelfIdentity, EnrolledCloudPairing } from "../../packages/platform-contracts/src/cloud-home.ts";
import { enrolledCloudPairingSchema } from "../../shared/cloud-home-pairing.ts";
import type { TeamRole } from "../cloud-team.ts";
import type { CloudSessionSubject, SessionRegistry } from "../sessions.ts";

export interface CloudHomeMembershipOptions {
  sessions: Pick<SessionRegistry, "configureCloudEnrollment" | "cloudSubjects" | "clearLegacyCloudSessions" | "fenceCloudSessions" | "reconcileCloudSubject" | "revokeCloudSessions">;
  identity: CloudHomeSelfIdentity;
  checkRoster(input: { subjects: string[]; generation: number; accessEpoch: number }): Promise<CloudHomeRoster>;
  now?: () => number;
}

export interface CloudHomeMembership {
  accept(snapshot: CloudHomeModelSnapshot): Promise<boolean>;
  authorize(claim: EnrolledCloudPairing, role?: TeamRole): Promise<boolean>;
  invalidate(reason: "revoked" | "expired"): void;
  close(): void;
}

export async function fetchCloudHomeRoster(options: { platformOrigin: string; machineToken: string; identity: CloudHomeSelfIdentity; fetchImpl?: typeof fetch }, input: { subjects: string[]; generation: number; accessEpoch: number }): Promise<CloudHomeRoster> {
  const response = await (options.fetchImpl ?? fetch)(`${options.platformOrigin}/api/cloud/momo/v1/self/roster`, {
    method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${options.machineToken}`, "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ ...options.identity, ...input }),
  });
  if (response.status !== 200 || !/^application\/json\b/i.test(response.headers.get("content-type") ?? "") || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Cloud membership is unavailable");
  }
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 32_768) throw new Error("Cloud membership response exceeds its limit");
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as CloudHomeRoster;
  } finally { await reader.cancel().catch(() => {}); }
}

const claimKey = (claim: EnrolledCloudPairing, role?: TeamRole) => JSON.stringify([claim.bindingId, claim.generation, claim.accessEpoch, claim.userId, claim.membershipVersion, role ?? null]);
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

export function createCloudHomeMembership(options: CloudHomeMembershipOptions): CloudHomeMembership {
  const { sessions, identity } = options, now = options.now ?? Date.now;
  let snapshot: CloudHomeModelSnapshot | undefined, revision = 0, revoked = false, expired = false, closed = false, sweeping = false;
  const proven = new Set<string>();

  function matches(claim: EnrolledCloudPairing, role?: TeamRole): boolean {
    return Boolean(!closed && !revoked && snapshot && claim.bindingId === snapshot.bindingId && claim.generation === snapshot.generation && claim.accessEpoch === snapshot.accessEpoch &&
      (identity.role === "team" ? claim.membershipVersion !== null && role !== undefined : claim.membershipVersion === null && role === undefined));
  }

  function fresh(): boolean { return Boolean(!closed && !revoked && !expired && !sweeping && snapshot && snapshot.expiresAt > now()); }

  function rosterValid(roster: CloudHomeRoster, lease: CloudHomeModelSnapshot, subjects: string[]): boolean {
    if (!roster || roster.version !== 1 || roster.bindingId !== lease.bindingId || roster.generation !== lease.generation || roster.accessEpoch !== lease.accessEpoch ||
      !roster.members || typeof roster.members !== "object" || Array.isArray(roster.members) || Object.keys(roster.members).length !== subjects.length) return false;
    return subjects.every(id => {
      if (!Object.hasOwn(roster.members, id)) return false;
      const member = roster.members[id];
      return member === null || Boolean(member && ["owner", "admin", "member"].includes(member.role) && positive(member.membershipVersion));
    });
  }

  async function authorize(claim: EnrolledCloudPairing, role?: TeamRole): Promise<boolean> {
    if (!enrolledCloudPairingSchema.safeParse(claim).success || !fresh() || !matches(claim, role)) return false;
    const lease = snapshot!, checking = revision;
    if (identity.role === "team") {
      let roster: CloudHomeRoster;
      try { roster = await options.checkRoster({ subjects: [claim.userId], generation: lease.generation, accessEpoch: lease.accessEpoch }); } catch { return false; }
      if (checking !== revision || !fresh() || !matches(claim, role) || !rosterValid(roster, lease, [claim.userId])) return false;
      const member = roster.members[claim.userId];
      if (!member || member.role !== role || member.membershipVersion !== claim.membershipVersion) {
        for (const subject of sessions.cloudSubjects()) {
          if (subject.claim.bindingId !== lease.bindingId || subject.claim.userId !== claim.userId || (member && subject.role === member.role && subject.claim.membershipVersion === member.membershipVersion)) continue;
          proven.delete(claimKey(subject.claim, subject.role));
          sessions.reconcileCloudSubject(subject, lease.accessEpoch, false);
        }
        return false;
      }
    }
    proven.add(claimKey(claim, role));
    return true;
  }

  sessions.configureCloudEnrollment({ authorize, allows: (claim, role) => matches(claim, role) && proven.has(claimKey(claim, role)), renewable: (claim, role) => fresh() && matches(claim, role) && proven.has(claimKey(claim, role)) });

  function validLease(next: CloudHomeModelSnapshot): boolean {
    const clock = now();
    return Boolean(next && next.version === 1 && next.machineId === identity.machineId && next.role === identity.role && next.publicOrigin === identity.publicOrigin && next.teamId === identity.teamId &&
      enrolledCloudPairingSchema.shape.bindingId.safeParse(next.bindingId).success && positive(next.generation) && positive(next.accessEpoch) && positive(next.modelEpoch) &&
      Number.isSafeInteger(next.issuedAt) && Number.isSafeInteger(next.expiresAt) && next.issuedAt <= clock + 5_000 && next.expiresAt > clock && next.expiresAt > next.issuedAt && next.expiresAt - next.issuedAt <= 60_000 &&
      (!snapshot || (next.bindingId === snapshot.bindingId && next.generation >= snapshot.generation && next.accessEpoch >= snapshot.accessEpoch && next.modelEpoch >= snapshot.modelEpoch && next.issuedAt >= snapshot.issuedAt)));
  }

  async function accept(next: CloudHomeModelSnapshot): Promise<boolean> {
    if (closed || revoked || !validLease(next)) return false;
    const previous = snapshot, checking = ++revision;
    snapshot = structuredClone(next);
    const lease = snapshot;
    expired = false;
    sweeping = true;
    if (!previous) sessions.clearLegacyCloudSessions();
    if (!previous || previous.accessEpoch !== lease.accessEpoch || previous.generation !== lease.generation) {
      proven.clear();
      sessions.fenceCloudSessions(lease.bindingId);
    }
    const subjects = sessions.cloudSubjects(), roster = new Map<string, { role: TeamRole; membershipVersion: number } | null>();
    const eligible = (subject: CloudSessionSubject) => subject.claim.bindingId === lease.bindingId && subject.claim.generation === lease.generation;
    const ids = [...new Set(subjects.filter(eligible).map(subject => subject.claim.userId))];
    if (identity.role === "team") {
      for (let offset = 0; offset < ids.length; offset += 50) {
        const batch = ids.slice(offset, offset + 50);
        let answer: CloudHomeRoster;
        try { answer = await options.checkRoster({ subjects: batch, generation: lease.generation, accessEpoch: lease.accessEpoch }); } catch {
          if (checking === revision) sweeping = false;
          return false;
        }
        if (checking !== revision || closed || revoked || !rosterValid(answer, lease, batch)) {
          if (checking === revision) sweeping = false;
          return false;
        }
        for (const id of batch) roster.set(id, answer.members[id]!);
      }
    }
    if (checking !== revision || closed || revoked || lease.expiresAt <= now()) { if (checking === revision) sweeping = false; return false; }
    for (const subject of subjects) {
      const member = roster.get(subject.claim.userId);
      const allowed = eligible(subject) && (identity.role === "home" ? subject.claim.membershipVersion === null && subject.role === undefined : Boolean(member && member.role === subject.role && member.membershipVersion === subject.claim.membershipVersion));
      if (allowed) proven.add(claimKey({ ...subject.claim, accessEpoch: lease.accessEpoch }, subject.role));
      sessions.reconcileCloudSubject(subject, lease.accessEpoch, allowed);
    }
    sweeping = false;
    return true;
  }

  function invalidate(reason: "revoked" | "expired"): void {
    revision++;
    sweeping = false;
    expired = true;
    if (reason === "revoked") { revoked = true; proven.clear(); sessions.revokeCloudSessions(snapshot?.bindingId); }
  }

  return { accept, authorize, invalidate, close() { if (closed) return; invalidate("expired"); closed = true; proven.clear(); if (snapshot) sessions.fenceCloudSessions(snapshot.bindingId); } };
}
