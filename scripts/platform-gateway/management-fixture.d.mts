export type PricingFixtureComposition = 'm5' | 'z1-candidate';

export interface PricingFixtureIdentity {
  readonly composition: PricingFixtureComposition;
  readonly binarySha256: string;
  readonly sourceTree: string;
  readonly sourceManifestSha256: string;
}

export function verifyPricingFixtureBinary(binary: string, composition?: PricingFixtureComposition): Promise<PricingFixtureIdentity>;
export function assertPricingFixtureIdentity(metadata: unknown, expectedComposition?: PricingFixtureComposition): PricingFixtureIdentity;

export interface NativeRequestObservation {
  turnCount: number;
  truncated: boolean;
  turns: { role: string; blocks: { kind: string; id?: { bytes: number; sha256: string }; callId?: { bytes: number; sha256: string }; name?: { bytes: number; sha256: string }; value?: { bytes: number; sha256: string } }[] }[];
}

export interface ManagementGatewayFixture {
  fixtureKind: 'momo-management-gateway';
  managementOrigin: string;
  relayOrigin: string;
  serviceCredential: string;
  modelId: string;
  evidence: string;
  pricing?: PricingFixtureIdentity & { models: Readonly<{ token: string; fixed: string; tier: string; legacy: string; unknown: string; defaultOnly: string; vipOnly: string }> };
  assignPricingVip(externalAccountId: string): Promise<void>;
  setPricingChannel(model: string, enabled: boolean): Promise<void>;
  setPricingGroupOverride(enabled: boolean): Promise<void>;
  setPricingPlugins(enabled: boolean): Promise<void>;
  setPricingContextBoundary(boundary: 1024 | 2048): Promise<void>;
  setPricingFixedZero(zero: boolean): Promise<void>;
  pricingState(): Promise<{ wallets: { id: number; quota: number; used_quota: number; request_count: number }[]; keys: { id: number; user_id: number; remain_quota: number; used_quota: number; status: number }[]; counts: Record<string, number>; optionDigest: string; upstreamCalls: number }>;
  pricingSettlement(requestId: string): Promise<{ requestId: string; model: string; quota: number; promptTokens: number; completionTokens: number; group: string; cacheTokens: number; groupRatio: number; userGroupRatio: number; billingMode: string | null; matchedTier: string | null; billingUnit: string | null }>;
  upstreamCalls(): { path: string; model: string; stream: boolean; channel: 'primary' | 'backup'; status: number; semantic: NativeRequestObservation; cancelled: boolean; closed: boolean; finished: boolean }[];
  releasePausedStreams(): number;
  setNativeFailover(enabled: boolean): Promise<void>;
  setConsumeLogging(enabled: boolean): Promise<void>;
  persistedQuota(walletId: string, keyId: string): Promise<{ wallet_quota: number; wallet_used: number; key_quota: number; key_used: number }>;
  fundWallet(externalAccountId: string, quota?: string): Promise<void>;
  close(): Promise<void>;
}

export function createManagementGatewayFixture(options: { binary: string; signal?: AbortSignal; batchRedisPort?: number; pricingRead?: boolean; pricing?: boolean; pricingComposition?: PricingFixtureComposition }): Promise<ManagementGatewayFixture>;
