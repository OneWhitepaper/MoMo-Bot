export type ModelPriceCategory = "input" | "output" | "cache_read" | "cache_write"
  | "cache_write_1h" | "cache_write_12h" | "image_input" | "image_cache_read"
  | "image_output" | "audio_input" | "audio_output";
export type ModelPriceDependency = "context_length" | "request" | "time"
  | "quantity" | "usage_category" | "route" | "other";
export type ModelPriceReason = "unconfigured" | "invalid_rate" | "unverified_route" | "unrecognized_rule";
export interface ModelPriceContextBound { operator: "lt" | "lte" | "gt" | "gte" | "eq"; tokens: number }
export interface ModelPriceSnapshot { source: "gateway_model_pricing"; version: string; observedAt: string }
interface ModelPriceBase { modelId: string; snapshot: ModelPriceSnapshot }

/** Wallet-scoped rates observed by the gateway; they do not reserve a later request's price. */
export type BillingModelPrice = ModelPriceBase & (
  | { kind: "fixed_tokens"; currency: "USD"; groupMultiplier: string;
      rates: { category: ModelPriceCategory; unit: "per_million_tokens"; amount: string }[];
      includedInInput: ModelPriceCategory[]; dependencies: []; contextBounds: []; reason: null }
  | { kind: "fixed_request"; currency: "USD"; groupMultiplier: string;
      rates: [{ category: "request"; unit: "per_request"; amount: string }];
      includedInInput: []; dependencies: []; contextBounds: []; reason: null }
  | { kind: "dynamic"; currency: "USD" | null; groupMultiplier: string | null; rates: [];
      includedInInput: []; dependencies: ModelPriceDependency[]; contextBounds: ModelPriceContextBound[]; reason: null }
  | { kind: "unknown"; currency: null; groupMultiplier: string | null; rates: [];
      includedInInput: []; dependencies: []; contextBounds: []; reason: ModelPriceReason }
);
