export interface MomoAccountUiOptions {
  platformOrigin: string;
  relayOrigin: string;
  takeOtp(email: string): string | Promise<string>;
  fundWallet(accountId: string): unknown | Promise<unknown>;
  email?: string;
  model?: string;
  expectedReply?: string;
  evidenceDirectory?: string;
  electronBinary?: string;
  runtimeDirectory?: string;
  timeoutMs?: number;
  interactive?: boolean;
}

export function runMomoAccountUi(options: MomoAccountUiOptions): Promise<{
  passed: boolean;
  evidenceDirectory: string;
  actualPrivateCapabilityAck: boolean;
  actualRuntimeChat: boolean;
  logoutRemovedRuntimeModel: boolean;
  logoutDeletedCredential: boolean;
  remotePageBridgeAbsent: boolean;
} | {
  mode: "interactive";
  outcome: "closed";
  email: string;
  evidenceDirectory: string;
}>;
