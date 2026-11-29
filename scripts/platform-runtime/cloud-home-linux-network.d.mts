export interface CloudLinuxNetworkConfig {
  version: number;
  owner: string;
  vmOwner: string;
  edgePort: number;
}
export interface CloudLinuxNetworkPlan {
  schemaVersion: number;
  owner: string;
  guest: string;
  controlDirectory: string;
  controlAncestors: string[];
  helper: string;
  configFile: string;
  network: string;
  runtimeLaunchPrefix: string[];
  namespaces: { runtime: string; tls: string };
  [key: string]: unknown;
}
export function buildCloudLinuxNetworkPlan(config: CloudLinuxNetworkConfig): CloudLinuxNetworkPlan;
export function verifyCloudLinuxNetworkEvidence(plan: CloudLinuxNetworkPlan, value: unknown): { status: string; owner: string; runtimePeerIsOwn: false; externalRoutes: false };
export function verifyCloudLinuxNetworkControlEvidence(plan: CloudLinuxNetworkPlan, value: unknown, expected: { helperSha256: string; configSha256: string }): { status: string; owner: string };
export function verifyCloudLinuxNetworkSocketRemoval(recorded: { dev: string; ino: string; uid: number; mode: number }, current: { dev: string; ino: string; uid: number; mode: number; kind: string } | null): { action: 'verified_absent' | 'remove_owned_socket' };
