import type { ModelProvider } from "./runtime.ts";

export interface DesktopDevice {
  id: string;
  organizationId: string;
  email: string;
  expiresAt: number;
  revokedAt: number | null;
}

export interface DesktopProvider {
  id: ModelProvider;
  configured: boolean;
  models: string[];
}

export interface DesktopPolicy {
  version: number;
  companyModelsOnly: boolean;
  allowedEngines: "all" | string[];
  mcp: { allowCustom: boolean; allowlist: string[] };
  computers: { thisComputer: boolean; localVm: boolean; box: boolean; vps: boolean };
  remoteAccess: boolean;
}

export interface DesktopEnrollment {
  deviceCode: string;
  userCode: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

export interface DesktopTokenReply {
  accessToken: string;
  expiresAt: number;
  device: DesktopDevice;
}

export interface DesktopSessionReply {
  desktopContractVersion: 1;
  device: DesktopDevice;
  organization: { id: string; name: string };
  modelAccessToken: string;
  providers: DesktopProvider[];
  policy?: DesktopPolicy;
  cloudBackups: false;
}

export type DesktopPlatform = "darwin" | "win32" | "linux";
export type DesktopDisplayPlatform = Exclude<DesktopPlatform, "win32"> | "windows";

export interface DesktopEnrollmentReview {
  device: { name: string; platform: DesktopDisplayPlatform };
  organizations: { id: string; name: string }[];
}

export interface OrganizationDesktop extends DesktopDevice {
  name: string;
  platform: DesktopDisplayPlatform;
  lastSeenAt: number | null;
  canRevoke: boolean;
}
