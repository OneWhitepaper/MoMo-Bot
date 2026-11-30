import type { MomoAccountState, MomoPersonalConnection, MomoPasswordPurpose, MomoPasswordRegistration, MomoPasswordVerification } from "../shared/momo-account.ts";

export interface MomoAccountStore {
  read(): Promise<unknown>;
  write(record: unknown | null): Promise<void>;
}

export interface MomoAccountClient {
  state(): MomoAccountState;
  signIn(email: string, password: string): Promise<MomoAccountState>;
  sendPasswordCode(email: string, purpose: MomoPasswordPurpose): Promise<MomoAccountState>;
  register(input: MomoPasswordRegistration): Promise<MomoAccountState>;
  resetPassword(input: MomoPasswordVerification): Promise<MomoAccountState>;
  sendCode(email: string): Promise<MomoAccountState>;
  verify(code: string): Promise<MomoAccountState>;
  renameUsername(username: string, currentPassword: string): Promise<MomoAccountState>;
  cancel(): Promise<MomoAccountState>;
  refresh(): Promise<MomoAccountState>;
  signOut(): Promise<MomoAccountState>;
  start(): Promise<MomoAccountState>;
  close(): Promise<MomoAccountState>;
}

export function createMomoAccountClient(options: {
  origin: string;
  relayOrigin: string;
  store: MomoAccountStore;
  applyConnection(connection: MomoPersonalConnection | null): Promise<void> | void;
  onState?(state: MomoAccountState): void;
  fetchImpl?: typeof fetch;
  deviceName?: string;
  now?: () => number;
}): MomoAccountClient;
