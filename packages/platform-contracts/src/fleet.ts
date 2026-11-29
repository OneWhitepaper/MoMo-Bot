export const fleetClaimPath = "/api/platform/v1/internal/fleet/claim";
export const fleetEventsPath = "/api/platform/v1/internal/fleet/events";
export const fleetHostToken = /^momo_fleet_host_[A-Za-z0-9_-]{43}$/u;

export type FleetAction = "provision" | "suspend" | "resume" | "retain" | "purge" | "upgrade" | "recover" | "rollback";
export type FleetAccountAction = Extract<FleetAction, "suspend" | "resume" | "retain" | "purge">;
export type FleetJobStatus = "queued" | "running" | "recovering" | "succeeded" | "failed" | "cancelled";

export interface FleetRelease {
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

export interface FleetJobSummary {
  id: string;
  hostId: string;
  workspaceIds: string[];
  action: FleetAction;
  status: FleetJobStatus;
  currentWorkspaceId: string | null;
  phase: string;
  errorCode: string | null;
  canRecover: boolean;
  pendingRecovery?: { expectedRevision: 2; sourceObservationSha256: string };
  canRollback: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface FleetHostSummary {
  id: string;
  name: string;
  architecture: "arm64" | "x64";
  status: "unavailable" | "revoked";
  lastSeenAt: string | null;
  assignedWorkspaceCount: number;
}

export interface FleetRegistrationTarget {
  workspace: { id: string; organizationId: string; organizationName: string; name: string; status: import("./index.ts").WorkspaceStatus };
  host: { id: string; name: string; registryRevision: number };
  allowedActions: FleetAccountAction[];
}

/** Selects an active operation, else the workspace's oldest queued registration, else its newest registration. Batch status and time describe the whole batch; this is not a host queue position. */
export type FleetWorkspaceOperation = { action: FleetAction; status: FleetJobStatus; updatedAt: string } & (
  { scope: "workspace"; phase: string; errorCode: string | null } | { scope: "batch" }
);
