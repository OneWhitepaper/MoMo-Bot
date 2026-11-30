import type { BillingAccountState } from "../packages/platform-contracts/src/index.ts";

export type MomoAccountProblem = "invalid-email" | "wrong-code" | "rate-limited" | "unavailable" | "storage-unavailable" | "models-unavailable" | "cleanup-required";

export interface MomoAccountState {
  status: "signed-out" | "email-sent" | "connecting" | "signed-in";
  email?: string;
  user?: { id: string; email: string; name: string };
  wallet?: BillingAccountState;
  models: string[];
  modelsReady: boolean;
  problem?: MomoAccountProblem;
  retryAt?: number;
}

/** Only the owning Electron process sends this capability to its runtime. */
export interface MomoPersonalConnection {
  origin: string;
  relayOrigin: string;
  userId: string;
  email: string;
  accountId: string;
  keyId: string;
  apiKey: string;
  expiresAt: number;
  models: string[];
}

/** The renderer receives account state, never either account or model credentials. */
export interface MomoAccountBridge {
  state(): Promise<MomoAccountState>;
  sendCode(email: string): Promise<MomoAccountState>;
  verify(code: string): Promise<MomoAccountState>;
  cancel(): Promise<MomoAccountState>;
  refresh(): Promise<MomoAccountState>;
  signOut(): Promise<MomoAccountState>;
  onState(callback: (state: MomoAccountState) => void): () => void;
}
