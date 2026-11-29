import type { ModelCatalog } from "./runtime.ts";

export type CloudHomeOwnership =
  | { role: "home"; ownerUserId: string }
  | { role: "team"; organizationId: string; teamId: string };

export type CloudHomeSummary = {
  machineId: string;
  role: "home" | "team";
  publicOrigin: string;
  organizationId: string | null;
  state: "registered" | "active" | "revoked";
  generation: number;
  models: "unconfigured" | "pending" | "ready" | "unavailable";
};

export type CloudHomeRegister = CloudHomeOwnership & {
  machineId: string;
  publicOrigin: string;
  machineToken: string;
  bootstrapSecret: string;
};

export type CloudHomeStatus = CloudHomeSummary & { modelEpoch: number };

export type CloudHomeSelfIdentity = {
  machineId: string; role: "home" | "team"; publicOrigin: string; teamId: string | null;
};

export type CloudHomeModelSnapshot = CloudHomeSelfIdentity & {
  version: 1; bindingId: string; generation: number; accessEpoch: number; modelEpoch: number;
  issuedAt: number; expiresAt: number;
  models: { status: "unconfigured" | "wallet_inactive" | "pending" | "unavailable" }
    | { status: "ready"; catalog: ModelCatalog; token: string; tokenExpiresAt: number };
};

export type CloudHomeRoster = {
  version: 1; bindingId: string; generation: number; accessEpoch: number; modelEpoch: number;
  members: Record<string, { role: "owner" | "admin" | "member"; membershipVersion: number } | null>;
};

/** A signed user grant is distinct from the machine's identity and model leases. */
export type EnrolledCloudPairing = {
  bindingId: string;
  generation: number;
  accessEpoch: number;
  userId: string;
  membershipVersion: number | null;
};

export type CloudHomePairingGrant = {
  cloudContractVersion: 1;
  origin: string;
  code: string;
  expiresAt: number;
};
